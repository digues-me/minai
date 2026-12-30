import {
  isAssistantTaskStopAction,
  sanitizeSingleLine,
  TERMINAL_ASSISTANT_TASK_STATES,
  type AssistantTaskSnapshot,
  type AssistantTaskState,
  type AssistantTaskStep,
  type AssistantTaskStepState,
  type AssistantTaskTick,
} from "chat-primitives/primitives";
import {
  buildAssistantTaskEnvelope as buildBaseEnvelope,
  getAssistantTaskXdcBuffer,
} from "chat-primitives/webxdc";

export {
  getAssistantTaskXdcBuffer,
  type AssistantTaskSnapshot,
  type AssistantTaskState,
  type AssistantTaskStep,
  type AssistantTaskStepState,
  type AssistantTaskTick,
};

export const TERMINAL_TASK_STATES: ReadonlySet<AssistantTaskState> = TERMINAL_ASSISTANT_TASK_STATES;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

function clampSingleLine(raw: string, maxLen: number, fallback: string): string {
  const cleaned = sanitizeSingleLine(raw, maxLen);
  if (cleaned) return cleaned;
  const trimmed = Array.from(raw.replace(/[\r\n\t]+/g, " ").trim())
    .slice(0, maxLen)
    .join("")
    .trim();
  return sanitizeSingleLine(trimmed, maxLen) ?? fallback;
}

export function sanitizeTaskPhrases(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    const clean = clampSingleLine(item, 160, "");
    if (clean && !out.includes(clean)) {
      out.push(clean);
      if (out.length >= 8) break;
    }
  }
  return out.length > 0 ? out : undefined;
}

export function buildAssistantTaskSnapshot(input: {
  seq: number;
  state: AssistantTaskState;
  title: string;
  statusLine?: string;
  phrases?: readonly string[];
  progress?: number;
  canStop?: boolean;
  steps?: readonly AssistantTaskStep[];
  resultSummary?: string;
}): AssistantTaskSnapshot {
  const seq = Math.max(1, Math.floor(input.seq));
  const isTerminal = TERMINAL_TASK_STATES.has(input.state);
  const title = clampSingleLine(input.title, 80, "Background task");
  const statusLine = input.statusLine ? clampSingleLine(input.statusLine, 160, "") : undefined;
  const phrases = !isTerminal ? sanitizeTaskPhrases(input.phrases) : undefined;
  const progress =
    typeof input.progress === "number" && Number.isFinite(input.progress)
      ? Math.min(1, Math.max(0, input.progress))
      : undefined;
  const steps = input.steps
    ?.filter((s) => STEP_ID_RE.test(s.id))
    .slice(0, 12)
    .map((s) => ({
      id: s.id,
      label: clampSingleLine(s.label, 80, s.id),
      state: s.state,
    }));
  const resultSummary = input.resultSummary
    ? Array.from(input.resultSummary.trim()).slice(0, 500).join("").trim() || undefined
    : undefined;

  return {
    v: 1,
    seq,
    state: input.state,
    title,
    ...(statusLine ? { statusLine } : {}),
    ...(phrases ? { phrases } : {}),
    ...(progress !== undefined ? { progress } : {}),
    canStop: !isTerminal && input.canStop !== false,
    ...(steps && steps.length > 0 ? { steps } : {}),
    ...(resultSummary ? { resultSummary } : {}),
  };
}

export function buildAssistantTaskTick(input: {
  seq: number;
  statusLine?: string;
  phrases?: readonly string[];
  progress?: number;
}): AssistantTaskTick | null {
  const seq = Math.max(1, Math.floor(input.seq));
  const statusLine = input.statusLine ? clampSingleLine(input.statusLine, 160, "") : undefined;
  const phrases = sanitizeTaskPhrases(input.phrases);
  const progress =
    typeof input.progress === "number" && Number.isFinite(input.progress)
      ? Math.min(1, Math.max(0, input.progress))
      : undefined;
  if (!statusLine && !phrases && progress === undefined) return null;
  return {
    v: 1,
    t: "task_tick",
    seq,
    ...(statusLine ? { statusLine } : {}),
    ...(phrases ? { phrases } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}

export function buildAssistantTaskEnvelope(
  snapshot: AssistantTaskSnapshot,
  opts: { isOpening?: boolean } = {},
): { payload: AssistantTaskSnapshot; summary: string; document?: string } {
  const env = buildBaseEnvelope(snapshot, {
    includeDocument: Boolean(opts.isOpening),
    notify: false,
    usePhraseFallback: true,
    clampSummary: true,
  });
  return {
    payload: env.payload,
    summary: env.summary,
    ...(env.document !== undefined ? { document: env.document } : {}),
  };
}

export function isIncomingTaskStopAction(payload: unknown): boolean {
  return isAssistantTaskStopAction(payload);
}
