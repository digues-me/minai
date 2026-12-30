import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { RegisteredBotTool } from "./tools.ts";

const DEFAULT_WEB_SEARCH_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_MAX_SOURCES = 6;
const MAX_SOURCES_LIMIT = 10;
const REQUEST_TIMEOUT_MS = 25_000;
const REDIRECT_TIMEOUT_MS = 3_500;
const VERTEX_REDIRECT_HOST = "vertexaisearch.cloud.google.com";
const USER_AGENT = "MinaiBot/1.0 (+https://github.com/digues-me/minai)";

export interface WebSearchOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface GroundingChunk {
  readonly web?: {
    readonly uri?: string;
    readonly title?: string;
  };
}

interface GeminiGenerateResponse {
  readonly candidates?: ReadonlyArray<{
    readonly finishReason?: string;
    readonly content?: {
      readonly parts?: ReadonlyArray<{
        readonly text?: string;
        readonly thought?: boolean;
      }>;
    };
    readonly groundingMetadata?: {
      readonly webSearchQueries?: ReadonlyArray<string>;
      readonly groundingChunks?: ReadonlyArray<GroundingChunk>;
    };
  }>;
  readonly error?: {
    readonly message?: string;
  };
}

export async function resolveGroundingUrl(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.hostname.toLowerCase() !== VERTEX_REDIRECT_HOST) {
    return rawUrl;
  }
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(REDIRECT_TIMEOUT_MS)])
    : AbortSignal.timeout(REDIRECT_TIMEOUT_MS);
  try {
    const res = await fetchImpl(rawUrl, {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT },
      signal: combinedSignal,
    });
    const loc = res.headers.get("location")?.trim();
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    if (loc && (loc.startsWith("http://") || loc.startsWith("https://"))) {
      return loc;
    }
  } catch {
    // Keep original URL if redirect resolution fails or times out.
  }
  return rawUrl;
}

const WebSearchParams = obj({
  query: str({
    description:
      "One focused search query in the user's language (e.g. 'gegants mes emblematics Catalunya wikipedia', 'temps Valls avui', '\"Marc Guell Segarra\"'). Avoid chaining OR/parentheses; make separate web_search calls for distinct identifiers (full name vs handle/domain).",
  }),
  max_sources: opt(
    num({
      description: "Maximum number of source URLs to return (1-10, default 6).",
    }),
  ),
});

export function createWebSearchTool(options: WebSearchOptions): RegisteredBotTool {
  const apiKey = options.apiKey.trim();
  const model = options.model?.trim() || DEFAULT_WEB_SEARCH_MODEL;
  const baseUrl = (options.baseUrl?.trim() || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const tool = defineTool({
    name: "web_search",
    description:
      "Fast web search using Google Search grounding. Returns a concise grounded summary plus verified source URLs in ~2-5s. Use this FIRST for factual lookups, news, places, dates, and finding URLs before reaching for Chrome or T3 Code.",
    parameters: WebSearchParams,
    replay: "safe",
    execute: async (args: Static<typeof WebSearchParams>, _api, ctx) => {
      const query = args.query.trim();
      if (!query) {
        return { isError: true, output: [{ type: "text", text: "web_search error: query cannot be empty." }] };
      }
      const maxSources = Math.min(
        MAX_SOURCES_LIMIT,
        Math.max(1, Math.floor(args.max_sources ?? DEFAULT_MAX_SOURCES)),
      );
      const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
      const signal = ctx.abortSignal
        ? AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS);

      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [
                {
                  text:
                    "Always use Google Search to verify facts. Use the exact query terms provided by the user verbatim, preserving all quotes, full names, second surnames, handles, site: filters, and disambiguating keywords. NEVER drop quotes, surnames, or qualifiers, and NEVER substitute or merge a more famous homonym. If search results only match a different person or entity (for example, a different second surname), say so explicitly instead of attributing their bio to the queried subject. Return a concise, factual summary in the same language as the query with concrete dates, names, and numbers. Do not invent URLs or facts.",
                },
              ],
            },
            contents: [
              {
                role: "user",
                parts: [{ text: `Search Google for the exact query: ${query}` }],
              },
            ],
            tools: [{ google_search: {} }],
            generationConfig: {
              maxOutputTokens: 1200,
            },
          }),
          signal,
        });

        const data = (await res.json()) as GeminiGenerateResponse;
        if (!res.ok) {
          const msg = data?.error?.message || `HTTP ${res.status}`;
          return {
            isError: true,
            output: [{ type: "text", text: `web_search error: ${msg}` }],
          };
        }

        const candidate = data.candidates?.[0];
        const summary = (candidate?.content?.parts ?? [])
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text!.trim())
          .filter(Boolean)
          .join("\n\n")
          .trim();

        const rawChunks = (candidate?.groundingMetadata?.groundingChunks ?? [])
          .map((c) => c.web)
          .filter((w): w is { readonly uri: string; readonly title?: string } => Boolean(w?.uri));

        const resolvedList = await Promise.all(
          rawChunks.slice(0, maxSources).map(async (w) => ({
            title: w.title?.trim() || w.uri,
            url: await resolveGroundingUrl(w.uri, fetchImpl, ctx.abortSignal),
          })),
        );

        const seen = new Set<string>();
        const sources: Array<{ title: string; url: string }> = [];
        for (const item of resolvedList) {
          if (seen.has(item.url)) continue;
          seen.add(item.url);
          sources.push(item);
        }

        const queries = (candidate?.groundingMetadata?.webSearchQueries ?? []).filter(Boolean);
        const sections: string[] = [];
        if (summary) {
          sections.push(summary);
        } else {
          sections.push("No grounded summary returned.");
        }
        if (sources.length > 0) {
          sections.push(
            "Sources:\n" + sources.map((s) => `- ${s.title}: ${s.url}`).join("\n"),
          );
        } else {
          sections.push("Note: No web sources were returned by Google Search grounding; verify if exact citations are required.");
        }
        if (candidate?.finishReason === "MAX_TOKENS") {
          sections.push("Note: Summary was truncated at output token limit.");
        }
        if (queries.length > 0) {
          sections.push(`Queries: ${queries.join(" | ")}`);
        }

        return {
          output: [{ type: "text", text: sections.join("\n\n") }],
        };
      } catch (err) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `web_search error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    },
  });

  return {
    tool,
    policy: { risk: "read" },
  };
}
