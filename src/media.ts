import type { Api, ImageContent, Message, Model, TextContent } from "@earendil-works/pi-ai";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";

export const MAX_INCOMING_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_RAW_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_IMAGE_TURNS = 3;

const IMAGE_MARKER_RE = /\[\[minai-image:([^\]]+)\]\]/g;

export function detectSupportedImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

export interface StagedMedia {
  readonly absPath: string;
  readonly relPath: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly detectedImageMime?: string;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "";
  const totalSec = Math.max(1, Math.round(durationMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function buildImageMarker(relPath: string): string {
  return `[[minai-image:${relPath}]]`;
}

function sanitizeFileName(raw: string | null | undefined, fallbackPath: string): string {
  const base = basename((raw && raw.trim()) || fallbackPath || "attachment");
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return cleaned || "attachment";
}

function extensionForImageMime(mime: string): string {
  switch (mime) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return "";
  }
}

export function pruneInboxDir(inboxDir: string, nowMs = Date.now(), retentionMs = INBOX_RETENTION_MS): void {
  if (!existsSync(inboxDir)) return;
  try {
    for (const entry of readdirSync(inboxDir)) {
      const full = join(inboxDir, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && nowMs - st.mtimeMs > retentionMs) {
          unlinkSync(full);
        }
      } catch {
        // Ignore individual file errors during best-effort cleanup.
      }
    }
  } catch {
    // Ignore directory read errors.
  }
}

function readFileHeader(filePath: string, maxBytes = 64): Buffer {
  const buf = Buffer.alloc(maxBytes);
  const fd = openSync(filePath, "r");
  try {
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

export function stageIncomingFile(
  inboxDir: string,
  msgId: number,
  srcPath: string,
  opts?: {
    fileName?: string | null;
    maxBytes?: number;
    nowMs?: number;
  },
): StagedMedia {
  const maxBytes = opts?.maxBytes ?? MAX_INCOMING_MEDIA_BYTES;
  if (!existsSync(srcPath)) {
    throw new Error(`Attachment file not found: ${srcPath}`);
  }
  const st = statSync(srcPath);
  if (!st.isFile()) {
    throw new Error("Attachment path is not a regular file");
  }
  if (st.size > maxBytes) {
    throw new Error(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }

  mkdirSync(inboxDir, { recursive: true });
  pruneInboxDir(inboxDir, opts?.nowMs);

  const head = readFileHeader(srcPath, 64);
  const detectedImageMime = detectSupportedImageMimeType(head);

  let safeName = sanitizeFileName(opts?.fileName, srcPath);
  if (!extname(safeName) && detectedImageMime) {
    safeName += extensionForImageMime(detectedImageMime);
  }
  const relPath = `${msgId}-${safeName}`;
  const absPath = join(inboxDir, relPath);
  if (existsSync(absPath)) {
    const existing = lstatSync(absPath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink in inbox: ${relPath}`);
    }
    unlinkSync(absPath);
  }
  copyFileSync(srcPath, absPath, fsConstants.COPYFILE_EXCL);

  return {
    absPath,
    relPath,
    fileName: safeName,
    bytes: st.size,
    detectedImageMime,
  };
}

function resolveInsideInbox(inboxDir: string, relPath: string): string | null {
  const root = resolve(inboxDir);
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    const realRel = relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function extractMarkersFromText(text: string): { cleanedText: string; relPaths: string[] } {
  const relPaths: string[] = [];
  const cleanedText = text
    .replace(IMAGE_MARKER_RE, (_m, relPath: string) => {
      const trimmed = relPath.trim();
      if (trimmed) relPaths.push(trimmed);
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { cleanedText, relPaths };
}

export async function expandImagesInMessages(
  messages: readonly Message[],
  opts: {
    readonly inboxDir: string;
    readonly model: Model<Api> | undefined;
    readonly imageProcessor?: ImageProcessor;
    readonly maxTurnsWithImages?: number;
  },
): Promise<readonly Message[]> {
  const maxTurns = opts.maxTurnsWithImages ?? DEFAULT_MAX_IMAGE_TURNS;

  // Identify all user message indices that carry minai image markers.
  const markerIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;
    const raw =
      typeof msg.content === "string"
        ? msg.content
        : msg.content
            .filter((b): b is TextContent => b.type === "text")
            .map((b) => b.text)
            .join("\n");
    if (raw.includes("[[minai-image:")) {
      markerIndices.push(i);
    }
  }

  if (markerIndices.length === 0) return messages;

  const activeIndices = new Set(markerIndices.slice(-maxTurns));
  const modelSupportsImages = Boolean(opts.model?.input.includes("image"));
  const limits = opts.model ? imageLimits(opts.model) : undefined;

  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== "user") {
      out.push(msg);
      continue;
    }

    const baseBlocks: (TextContent | ImageContent)[] =
      typeof msg.content === "string"
        ? [{ type: "text", text: msg.content }]
        : msg.content.map((b) => ({ ...b }));

    const relPaths: string[] = [];
    const cleanedBlocks: (TextContent | ImageContent)[] = [];
    for (const block of baseBlocks) {
      if (block.type === "text" && block.text.includes("[[minai-image:")) {
        const { cleanedText, relPaths: found } = extractMarkersFromText(block.text);
        relPaths.push(...found);
        cleanedBlocks.push({ type: "text", text: cleanedText });
      } else {
        cleanedBlocks.push(block);
      }
    }

    if (relPaths.length === 0) {
      out.push(msg);
      continue;
    }

    if (!activeIndices.has(i)) {
      out.push({
        ...msg,
        content: cleanedBlocks.length === 1 && cleanedBlocks[0]!.type === "text"
          ? cleanedBlocks[0]!.text
          : cleanedBlocks,
      });
      continue;
    }

    if (!modelSupportsImages) {
      const modelLabel = opts.model ? `${opts.model.provider}/${opts.model.id}` : "current model";
      cleanedBlocks.push({
        type: "text",
        text: `[Note: ${modelLabel} does not support image input. Switch to a vision model with /model to inspect the attached image(s).]`,
      });
      out.push({ ...msg, content: cleanedBlocks });
      continue;
    }

    const notes: string[] = [];
    for (const relPath of relPaths) {
      const absPath = resolveInsideInbox(opts.inboxDir, relPath);
      if (!absPath || !existsSync(absPath)) {
        notes.push(`[Image no longer in inbox: ${relPath}]`);
        continue;
      }
      try {
        const bytes = readFileSync(absPath);
        const mime = detectSupportedImageMimeType(bytes);
        if (!mime) {
          notes.push(`[Unsupported image format: ${relPath}]`);
          continue;
        }
        if (opts.imageProcessor && limits) {
          const fitted = await fitImage(bytes, mime, limits, opts.imageProcessor);
          if (fitted.kind === "fitted") {
            cleanedBlocks.push(fitted.image);
          } else {
            notes.push(`[Image omitted (${relPath}): ${fitted.note}]`);
          }
        } else if (bytes.length <= MAX_RAW_INLINE_IMAGE_BYTES) {
          cleanedBlocks.push({
            type: "image",
            data: bytes.toString("base64"),
            mimeType: mime,
          });
        } else {
          notes.push(
            `[Image too large to inline without image processor (${formatBytes(bytes.length)}): inspect ${relPath} with read/bash]`,
          );
        }
      } catch {
        notes.push(`[Failed to load image: ${relPath}]`);
      }
    }

    if (notes.length > 0) {
      cleanedBlocks.push({ type: "text", text: notes.join("\n") });
    }

    out.push({ ...msg, content: cleanedBlocks });
  }

  return out;
}
