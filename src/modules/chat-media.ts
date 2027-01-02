import { randomBytes } from "node:crypto";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { BotMessenger } from "../deltachat.ts";
import { detectSupportedImageMimeType, MAX_INCOMING_MEDIA_BYTES } from "../media.ts";
import { isSensitiveLocalPath } from "../secrets.ts";
import type { BotModule, BotModuleRuntime } from "./types.ts";

const MAX_GIF_BYTES = 6 * 1024 * 1024;
const MAX_OUTGOING_FILE_BYTES = MAX_INCOMING_MEDIA_BYTES;
const MAX_REDIRECTS = 3;
const MAX_FILE_REDIRECTS = 5;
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
  readonly workspaceDir?: string;
  readonly maxOutgoingFileBytes?: number;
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

function extensionForMime(mime: string | undefined): string {
  const clean = mime?.split(";")[0]?.trim().toLowerCase();
  switch (clean) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "application/pdf":
      return ".pdf";
    case "video/mp4":
      return ".mp4";
    case "video/webm":
      return ".webm";
    case "audio/mpeg":
      return ".mp3";
    case "audio/ogg":
      return ".ogg";
    case "audio/wav":
      return ".wav";
    case "text/plain":
      return ".txt";
    case "application/json":
      return ".json";
    case "text/csv":
      return ".csv";
    default:
      return "";
  }
}

function sanitizeOutgoingFilename(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const base = basename(raw.trim()).replace(/[\r\n\0/\\]+/g, "_").replace(/^\.+/, "").slice(0, 120);
  return base || undefined;
}

function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return sanitizeOutgoingFilename(decodeURIComponent(utf8Match[1].trim()));
    } catch {
      // fall through
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  if (plainMatch?.[1]) {
    return sanitizeOutgoingFilename(plainMatch[1]);
  }
  return undefined;
}

const DOWNLOAD_USER_AGENT = "MinaiBot/1.0 (+https://github.com/digues-me/minai)";
const MAX_DOWNLOAD_RETRIES = 2;
const hostDownloadQueues = new Map<string, Promise<void>>();

async function withHostDownloadSlot<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const prev = hostDownloadQueues.get(host) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  hostDownloadQueues.set(host, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (hostDownloadQueues.get(host) === tail) {
      hostDownloadQueues.delete(host);
    }
  }
}

function parseRetryAfterMs(header: string | null, attempt: number): number {
  const fallback = Math.min(10_000, 1_500 * (attempt + 1));
  if (!header) return fallback;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(10_000, Math.max(500, Math.round(secs * 1000)));
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(10_000, Math.max(500, dateMs - Date.now()));
  }
  return fallback;
}

