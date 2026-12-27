// Reference reducer for webxdc-native profile "ask" v1 (MIT License).
// Zero-dependency ES module shared between the HTML fallback and conformance tests.

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const VALID_STATES = new Set(["open", "answered", "cancelled", "expired"]);
const TERMINAL_STATES = new Set(["answered", "cancelled", "expired"]);
const VALID_KINDS = new Set(["question", "approval"]);
const VALID_SELECTIONS = new Set(["single", "multiple"]);
const VALID_STYLES = new Set(["default", "primary", "destructive"]);

// Strip Unicode Cc (except \n when multiline is true) and bidi marks.
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const CTRL_MULTI_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;

export function sanitizeText(value, { maxCodePoints, multiline = false }) {
  if (typeof value !== "string") return null;
  let cleaned = value.replace(BIDI_RE, "");
  cleaned = cleaned.replace(multiline ? CTRL_MULTI_RE : CTRL_SINGLE_RE, "");
  cleaned = cleaned.trim();
  const len = Array.from(cleaned).length;
  if (len < 1 || len > maxCodePoints) return null;
  return cleaned;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseOptionalText(value, opts) {
  if (value === undefined || value === null) return { ok: true, value: null };
  const s = sanitizeText(value, opts);
  if (s === null) return { ok: false, value: null };
  return { ok: true, value: s };
}

function parseOptionIds(raw, validIds, selection) {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) {
    return { ok: false, value: [] };
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !ID_RE.test(item)) return { ok: false, value: [] };
    if (!validIds.has(item) || seen.has(item)) return { ok: false, value: [] };
    seen.add(item);
    out.push(item);
  }
  if (selection === "single" && out.length > 1) return { ok: false, value: [] };
  return { ok: true, value: out };
}

export function validateSnapshot(payload) {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1) return null;
  if (!Number.isInteger(payload.seq) || payload.seq < 1) return null;
  if (typeof payload.state !== "string" || !VALID_STATES.has(payload.state)) return null;

  const kind = payload.kind === undefined || payload.kind === null ? "question" : payload.kind;
  if (typeof kind !== "string" || !VALID_KINDS.has(kind)) return null;

  const selection = payload.selection === undefined || payload.selection === null ? "single" : payload.selection;
  if (typeof selection !== "string" || !VALID_SELECTIONS.has(selection)) return null;
  if (kind === "approval" && selection === "multiple") return null;

  const title = parseOptionalText(payload.title, { maxCodePoints: 80, multiline: false });
  if (!title.ok) return null;

  const prompt = sanitizeText(payload.prompt, { maxCodePoints: 500, multiline: true });
  if (prompt === null) return null;

  const details = parseOptionalText(payload.details, { maxCodePoints: 500, multiline: true });
  if (!details.ok) return null;

  const allowFreeText =
    payload.allowFreeText === undefined || payload.allowFreeText === null ? false : payload.allowFreeText;
  if (typeof allowFreeText !== "boolean") return null;

  if (!Array.isArray(payload.options) || payload.options.length < 1 || payload.options.length > 8) {
    return null;
  }

  const options = [];
  const validIds = new Set();
  for (const rawOpt of payload.options) {
    if (!isPlainObject(rawOpt)) return null;
    if (typeof rawOpt.id !== "string" || !ID_RE.test(rawOpt.id) || validIds.has(rawOpt.id)) {
      return null;
    }
    const label = sanitizeText(rawOpt.label, { maxCodePoints: 60, multiline: false });
    if (label === null) return null;
    const description = parseOptionalText(rawOpt.description, { maxCodePoints: 120, multiline: false });
    if (!description.ok) return null;
    const style = rawOpt.style === undefined || rawOpt.style === null ? "default" : rawOpt.style;
    if (typeof style !== "string" || !VALID_STYLES.has(style)) return null;

    validIds.add(rawOpt.id);
    const opt = { id: rawOpt.id, label, style };
    if (description.value !== null) opt.description = description.value;
    options.push(opt);
  }

  let answer = null;
  if (payload.state === "answered") {
    if (!isPlainObject(payload.answer)) return null;
    const optIds = parseOptionIds(payload.answer.options, validIds, selection);
    if (!optIds.ok) return null;
    const text = parseOptionalText(payload.answer.text, { maxCodePoints: 500, multiline: true });
    if (!text.ok) return null;
    if (optIds.value.length === 0 && text.value === null) return null;
    answer = { options: optIds.value };
    if (text.value !== null) answer.text = text.value;
  } else if (payload.answer !== undefined && payload.answer !== null) {
    return null;
  }

  const normalized = {
    v: 1,
    seq: payload.seq,
    state: payload.state,
    kind,
    prompt,
    selection,
    options,
    allowFreeText,
  };
  if (title.value !== null) normalized.title = title.value;
  if (details.value !== null) normalized.details = details.value;
  if (answer !== null) normalized.answer = answer;
  return normalized;
}

export function validateAction(payload, snapshot) {
  if (!isPlainObject(payload) || !snapshot || snapshot.state !== "open") return null;
  if (payload.v !== 1) return null;
  if (payload.action === "dismiss") {
    return { action: "dismiss" };
  }
  if (payload.action !== "answer") return null;

  const validIds = new Set(snapshot.options.map((o) => o.id));
  const optIds = parseOptionIds(payload.options, validIds, snapshot.selection);
  if (!optIds.ok) return null;

  const text = parseOptionalText(payload.text, { maxCodePoints: 500, multiline: true });
  if (!text.ok) return null;
  if (text.value !== null && !snapshot.allowFreeText) return null;
  if (optIds.value.length === 0 && text.value === null) return null;

  const normalized = { action: "answer", options: optIds.value };
  if (text.value !== null) normalized.text = text.value;
  return normalized;
}

export function reduceAskUpdates(updates) {
  let snapshot = null;
  let pendingAction = null;

  if (!Array.isArray(updates)) {
    return { snapshot, pendingAction };
  }

  for (const update of updates) {
    if (!isPlainObject(update) || !isPlainObject(update.payload)) continue;
    if (snapshot !== null && TERMINAL_STATES.has(snapshot.state)) break;

    const payload = update.payload;
    if (typeof payload.action === "string") {
      if (snapshot === null || snapshot.state !== "open" || pendingAction !== null) continue;
      const action = validateAction(payload, snapshot);
      if (action !== null) pendingAction = action;
      continue;
    }

    const candidate = validateSnapshot(payload);
    if (candidate === null) continue;
    if (snapshot !== null && candidate.seq <= snapshot.seq) continue;

    snapshot = candidate;
    if (candidate.state !== "open") {
      pendingAction = null;
    } else if (pendingAction !== null) {
      pendingAction = validateAction({ v: 1, ...pendingAction }, snapshot);
    }
  }

  return { snapshot, pendingAction };
}
