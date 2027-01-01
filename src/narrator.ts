import type { Models } from "@earendil-works/pi-ai";
import { sanitizeTaskPhrases } from "./assistant-task.ts";

export interface NarratorModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export type NarratorToolCategory =
  | "general"
  | "browser"
  | "tests"
  | "code"
  | "search"
  | "media"
  | "shell"
  | "t3";

export interface NarratorInput {
  readonly kind: "image" | "local" | "t3";
  readonly toolCategory?: NarratorToolCategory;
  readonly serious?: boolean;
  readonly seriousReason?: "waiting" | "error";
}

export interface TaskNarrator {
  generateBatch(input: NarratorInput): Promise<string[]>;
}

export function classifyToolCategory(
  toolName: string | undefined,
  args?: Record<string, unknown>,
): NarratorToolCategory {
  if (!toolName) return "general";
  const lower = toolName.toLowerCase();
  if (lower === "mcp_call" && args) {
    const server = typeof args.server === "string" ? args.server.toLowerCase() : "";
    const tool = typeof args.tool === "string" ? args.tool.toLowerCase() : "";
    if (server.includes("t3") || tool.includes("t3_") || tool.includes("delegate") || tool.includes("create_threads")) {
      return "t3";
    }
    if (tool.includes("browser") || tool.includes("preview") || tool.includes("chrome")) return "browser";
    if (tool.includes("search") || tool.includes("web") || tool.includes("fetch")) return "search";
  }
  if (lower === "mcp_list_tools" && args) {
    const server = typeof args.server === "string" ? args.server.toLowerCase() : "";
    if (server.includes("t3")) return "t3";
    if (server.includes("chrome") || server.includes("browser")) return "browser";
  }
  if (lower.includes("t3_") || lower.includes("delegate") || lower.includes("create_threads")) return "t3";
  if (lower.includes("browser") || lower.includes("preview") || lower.includes("chrome")) return "browser";
  if (lower.includes("test")) return "tests";
  if (lower.includes("search") || lower.includes("web") || lower.includes("fetch")) return "search";
  if (
    lower === "send_file" ||
    lower.includes("image") ||
    lower.includes("media") ||
    lower.includes("voice") ||
    lower.includes("gif")
  ) {
    return "media";
  }
  if (lower.includes("bash") || lower.includes("shell")) return "shell";
  if (lower.includes("read") || lower.includes("edit") || lower.includes("write") || lower.includes("file")) return "code";
  return "general";
}

const DEFAULT_SARCASTIC_FALLBACKS: Record<NarratorInput["kind"], readonly string[]> = {
  image: [
    "preparant la imatge, un moment",
    "donant els últims retocs a la imatge",
    "buscant la millor llum per a la imatge",
  ],
  t3: [
    "posant-me amb el que m'has demanat",
    "revisant-ho tot amb calma",
    "encara hi estic treballant, un moment",
  ],
  local: [
    "hi estic treballant, un moment",
    "revisant la informació per a tu",
    "lligant caps per donar-te una bona resposta",
  ],
};

export function initialTaskPhrases(kind: NarratorInput["kind"]): string[] {
  return [...DEFAULT_SARCASTIC_FALLBACKS[kind]];
}

const SERIOUS_WAITING_PHRASES = [
  "Esperant la teva resposta per continuar",
  "Tasca en pausa fins que responguis",
];

const SERIOUS_ERROR_PHRASES = [
  "Hi ha hagut un problema, revisant l'estat",
  "Comprovant què ha fallat",
];

export function parsePhraseList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const jsonStart = trimmed.indexOf("[");
  const jsonEnd = trimmed.lastIndexOf("]");
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1));
      if (Array.isArray(parsed)) {
        const strings = parsed.filter((x): x is string => typeof x === "string");
        const clean = sanitizeTaskPhrases(strings.map((s) => s.slice(0, 80)));
        if (clean && clean.length > 0) return clean.slice(0, 5);
      }
    } catch {
      // Fall through to truncated-array recovery below.
    }
  }
  if (jsonStart !== -1) {
    const recovered: string[] = [];
    const slice = trimmed.slice(jsonStart);
    for (const match of slice.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      try {
        const decoded = JSON.parse(`"${match[1]}"`);
        if (typeof decoded === "string" && decoded.trim()) {
          recovered.push(decoded.slice(0, 80));
        }
      } catch {
        // Skip malformed escape sequences.
      }
    }
    const clean = sanitizeTaskPhrases(recovered);
    if (clean && clean.length > 0) return clean.slice(0, 5);
    return [];
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•\d.)\s]+/, "").replace(/^["']|["']$/g, "").trim())
    .filter((line) => Boolean(line) && !/[[\]{}]|","/.test(line))
    .map((line) => line.slice(0, 80));
  return sanitizeTaskPhrases(lines)?.slice(0, 5) ?? [];
}

/**
 * Generates a small batch of 3-5 short Catalan progress phrases for a background task.
 * Privacy invariant: receives ONLY allowlisted task kind and coarse tool category —
 * never task titles, tool arguments, file paths, or user text.
 */
export function createTaskNarrator(options: {
  models: Models;
  narratorModel?: NarratorModelRef;
  timeoutMs?: number;
}): TaskNarrator {
  const timeoutMs = options.timeoutMs ?? 10_000;

  return {
    async generateBatch(input: NarratorInput): Promise<string[]> {
      if (input.serious) {
        return input.seriousReason === "error"
          ? [...SERIOUS_ERROR_PHRASES]
          : [...SERIOUS_WAITING_PHRASES];
      }

      const fallback = [...DEFAULT_SARCASTIC_FALLBACKS[input.kind]];
      if (!options.narratorModel) return fallback;
      const resolvedModel = options.models.getModel(
        options.narratorModel.provider,
        options.narratorModel.modelId,
      );
      if (!resolvedModel) return fallback;

      const category = input.toolCategory ?? "general";
      const promptLines = [
        "Escriu entre 3 i 5 frases molt curtes en catala (maxim 65 caracters cadascuna, en minuscules, sense punt final) sobre el que esta fent un assistent mentre prepara la resposta.",
        "To: proper, simpatic i planer (estil: 'un segon que t'ho miro amb calma', 'revisant-ho tot amb detall'), mai ofensiu ni tecnic.",
        "Prohibit fer servir paraules tecniques o noms d'eines (mai diguis GPU, Chrome, T3, MCP, JSON, API, servidor, codi, tests, logs ni repositori): escriu per a algu gens tecnic.",
        "Respon NOMES amb un array JSON de strings, sense text extra.",
        `Tipus de tasca: ${input.kind}`,
        `Accio general: ${category}`,
      ];

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
      try {
        const msg = await options.models.completeSimple(
          resolvedModel,
          {
            messages: [
              {
                role: "user",
                content: promptLines.join("\n"),
                timestamp: Date.now(),
              },
            ],
          },
          {
            signal: controller.signal,
            maxTokens: 400,
          },
        );
        if (msg.stopReason !== "stop") {
          return fallback;
        }
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        const parsed = parsePhraseList(text);
        return parsed.length > 0 ? parsed : fallback;
      } catch {
        return fallback;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
