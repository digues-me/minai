import { crc32 } from "node:zlib";
import {
  HTML_CARD_MAX_ASPECT_RATIO,
  HTML_CARD_MAX_HTML_BYTES,
  HTML_CARD_MIN_ASPECT_RATIO,
  parseHtmlManifest,
  validateHtmlArchiveEntries,
} from "webxdc-native";

export interface BuildHtmlCardInput {
  readonly title: string;
  readonly html: string;
  readonly aspectRatio?: number;
}

export interface BuiltHtmlCard {
  readonly zip: Buffer;
  readonly filename: string;
  readonly aspectRatio: number;
  readonly reservedHeightPx: number;
  readonly htmlBytes: number;
}

interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeTomlString(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

function slugifyFilename(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return `${base || "card"}.html.xdc`;
}

/**
 * Strips disallowed active/external elements so generated `card.html` always complies with
 * `webxdc-native` `html` v1 CSP and zero-network rules.
 */
function sanitizeCardHtmlFragment(raw: string): string {
  let out = raw;
  out = out.replace(/<\s*(script|iframe|frame|object|embed|video|audio|base)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  out = out.replace(/<\s*(script|iframe|frame|object|embed|video|audio|base|link)\b[^>]*\/?>/gi, "");
  out = out.replace(/<\s*meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*\/?>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  out = out.replace(/\s(?:src|href|poster|srcset)\s*=\s*(?:"\s*(?:https?:|file:|blob:|javascript:|mailto:|tel:)[^"]*"|'\s*(?:https?:|file:|blob:|javascript:|mailto:|tel:)[^']*')/gi, "");
  out = out.replace(/url\(\s*['"]?\s*(?:https?:|file:|blob:|javascript:)[^)]*\)/gi, "none");
  return out.trim();
}

const CARD_BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f5f6f8;
  --border: rgba(15, 23, 42, 0.10);
  --text: #0f172a;
  --muted: #5b6472;
  --accent: #007aff;
  --ok-bg: rgba(22, 163, 74, 0.13);
  --ok-fg: #15803d;
  --warn-bg: rgba(217, 119, 6, 0.14);
  --warn-fg: #b45309;
  --bad-bg: rgba(220, 38, 38, 0.13);
  --bad-fg: #b91c1c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #15171a;
    --surface: #1f2328;
    --border: rgba(255, 255, 255, 0.11);
    --text: #f3f5f8;
    --muted: #9aa3b2;
    --accent: #4da3ff;
    --ok-bg: rgba(34, 197, 94, 0.18);
    --ok-fg: #4ade80;
    --warn-bg: rgba(245, 158, 11, 0.20);
    --warn-fg: #fbbf24;
    --bad-bg: rgba(248, 113, 113, 0.20);
    --bad-fg: #f87171;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", system-ui, sans-serif;
  font-size: 17px;
  line-height: 1.38;
  -webkit-font-smoothing: antialiased;
}
.card {
  padding: 16px 16px 18px;
}
.card-title {
  margin: 0 0 12px;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.22;
}
h1, h2, h3 {
  margin: 14px 0 6px;
  font-weight: 700;
  letter-spacing: -0.015em;
  line-height: 1.25;
}
h1 { font-size: 20px; }
h2 { font-size: 17px; }
h3 { font-size: 15px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
p { margin: 6px 0; }
.muted { color: var(--muted); font-size: 15px; }
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin: 10px 0 12px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px 12px;
}
.kpi-label {
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 2px;
}
.kpi-value {
  font-size: 19px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0 12px;
  font-size: 15px;
}
th {
  text-align: left;
  font-size: 13px;
  font-weight: 600;
  color: var(--muted);
  padding: 6px 6px 6px 0;
  border-bottom: 1px solid var(--border);
}
td {
  padding: 7px 6px 7px 0;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
tr:last-child td { border-bottom: none; }
th.num, td.num, .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}
.badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
.badge.warn { background: var(--warn-bg); color: var(--warn-fg); }
.badge.bad { background: var(--bad-bg); color: var(--bad-fg); }
ul {
  margin: 6px 0 10px;
  padding-left: 18px;
}
li { margin: 4px 0; }
.divider {
  height: 1px;
  background: var(--border);
  margin: 12px 0;
}
`.trim();

function wrapHtmlDocument(title: string, bodyOrDoc: string, scrollable: boolean): string {
  const sanitized = sanitizeCardHtmlFragment(bodyOrDoc);
  const hasHtmlShell = /<\s*html\b/i.test(sanitized) && /<\s*body\b/i.test(sanitized);
  if (hasHtmlShell) {
    return sanitized;
  }
  const hasHeading = /<\s*h1\b|class\s*=\s*["'][^"']*card-title/i.test(sanitized);
  const titleMarkup = hasHeading ? "" : `<div class="card-title">${escapeHtmlText(title)}</div>`;
  const scrollCss = scrollable
    ? "body { max-width: 560px; margin: 0 auto; padding-bottom: 24px; }"
    : "html, body { overflow: hidden; }";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>${escapeHtmlText(title)}</title>
<style>${CARD_BASE_CSS}\n${scrollCss}</style>
</head>
<body>
<div class="card">${titleMarkup}${sanitized}</div>
</body>
</html>`;
}

/** Minimal zero-dependency store-mode ZIP builder for small `.html.xdc` packages. */
function buildStoreZip(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = entry.data;
    const checksum = crc32(dataBuf) >>> 0;
    const size = dataBuf.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // compression method: store
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date (fixed deterministic)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(0, 10); // store
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildHtmlCardXdc(input: BuildHtmlCardInput): BuiltHtmlCard {
  const cleanTitle = input.title.trim().slice(0, 80) || "Summary";
  const rawRatio =
    typeof input.aspectRatio === "number" && Number.isFinite(input.aspectRatio)
      ? input.aspectRatio
      : 0.75;
  const aspectRatio = Math.round(
    Math.min(Math.max(rawRatio, HTML_CARD_MIN_ASPECT_RATIO), HTML_CARD_MAX_ASPECT_RATIO) * 100,
  ) / 100;

  const nativeJsonObj = {
    schema: 1,
    type: "html",
    version: 1,
    aspectRatio,
  };
  const parsedManifest = parseHtmlManifest(nativeJsonObj);
  if (!parsedManifest) {
    throw new Error("Invalid html v1 manifest");
  }

  const cardHtmlStr = wrapHtmlDocument(cleanTitle, input.html, false);
  const indexHtmlStr = wrapHtmlDocument(cleanTitle, input.html, true);
  const cardHtmlBuf = Buffer.from(cardHtmlStr, "utf8");
  if (cardHtmlBuf.length > HTML_CARD_MAX_HTML_BYTES) {
    throw new Error(`HTML card exceeds ${HTML_CARD_MAX_HTML_BYTES} bytes (${cardHtmlBuf.length} bytes)`);
  }

  const manifestToml = `name = "${escapeTomlString(cleanTitle)}"\ndescription = "Visual summary card"\n`;
  const entries: ZipEntry[] = [
    { name: "manifest.toml", data: Buffer.from(manifestToml, "utf8") },
    { name: "native.json", data: Buffer.from(`${JSON.stringify(nativeJsonObj)}\n`, "utf8") },
    { name: "card.html", data: cardHtmlBuf },
    { name: "index.html", data: Buffer.from(indexHtmlStr, "utf8") },
  ];

  const validation = validateHtmlArchiveEntries(
    entries.map((e) => ({ name: e.name, uncompressedBytes: e.data.length })),
  );
  if (!validation.ok) {
    throw new Error(`Invalid HTML card archive: ${validation.reason}`);
  }

  return {
    zip: buildStoreZip(entries),
    filename: slugifyFilename(cleanTitle),
    aspectRatio: parsedManifest.aspectRatio,
    reservedHeightPx: parsedManifest.reservedHeightPx,
    htmlBytes: cardHtmlBuf.length,
  };
}