async function downloadFileFromUrl(
  rawUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<{ buf: Buffer; filename?: string; contentType?: string }> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new Error("Invalid file URL");
  }
  if (current.protocol !== "http:" && current.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }

  return withHostDownloadSlot(current.hostname.toLowerCase(), async () => {
    let retries = 0;
    for (let hop = 0; hop <= MAX_FILE_REDIRECTS; hop++) {
      const res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "User-Agent": DOWNLOAD_USER_AGENT },
        signal: AbortSignal.timeout(30_000),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        try {
          await res.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        if (!location || hop === MAX_FILE_REDIRECTS) {
          throw new Error("Too many redirects while downloading file");
        }
        const next = new URL(location, current);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new Error("Disallowed redirect protocol");
        }
        current = next;
        continue;
      }

      if ((res.status === 429 || res.status === 503) && retries < MAX_DOWNLOAD_RETRIES) {
        const delayMs = parseRetryAfterMs(res.headers.get("retry-after"), retries);
        try {
          await res.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        retries += 1;
        hop -= 1;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      if (!res.ok) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        throw new Error(`Failed to download file (HTTP ${res.status})`);
      }

      const buf = await readStreamWithLimit(res, maxBytes);
      if (!buf) {
        throw new Error(`Downloaded file is empty or exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }

      const headerName = filenameFromContentDisposition(res.headers.get("content-disposition"));
      const pathName = sanitizeOutgoingFilename(
        current.pathname && current.pathname !== "/" ? decodeURIComponent(basename(current.pathname)) : undefined,
      );
      return {
        buf,
        filename: headerName ?? pathName,
        contentType: res.headers.get("content-type") ?? undefined,
      };
    }

    throw new Error("Failed to download file");
  });
}

function decodeBase64Input(raw: string): { buf: Buffer; dataUriMime?: string } {
  const trimmed = raw.trim();
  const dataUri = trimmed.match(/^data:([^;,]+);base64,(.+)$/s);
  const dataUriMime = dataUri?.[1]?.trim();
  const b64 = (dataUri?.[2] ?? trimmed).replace(/\s+/g, "");
  if (!b64) {
    throw new Error("Base64 payload is empty");
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0) {
    throw new Error("Decoded base64 payload is empty");
  }
  return { buf, dataUriMime };
}

function resolveLocalFilePath(rawPath: string, workspaceDir?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("~/")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) {
    return trimmed;
  }
  return resolve(workspaceDir ?? process.cwd(), trimmed);
}

export function createChatMediaModule(
  messenger: Pick<BotMessenger, "sendReaction" | "sendGif" | "sendFile" | "getLatestUserMsgId">,
  opts?: ChatMediaOptions,
): BotModule {
  const giphyKey = opts?.giphyApiKey?.trim() || process.env.GIPHY_API_KEY?.trim() || undefined;
  const klipyKey = opts?.klipyApiKey?.trim() || process.env.KLIPY_API_KEY?.trim() || undefined;
  const workspaceDir = opts?.workspaceDir;
  const maxOutgoingFileBytes = opts?.maxOutgoingFileBytes ?? MAX_OUTGOING_FILE_BYTES;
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

  const sendFileTool = defineTool({
    name: "send_file",
    description:
      "Send an image, video, audio, or any file attachment directly in the current Delta Chat conversation. Provide exactly one source: a local file `path`, an `http(s)://` `url` to download, or `base64` content (raw or data URI). Images are displayed inline automatically unless `as_document` is true. If the attachment and optional caption are the complete reply, finish with exact `NO_REPLY`.",
    parameters: obj({
      path: opt(
        str({
          description:
            "Local path to the file (absolute, ~/..., or relative to workspace, e.g. outbox/image.png).",
        }),
      ),
      url: opt(
        str({
          description: "http:// or https:// URL to download and send as a native chat attachment.",
        }),
      ),
      base64: opt(
        str({
          description: "Base64-encoded file bytes (or a data:...;base64,... URI) to send as an attachment.",
        }),
      ),
      caption: opt(str({ description: "Optional short caption sent with the attachment." })),
      filename: opt(
        str({
          description: "Optional display filename (e.g. wolf-and-fox.png or report.pdf).",
        }),
      ),
      mime_type: opt(
        str({
          description: "Optional MIME type hint when sending base64 without a filename extension.",
        }),
      ),
      as_document: opt(
        bool({
          description: "Set true to send as a generic file attachment instead of an inline photo/media preview.",
        }),
      ),
    }),
    async execute(args, api) {
      if (!messenger.sendFile) {
        return {
          output: [{ type: "text", text: "Sending files is not supported on this transport." }],
          isError: true,
        };
      }

      const providedSources = [
        args.path?.trim() ? "path" : null,
        args.url?.trim() ? "url" : null,
        args.base64?.trim() ? "base64" : null,
      ].filter(Boolean);
      if (providedSources.length !== 1) {
        return {
          output: [
            {
              type: "text",
              text: "Provide exactly one of `path`, `url`, or `base64`.",
            },
          ],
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

      const caption = args.caption?.trim() || undefined;
      const viewtype = args.as_document ? ("File" as const) : undefined;
      let tmpPath: string | undefined;

      try {
        let sendPath: string;
        let displayFilename = sanitizeOutgoingFilename(args.filename);
        let bytes: number;

        if (args.path?.trim()) {
          const resolved = resolveLocalFilePath(args.path, workspaceDir);
          if (isSensitiveLocalPath(resolved, workspaceDir ? dirname(workspaceDir) : undefined)) {
            throw new Error("Access denied: cannot send sensitive credential or internal state files");
          }
          if (!existsSync(resolved)) {
            throw new Error(`File not found: ${resolved}`);
          }
          const st = statSync(resolved);
          if (!st.isFile()) {
            throw new Error(`Not a regular file: ${resolved}`);
          }
          if (st.size === 0) {
            throw new Error("File is empty (0 bytes)");
          }
          if (st.size > maxOutgoingFileBytes) {
            throw new Error(
              `File exceeds ${Math.round(maxOutgoingFileBytes / (1024 * 1024))} MB limit`,
            );
          }
          sendPath = resolved;
          displayFilename = displayFilename ?? sanitizeOutgoingFilename(basename(resolved));
          bytes = st.size;
        } else if (args.url?.trim()) {
          const downloaded = await downloadFileFromUrl(
            args.url.trim(),
            maxOutgoingFileBytes,
            fetchImpl,
          );
          const detectedMime = detectSupportedImageMimeType(downloaded.buf);
          const inferredExt =
            extensionForMime(detectedMime) || extensionForMime(downloaded.contentType);
          displayFilename =
            displayFilename ??
            downloaded.filename ??
            `attachment${inferredExt || ".bin"}`;
          if (!extname(displayFilename) && inferredExt) {
            displayFilename += inferredExt;
          }
          const ext = extname(displayFilename) || inferredExt || ".bin";
          tmpPath = join(tmpdir(), `minai-file-${Date.now()}-${randomBytes(6).toString("hex")}${ext}`);
          writeFileSync(tmpPath, downloaded.buf, { flag: "wx", mode: 0o600 });
          sendPath = tmpPath;
          bytes = downloaded.buf.length;
        } else {
          const decoded = decodeBase64Input(args.base64!);
          if (decoded.buf.length > maxOutgoingFileBytes) {
            throw new Error(
              `File exceeds ${Math.round(maxOutgoingFileBytes / (1024 * 1024))} MB limit`,
            );
          }
          const detectedMime = detectSupportedImageMimeType(decoded.buf);
          const inferredExt =
            extensionForMime(detectedMime) ||
            extensionForMime(decoded.dataUriMime) ||
            extensionForMime(args.mime_type);
          displayFilename = displayFilename ?? `attachment${inferredExt || ".bin"}`;
          if (!extname(displayFilename) && inferredExt) {
            displayFilename += inferredExt;
          }
          const ext = extname(displayFilename) || inferredExt || ".bin";
          tmpPath = join(tmpdir(), `minai-file-${Date.now()}-${randomBytes(6).toString("hex")}${ext}`);
          writeFileSync(tmpPath, decoded.buf, { flag: "wx", mode: 0o600 });
          sendPath = tmpPath;
          bytes = decoded.buf.length;
        }

        const msgId = await messenger.sendFile(chatId, sendPath, {
          caption,
          filename: displayFilename,
          viewtype,
        });
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                msgId,
                filename: displayFilename,
                bytes,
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
    tools: [reactTool, sendGifTool, sendFileTool],
    sections: [
      section("chat-media", () =>
        [
          "Chat media and file delivery tools:",
          "- `send_file`: attach and send any image, video, audio, or file directly in this Delta Chat conversation from a local `path` (e.g. `outbox/...` or an absolute path), an `http(s)://` `url`, or `base64`. ALWAYS use `send_file` when the user asks for an image, chart, document, or generated artifact, even if you produced it with bash or an MCP tool (like T3 Code / Codex). Also use `send_file` with `caption` for visual results where seeing each item helps the user recognize, judge, or compare (games, gameplay, apps, products, places, designs, screenshots, charts): send one photo+caption bubble per relevant item (at most 3-4 unless asked for more) with concise details and a verified Markdown link `[label](url)` (always a Google Maps link `https://www.google.com/maps/search/?api=1&query=...` for physical places/addresses) when available, fall back to text + verified links if clean images are unavailable, never spam images on text-only replies, and skip broken/logo/placeholder images. Never just paste a link to another app and make the user fetch the file themselves. If the attachment(s) + caption(s) already answer the user, output exact `NO_REPLY`.",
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
      send_file: { risk: "read" },
    },
    start: async (runtime) => {
      runtimeRef = runtime;
      return async () => {
        runtimeRef = undefined;
      };
    },
  };
}
