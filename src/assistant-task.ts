import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sanitizeSingleLine } from "./presence.ts";

export type AssistantTaskState = "running" | "waiting" | "done" | "stopped" | "failed";
export type AssistantTaskStepState = "pending" | "running" | "done" | "failed" | "skipped";

export interface AssistantTaskStep {
  readonly id: string;
  readonly label: string;
  readonly state: AssistantTaskStepState;
}

export interface AssistantTaskSnapshot {
  readonly v: 1;
  readonly seq: number;
  readonly state: AssistantTaskState;
  readonly title: string;
  readonly statusLine?: string;
  readonly phrases?: readonly string[];
  readonly progress?: number;
  readonly canStop: boolean;
  readonly steps?: readonly AssistantTaskStep[];
  readonly resultSummary?: string;
}

export interface AssistantTaskTick {
  readonly v: 1;
  readonly t: "task_tick";
  readonly seq: number;
  readonly statusLine?: string;
  readonly phrases?: readonly string[];
  readonly progress?: number;
}

export const TERMINAL_TASK_STATES = new Set<AssistantTaskState>(["done", "stopped", "failed"]);
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

let cachedTaskXdc: Buffer | null = null;

export function getAssistantTaskXdcBuffer(): Buffer {
  if (cachedTaskXdc) return cachedTaskXdc;
  const xdcPath = fileURLToPath(
    new URL("../vendor/assistant-task/assistant-task-v1.task.xdc", import.meta.url),
  );
  cachedTaskXdc = readFileSync(xdcPath);
  return cachedTaskXdc;
}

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

const MAX_TASK_ENVELOPE_BYTES = 8192;

function fitAssistantTaskEnvelope(env: {
  payload: AssistantTaskSnapshot;
  summary: string;
  document?: string;
}): { payload: AssistantTaskSnapshot; summary: string; document?: string } {
  if (Buffer.byteLength(JSON.stringify(env), "utf8") <= MAX_TASK_ENVELOPE_BYTES) return env;
  let payload: AssistantTaskSnapshot = { ...env.payload };
  const rebuild = (p: AssistantTaskSnapshot) => ({ ...env, payload: p });
  if (payload.phrases) {
    const { phrases: _phrases, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.resultSummary) {
    const { resultSummary: _summary, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.steps) {
    const { steps: _steps, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.statusLine) {
    const { statusLine: _line, ...rest } = payload;
    payload = rest;
  }
  return rebuild(payload);
}

export function buildAssistantTaskEnvelope(
  snapshot: AssistantTaskSnapshot,
  opts: { isOpening?: boolean } = {},
): { payload: AssistantTaskSnapshot; summary: string; document?: string } {
  const detail = snapshot.statusLine ?? snapshot.phrases?.[0] ?? snapshot.state;
  const summary = clampSingleLine(`${snapshot.title}: ${detail}`, 160, snapshot.title);
  return fitAssistantTaskEnvelope({
    payload: snapshot,
    summary,
    ...(opts.isOpening ? { document: snapshot.title } : {}),
  });
}

export function isIncomingTaskStopAction(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const rec = payload as Record<string, unknown>;
  return rec.v === 1 && rec.action === "stop";
}
