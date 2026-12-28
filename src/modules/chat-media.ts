import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { BotMessenger } from "../deltachat.ts";
import type { BotModule, BotModuleRuntime } from "./types.ts";

const MAX_GIF_BYTES = 6 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const ALLOWED_MEDIA_HOST_RE = /(^|\.)(giphy\.com|klipy\.com|klipy\.co)$/i;
const EMOJI_CHAR_RE = /\p{Extended_Pictographic}/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

interface GifCandidate {
  readonly url: string;
  readonly title: string;
  readonly provider: "giphy" | "klipy";
}

export interface ChatMediaOptions {
  readonly giphyApiKey?: string;
  readonly klipyApiKey?: string;
  readonly resolveChatId?: (conversationId: number) => Promise<number | undefined> | number | undefined;
  readonly fetchImpl?: typeof fetch;
}

function isGifBuffer(buf: Buffer): boolean {
  if (buf.length < 6) return false;
  const head = buf.subarray(0, 6).toString("ascii");
  return head === "GIF87a" || head === "GIF89a";
}

export function isValidSingleEmoji(raw: string): boolean {
  if (raw === "") return true;
  if (raw.length > 24) return false;
  const segments = [...GRAPHEME_SEGMENTER.segment(raw)];
  if (segments.length !== 1) return false;
  return EMOJI_CHAR_RE.test(raw);
}

function validateAllowedMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid media URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only https:// media URLs are allowed");
  }
  if (!ALLOWED_MEDIA_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Disallowed media host: ${parsed.hostname}`);
  }
  return parsed;
}

async function readStreamWithLimit(
  res: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  const lenHeader = res.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      return null;
    }
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 && buf.length <= maxBytes ? buf : null;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}

async function downloadAllowedGif(
  initialUrl: string,
  fetchImpl: typeof fetch,
): Promise<Buffer | null> {
  let current = validateAllowedMediaUrl(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      if (!location || hop === MAX_REDIRECTS) return null;
      current = validateAllowedMediaUrl(new URL(location, current).toString());
      continue;
    }

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      return null;
    }

    const buf = await readStreamWithLimit(res, MAX_GIF_BYTES);
    if (!buf || !isGifBuffer(buf)) return null;
    return buf;
  }
  return null;
}

async function searchGiphy(
  query: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<GifCandidate[]> {
  const url = new URL("https://api.giphy.com/v1/gifs/search");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "8");
  url.searchParams.set("rating", "pg-13");

  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as {
    data?: Array<{
      title?: string;
      images?: Record<string, { url?: string; size?: string }>;
    }>;
  };
  const out: GifCandidate[] = [];
  for (const item of data.data ?? []) {
    const imgs = item.images ?? {};
    const pick =
      imgs.downsized_medium?.url ||
      imgs.fixed_height?.url ||
      imgs.downsized?.url ||
      imgs.original?.url;
    if (pick) {
      out.push({ url: pick, title: item.title || query, provider: "giphy" });
    }
  }
  return out;
}

async function searchKlipy(
  query: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<GifCandidate[]> {
  const url = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/gifs/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("per_page", "8");
  url.searchParams.set("customer_id", "minai");

  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: {
      data?: Array<{
        title?: string;
        file?: {
          sm?: { gif?: { url?: string } };
          md?: { gif?: { url?: string } };
          hd?: { gif?: { url?: string } };
        };
      }>;
    };
  };
  const out: GifCandidate[] = [];
  for (const item of body.data?.data ?? []) {
    const pick = item.file?.sm?.gif?.url || item.file?.md?.gif?.url || item.file?.hd?.gif?.url;
    if (pick) {
      out.push({ url: pick, title: item.title || query, provider: "klipy" });
    }
  }
  return out;
}

function sanitizeProviderError(err: unknown): string {
  const raw = err instanceof Error ? err.message : "request failed";
  if (/HTTP \d{3}/.test(raw)) return raw.match(/HTTP \d{3}/)![0];
  if (/timeout|aborted/i.test(raw)) return "timeout";
  return "request failed";
}

async function findAndDownloadGif(
  query: string,
  preferred: "auto" | "giphy" | "klipy",
  keys: { giphy?: string; klipy?: string },
  fetchImpl: typeof fetch,
): Promise<{ path: string; candidate: GifCandidate }> {
  const order: Array<"giphy" | "klipy"> =
    preferred === "klipy" ? ["klipy", "giphy"] : ["giphy", "klipy"];

  const errors: string[] = [];

  for (const provider of order) {
    const key = provider === "giphy" ? keys.giphy : keys.klipy;
    if (!key) continue;

    let candidates: GifCandidate[];
    try {
      candidates =
        provider === "giphy"
          ? await searchGiphy(query, key, fetchImpl)
          : await searchKlipy(query, key, fetchImpl);
    } catch (err) {
      errors.push(`${provider}: ${sanitizeProviderError(err)}`);
      continue;
    }

    if (candidates.length === 0) {
      errors.push(`${provider}: no results`);
      continue;
    }

    const top = candidates.slice(0, 5);
    const startIdx = Math.floor(Math.random() * top.length);
    const rotated = [...top.slice(startIdx), ...top.slice(0, startIdx), ...candidates.slice(5)];

    for (const candidate of rotated) {
      let tmpPath: string | undefined;
      try {
        const buf = await downloadAllowedGif(candidate.url, fetchImpl);
        if (!buf) continue;
        tmpPath = join(tmpdir(), `minai-gif-${Date.now()}-${randomBytes(6).toString("hex")}.gif`);
        writeFileSync(tmpPath, buf, { flag: "wx", mode: 0o600 });
        return { path: tmpPath, candidate };
      } catch {
        if (tmpPath) {
          try {
            unlinkSync(tmpPath);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }

    errors.push(`${provider}: downloads failed`);
  }

  throw new Error(
    errors.length > 0
      ? `No GIF found (${errors.join("; ")})`
      : `No GIF found for "${query}".`,
  );
}

export function createChatMediaModule(
  messenger: Pick<BotMessenger, "sendReaction" | "sendGif" | "getLatestUserMsgId">,
  opts?: ChatMediaOptions,
): BotModule {
  const giphyKey = opts?.giphyApiKey?.trim() || process.env.GIPHY_API_KEY?.trim() || undefined;
  const klipyKey = opts?.klipyApiKey?.trim() || process.env.KLIPY_API_KEY?.trim() || undefined;
  const fetchImpl = opts?.fetchImpl ?? fetch;
  let runtimeRef: BotModuleRuntime | undefined;

  const resolveChatId = async (conversationId: number): Promise<number | undefined> => {
    if (opts?.resolveChatId) return opts.resolveChatId(conversationId);
    return runtimeRef?.resolveChatIdForConversation?.(conversationId);
  };

  const reactTool = defineTool({
    name: "react_to_message",
    description:
      "React with an emoji to the owner's latest message in the current chat. Use sparingly when a reaction genuinely adds warmth, humor, or quick acknowledgment. Pass an empty string to remove your reaction.",
    parameters: obj({
      emoji: str({
        description:
          'Single emoji reaction (e.g. "🫡", "🔥", "👀", "😂", "🤯", "👏", "💀", "🫶", "🎉", "⚡", "😅") or empty string to clear.',
      }),
    }),
    async execute(args, api) {
      if (!messenger.sendReaction || !messenger.getLatestUserMsgId) {
        return {
          output: [{ type: "text", text: "Reactions are not supported on this transport." }],
          isError: true,
        };
      }
      const emoji = args.emoji.trim();
      if (!isValidSingleEmoji(emoji)) {
        return {
          output: [{ type: "text", text: "Reaction must be a single emoji or empty string." }],
          isError: true,
        };
      }
      const chatId = await resolveChatId(api.conversationId);
      if (chatId === undefined) {
        return {
          output: [{ type: "text", text: "No active chat found for this conversation." }],
          isError: true,
        };
      }
      const msgId = messenger.getLatestUserMsgId(chatId);
      if (msgId === undefined) {
        return {
          output: [{ type: "text", text: "No recent user message found to react to." }],
          isError: true,
        };
      }
      await messenger.sendReaction(msgId, emoji);
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, msgId, emoji }) }],
      };
    },
  });

  const sendGifTool = defineTool({
    name: "send_gif",
    description:
      "Search GIPHY/KLIPY for an animated GIF and send it directly in the current chat. Use sparingly for fun moments, celebrations, jokes, or when the owner asks for a GIF. Short English queries work best.",
    parameters: obj({
      query: str({
        description:
          'Short search query for the GIF (English works best, e.g. "celebration dance", "mind blown", "cat typing")',
      }),
      caption: opt(str({ description: "Optional short caption to send with the GIF" })),
      provider: opt(
        str({ description: "Optional provider preference: auto (default), giphy, or klipy" }),
      ),
    }),
    async execute(args, api) {
      if (!messenger.sendGif) {
        return {
          output: [{ type: "text", text: "Sending GIFs is not supported on this transport." }],
          isError: true,
        };
      }
      if (!giphyKey && !klipyKey) {
        return {
          output: [{ type: "text", text: "No GIPHY_API_KEY or KLIPY_API_KEY configured." }],
          isError: true,
        };
      }
      const chatId = await resolveChatId(api.conversationId);
      if (chatId === undefined) {
        return {
          output: [{ type: "text", text: "No active chat found for this conversation." }],
          isError: true,
        };
      }
      const query = args.query.trim();
      if (!query) {
        return {
          output: [{ type: "text", text: "GIF query cannot be empty." }],
          isError: true,
        };
      }
      const prefRaw = (args.provider || "auto").trim().toLowerCase();
      const preferred: "auto" | "giphy" | "klipy" =
        prefRaw === "giphy" || prefRaw === "klipy" ? prefRaw : "auto";

      let tmpPath: string | undefined;
      try {
        const { path, candidate } = await findAndDownloadGif(
          query,
          preferred,
          { giphy: giphyKey, klipy: klipyKey },
          fetchImpl,
        );
        tmpPath = path;
        const msgId = await messenger.sendGif(chatId, tmpPath, args.caption?.trim() || undefined);
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                msgId,
                provider: candidate.provider,
                title: candidate.title,
              }),
            },
          ],
        };
      } catch (err) {
        return {
          output: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      } finally {
        if (tmpPath) {
          try {
            unlinkSync(tmpPath);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    },
  });

  const extension = defineExtension({
    name: "chat-media",
    tools: [reactTool, sendGifTool],
    sections: [
      section("chat-media", () =>
        [
          "Expressive chat tools:",
          "- `react_to_message`: react to the owner's latest message with a varied, fitting emoji (e.g. 🫡, 🔥, 👀, 😂, 🤯, 👏, 💀, 🫶, ⚡, 🎉, 😅) when it naturally fits. Do NOT react to every message; keep it occasional and natural. If a reaction alone is the whole reply, output exact `NO_REPLY`.",
          "- `send_gif`: send an animated GIF from GIPHY/KLIPY when the owner asks for one or when a GIF genuinely lands a funny/celebratory moment. Keep it occasional and never spam GIFs on routine or serious replies. If the GIF alone is enough, output exact `NO_REPLY`.",
        ].join("\n"),
      ),
    ],
  });

  return {
    name: "chat-media",
    extension,
    policies: {
      react_to_message: { risk: "read" },
      send_gif: { risk: "read" },
    },
    start: async (runtime) => {
      runtimeRef = runtime;
      return async () => {
        runtimeRef = undefined;
      };
    },
  };
}
