import { codePointLength } from "chat-primitives/primitives";

export {
  MAX_BATCH_TEXT_CODE_POINTS,
  MAX_DETAILS_CODE_POINTS,
  buildTerminalSnapshot,
  codePointLength,
  escapeControlAndBidi,
  parseIncomingAction,
  reduceAskUpdates,
  sanitizeText,
  sliceCodePoints,
  snapshotToWirePayload,
  utf8ByteLength,
  validateAction,
  validateSnapshot,
  type ApprovalCardInput,
  type AskAction,
  type AskBatchAnswer,
  type AskBatchQuestion,
  type AskKind,
  type AskOptionInput,
  type AskOptionStyle,
  type AskSelection,
  type AskSnapshot,
  type BatchQuestionCardInput,
  type BatchQuestionItemInput,
  type QuestionCardInput,
  type TerminalOutcome,
} from "chat-primitives/primitives";

export {
  MAX_UPDATE_BYTES,
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type StatusUpdateEnvelope,
} from "chat-primitives/webxdc";

const APPROVAL_FORMAT_MAX_INDENT_DEPTH = 6;
const APPROVAL_INLINE_STRING_MAX = 80;
const APPROVAL_INLINE_ARRAY_MAX_ITEMS = 4;
const APPROVAL_INLINE_ARRAY_MAX_CHARS = 80;
const AMBIGUOUS_SCALAR_RE =
  /^(?:true|false|null|undefined|\(empty(?: list| object)?\)|\(no arguments\)|\(circular\)|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/i;

function humanizeApprovalKey(key: string): string {
  if (!key) return '""';
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) return JSON.stringify(key);
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return JSON.stringify(key);
  const formatted = words.map((word, idx) => {
    const isAcronym = word.length >= 2 && word === word.toUpperCase() && /[A-Z]/.test(word);
    if (isAcronym) return word;
    const lower = word.toLowerCase();
    return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  });
  return formatted.join(" ");
}

function buildKeyLabels(keys: readonly string[]): Map<string, string> {
  const candidates = keys.map((key) => ({ key, label: humanizeApprovalKey(key) }));
  const counts = new Map<string, number>();
  for (const { label } of candidates) {
    const norm = label.toLowerCase();
    counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const { key, label } of candidates) {
    const safeRaw = /^[a-zA-Z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
    result.set(key, (counts.get(label.toLowerCase()) ?? 0) > 1 ? safeRaw : label);
  }
  return result;
}

function needsStringQuoting(normalized: string): boolean {
  if (normalized.length === 0) return true;
  if (normalized !== normalized.trim()) return true;
  if (AMBIGUOUS_SCALAR_RE.test(normalized)) return true;
  if (normalized.includes(", ")) return true;
  if (normalized.startsWith('"') && normalized.endsWith('"')) return true;
  return false;
}

function formatStringScalar(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n");
  if (needsStringQuoting(normalized)) {
    return JSON.stringify(normalized);
  }
  return normalized;
}

function isSimpleInlinePrimitive(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return true;
  }
  if (typeof value === "string") {
    const normalized = value.replace(/\r\n/g, "\n");
    return (
      normalized.length <= 40 &&
      !normalized.includes("\n") &&
      !normalized.includes(",")
    );
  }
  return false;
}

function formatPrimitiveInline(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return "(function)";
  if (typeof value === "string") return formatStringScalar(value);
  return String(value);
}

function nextIndent(indent: string, depth: number): string {
  return depth < APPROVAL_FORMAT_MAX_INDENT_DEPTH ? `${indent}  ` : indent;
}

function formatBlockStringLines(value: string, indent: string): string[] {
  const normalized = value.replace(/\r\n/g, "\n");
  return normalized.split("\n").map((line) => {
    if (line.length > 0 && line !== line.trimEnd()) {
      return `${indent}| ${JSON.stringify(line)}`;
    }
    return `${indent}| ${line}`;
  });
}

