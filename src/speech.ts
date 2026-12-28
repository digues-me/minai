import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";

export const DEFAULT_STT_MODEL = "whisper-large-v3-turbo";
export const DEFAULT_TTS_MODEL = "tts-1";
export const DEFAULT_TTS_VOICE = "auto";
export const MAX_STT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TTS_INPUT_CHARS = 1_500;

export type VoiceReplyMode = "off" | "mirror" | "always";

export interface SpeechClientConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly sttModel?: string;
  readonly ttsModel?: string;
  readonly ttsVoice?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface TranscribeOptions {
  readonly filename?: string;
  readonly mimeType?: string;
  readonly language?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface SynthesizeOptions {
  readonly voice?: string;
  readonly language?: string;
  readonly responseFormat?: "opus" | "aac" | "mp3" | "wav";
  readonly speed?: number;
  readonly model?: string;
  readonly timeoutMs?: number;
}

export interface SynthesizeResult {
  readonly audio: Buffer;
  readonly mimeType: string;
  readonly extension: string;
  readonly language?: string;
  readonly voice?: string;
}

function guessAudioMime(filePath: string, fallback?: string | null): string {
  if (fallback && fallback.includes("/")) return fallback;
  switch (extname(filePath).toLowerCase()) {
    case ".ogg":
    case ".oga":
    case ".opus":
      return "audio/ogg";
    case ".aac":
      return "audio/aac";
    case ".m4a":
      return "audio/mp4";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".webm":
      return "audio/webm";
    case ".flac":
      return "audio/flac";
    default:
      return "application/octet-stream";
  }
}

function formatMeta(format: "opus" | "aac" | "mp3" | "wav"): { mimeType: string; extension: string } {
  switch (format) {
    case "opus":
      return { mimeType: "audio/ogg", extension: ".ogg" };
    case "aac":
      return { mimeType: "audio/aac", extension: ".aac" };
    case "mp3":
      return { mimeType: "audio/mpeg", extension: ".mp3" };
    case "wav":
      return { mimeType: "audio/wav", extension: ".wav" };
  }
}

export class SpeechClient {
  readonly #baseUrl: string;
  readonly #apiKey?: string;
  readonly #sttModel: string;
  readonly #ttsModel: string;
  readonly #ttsVoice: string;
  readonly #fetch: typeof fetch;

  constructor(config: SpeechClientConfig) {
    const trimmed = config.baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
      throw new Error("SpeechClient requires a non-empty baseUrl");
    }
    this.#baseUrl = trimmed;
    this.#apiKey = config.apiKey?.trim() || undefined;
    this.#sttModel = config.sttModel?.trim() || DEFAULT_STT_MODEL;
    this.#ttsModel = config.ttsModel?.trim() || DEFAULT_TTS_MODEL;
    this.#ttsVoice = config.ttsVoice?.trim() || DEFAULT_TTS_VOICE;
    this.#fetch = config.fetchImpl ?? fetch;
  }

  #headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.#apiKey ? { Authorization: `Bearer ${this.#apiKey}` } : {}),
      ...extra,
    };
  }

  async transcribe(filePath: string, opts?: TranscribeOptions): Promise<{ text: string }> {
    const maxBytes = opts?.maxBytes ?? MAX_STT_FILE_BYTES;
    const st = statSync(filePath);
    if (st.size <= 0) {
      throw new Error("Audio file is empty");
    }
    if (st.size > maxBytes) {
      throw new Error(`Audio file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }

    const bytes = readFileSync(filePath);
    const filename = opts?.filename?.trim() || basename(filePath) || "audio.ogg";
    const mimeType = guessAudioMime(filePath, opts?.mimeType);

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mimeType }), filename);
    form.append("model", opts?.model?.trim() || this.#sttModel);
    form.append("response_format", "json");
    if (opts?.language && opts.language !== "auto") {
      form.append("language", opts.language);
    }

    const res = await this.#fetch(`${this.#baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: this.#headers(),
      body: form,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 120_000),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`STT request failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const data = (await res.json()) as { text?: unknown };
      const text = typeof data.text === "string" ? data.text.trim() : "";
      return { text };
    }
    const text = (await res.text()).trim();
    return { text };
  }

  async synthesize(text: string, opts?: SynthesizeOptions): Promise<SynthesizeResult> {
    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("TTS input text is empty");
    }
    if (Array.from(cleaned).length > MAX_TTS_INPUT_CHARS) {
      throw new Error(`TTS input exceeds ${MAX_TTS_INPUT_CHARS} characters`);
    }

    const format = opts?.responseFormat ?? "mp3";
    const body: Record<string, unknown> = {
      model: opts?.model?.trim() || this.#ttsModel,
      input: cleaned,
      voice: opts?.voice?.trim() || this.#ttsVoice,
      response_format: format,
      ...(opts?.speed !== undefined ? { speed: opts.speed } : {}),
      ...(opts?.language && opts.language !== "auto" ? { language: opts.language } : {}),
    };

    const res = await this.#fetch(`${this.#baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: this.#headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 120_000),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`TTS request failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }

    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) {
      throw new Error("TTS server returned empty audio");
    }

    const meta = formatMeta(format);
    return {
      audio,
      mimeType: res.headers.get("content-type") || meta.mimeType,
      extension: meta.extension,
      language: res.headers.get("x-tts-language") || undefined,
      voice: res.headers.get("x-tts-voice") || undefined,
    };
  }
}

export function createSpeechClientFromEnv(env: NodeJS.ProcessEnv = process.env): SpeechClient | undefined {
  const baseUrl = env.STT_BASE_URL?.trim();
  if (!baseUrl) return undefined;
  return new SpeechClient({
    baseUrl,
    apiKey: env.STT_API_KEY?.trim() || undefined,
    sttModel: env.STT_MODEL?.trim() || undefined,
    ttsModel: env.TTS_MODEL?.trim() || undefined,
    ttsVoice: env.TTS_VOICE?.trim() || undefined,
  });
}

export function parseVoiceReplyMode(raw: string | undefined, fallback: VoiceReplyMode): VoiceReplyMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "off" || normalized === "mirror" || normalized === "always") {
    return normalized;
  }
  return fallback;
}