function formatApprovalValueLines(
  value: unknown,
  indent: string,
  depth: number,
  seen: WeakSet<object>,
): string[] {
  if (value === null || value === undefined || typeof value !== "object") {
    if (typeof value === "string") {
      const normalized = value.replace(/\r\n/g, "\n");
      if (normalized.includes("\n") || codePointLength(normalized) > APPROVAL_INLINE_STRING_MAX) {
        return formatBlockStringLines(normalized, indent);
      }
      return [`${indent}${formatStringScalar(normalized)}`];
    }
    return [`${indent}${formatPrimitiveInline(value)}`];
  }

  if (seen.has(value)) {
    return [`${indent}(circular)`];
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return [`${indent}(empty list)`];
      const childIndent = nextIndent(indent, depth);
      const lines: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = Object.prototype.hasOwnProperty.call(value, i) ? value[i] : undefined;
        if (item === null || item === undefined || typeof item !== "object") {
          if (typeof item === "string") {
            const normalized = item.replace(/\r\n/g, "\n");
            if (normalized.includes("\n")) {
              lines.push(`${indent}-`);
              lines.push(...formatBlockStringLines(normalized, childIndent));
            } else {
              lines.push(`${indent}- ${formatStringScalar(normalized)}`);
            }
          } else {
            lines.push(`${indent}- ${formatPrimitiveInline(item)}`);
          }
        } else if (Array.isArray(item)) {
          if (item.length === 0) {
            lines.push(`${indent}- (empty list)`);
          } else {
            lines.push(`${indent}-`);
            lines.push(...formatApprovalValueLines(item, childIndent, depth + 1, seen));
          }
        } else {
          const objLines = formatApprovalObjectLines(
            item as Record<string, unknown>,
            childIndent,
            depth + 1,
            seen,
          );
          if (objLines.length === 0) {
            lines.push(`${indent}- (empty object)`);
          } else if (childIndent.length > indent.length) {
            const first = objLines[0]!.slice(childIndent.length);
            lines.push(`${indent}- ${first}`);
            lines.push(...objLines.slice(1));
          } else {
            lines.push(`${indent}-`);
            lines.push(...objLines);
          }
        }
      }
      return lines;
    }

    const objLines = formatApprovalObjectLines(
      value as Record<string, unknown>,
      indent,
      depth,
      seen,
    );
    return objLines.length > 0 ? objLines : [`${indent}(empty object)`];
  } finally {
    seen.delete(value);
  }
}

function formatApprovalObjectLines(
  obj: Record<string, unknown>,
  indent: string,
  depth: number,
  seen: WeakSet<object>,
): string[] {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return [];
  const labels = buildKeyLabels(entries.map(([k]) => k));
  const childIndent = nextIndent(indent, depth);
  const lines: string[] = [];

  for (const [key, val] of entries) {
    const label = labels.get(key) ?? key;
    if (val === null || typeof val === "boolean" || typeof val === "number" || typeof val === "bigint") {
      lines.push(`${indent}${label}: ${formatPrimitiveInline(val)}`);
      continue;
    }
    if (typeof val === "string") {
      const normalized = val.replace(/\r\n/g, "\n");
      if (
        !normalized.includes("\n") &&
        codePointLength(normalized) <= APPROVAL_INLINE_STRING_MAX
      ) {
        lines.push(`${indent}${label}: ${formatStringScalar(normalized)}`);
      } else {
        lines.push(`${indent}${label}:`);
        lines.push(...formatBlockStringLines(normalized, childIndent));
      }
      continue;
    }
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${indent}${label}: (empty list)`);
      } else if (
        val.length <= APPROVAL_INLINE_ARRAY_MAX_ITEMS &&
        Array.from({ length: val.length }, (_, i) =>
          Object.prototype.hasOwnProperty.call(val, i) && isSimpleInlinePrimitive(val[i]),
        ).every(Boolean)
      ) {
        const joined = val.map((item) => formatPrimitiveInline(item)).join(", ");
        if (codePointLength(joined) <= APPROVAL_INLINE_ARRAY_MAX_CHARS) {
          lines.push(`${indent}${label}: ${joined}`);
          continue;
        }
        lines.push(`${indent}${label}:`);
        lines.push(...formatApprovalValueLines(val, childIndent, depth + 1, seen));
      } else {
        lines.push(`${indent}${label}:`);
        lines.push(...formatApprovalValueLines(val, childIndent, depth + 1, seen));
      }
      continue;
    }
    if (typeof val === "object") {
      if (seen.has(val)) {
        lines.push(`${indent}${label}: (circular)`);
        continue;
      }
      const nestedEntries = Object.entries(val as Record<string, unknown>).filter(
        ([, v]) => v !== undefined,
      );
      if (nestedEntries.length === 0) {
        lines.push(`${indent}${label}: (empty object)`);
      } else {
        lines.push(`${indent}${label}:`);
        lines.push(...formatApprovalValueLines(val, childIndent, depth + 1, seen));
      }
      continue;
    }
    lines.push(`${indent}${label}: ${formatPrimitiveInline(val)}`);
  }

  return lines;
}

/**
 * Formats tool approval arguments into a clean, human-readable key/value layout
 * instead of raw JSON, without truncating any argument data.
 */
export function formatApprovalArgs(value: unknown): string {
  if (value === null || value === undefined) return "(no arguments)";
  if (typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return "(no arguments)";
    const seen = new WeakSet<object>();
    seen.add(value);
    return formatApprovalObjectLines(value as Record<string, unknown>, "", 0, seen).join("\n");
  }
  return formatApprovalValueLines(value, "", 0, new WeakSet<object>()).join("\n");
}

