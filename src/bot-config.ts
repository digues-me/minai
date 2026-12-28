import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRoutines } from "./modules/routines.ts";

export const MAX_BOT_CONFIG_UPDATE_BYTES = 8_192;
export const MAX_DOC_CONTENT_CODE_POINTS = 4_000;

export type BotConfigDocument = {
  readonly id: string;
  readonly name: string;
  readonly rev: string;
  readonly editable: boolean;
  readonly content: string;
};

export type BotConfigRoutine = {
  readonly id: string;
  readonly label: string;
  readonly schedule?: string;
  readonly enabled: boolean;
  readonly canRunNow: boolean;
};

export type BotConfigSetting = {
  readonly id: string;
  readonly label: string;
  readonly kind: "toggle" | "select";
  readonly value: boolean | string;
  readonly options?: string[];
};

export type BotConfigSnapshot = {
  readonly v: 1;
  readonly seq: number;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly notice?: string;
  readonly documents: BotConfigDocument[];
  readonly routines: BotConfigRoutine[];
  readonly settings: BotConfigSetting[];
};

export type BotConfigAction =
  | { readonly action: "update_document"; readonly seq: number; readonly id: string; readonly baseRev: string; readonly content: string }
  | { readonly action: "toggle_routine"; readonly seq: number; readonly id: string; readonly enabled: boolean }
  | { readonly action: "run_routine"; readonly seq: number; readonly id: string }
  | { readonly action: "set_setting"; readonly seq: number; readonly id: string; readonly value: boolean | string }
  | { readonly action: "close"; readonly seq: number };

const ALLOWED_DOCS: ReadonlyArray<{ readonly id: string; readonly name: string; readonly file: string; readonly editable: boolean }> = [
  { id: "soul", name: "SOUL.md", file: "SOUL.md", editable: true },
  { id: "rules", name: "RULES.md", file: "RULES.md", editable: true },
  { id: "memory", name: "MEMORY.md", file: "MEMORY.md", editable: true },
];

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const CTRL_MULTI_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;

let cachedBotConfigXdc: Buffer | null = null;

export function getBotConfigXdcBuffer(): Buffer {
  if (cachedBotConfigXdc) return cachedBotConfigXdc;
  const xdcPath = fileURLToPath(
    new URL("../vendor/bot-config/bot-config-v1.config.xdc", import.meta.url),
  );
  cachedBotConfigXdc = readFileSync(xdcPath);
  return cachedBotConfigXdc;
}

function sanitizeText(value: unknown, opts: { min?: number; max: number; multiline?: boolean }): string | null {
  if (typeof value !== "string") return null;
  const min = opts.min ?? 1;
  let s = opts.multiline ? value.replace(/\r\n?/g, "\n") : value;
  s = s.replace(opts.multiline ? CTRL_MULTI_RE : CTRL_SINGLE_RE, "").replace(BIDI_RE, "");
  if (!opts.multiline) s = s.trim();
  const len = Array.from(s).length;
  if (len < min || len > opts.max) return null;
  return s;
}

function computeRev(content: string): string {
  return `r-${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8)}`;
}

function formatSchedule(intervalMinutes: number): string {
  if (intervalMinutes >= 60 && intervalMinutes % 60 === 0) {
    return `Every ${intervalMinutes / 60}h`;
  }
  return `Every ${intervalMinutes}m`;
}

function formatRoutineLabel(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ")
    .slice(0, 60);
}

export function buildBotConfigEnvelope(
  snapshot: BotConfigSnapshot,
  opts?: { isOpening?: boolean; silent?: boolean },
): { payload: BotConfigSnapshot; summary: string; document: string; notify?: Record<string, string> } {
  const summary = snapshot.notice ? `${snapshot.title}: ${snapshot.notice}` : snapshot.title;
  const safeSummary = Array.from(summary).slice(0, 140).join("");
  const env: { payload: BotConfigSnapshot; summary: string; document: string; notify?: Record<string, string> } = {
    payload: snapshot,
    summary: safeSummary,
    document: snapshot.title,
  };
  if (opts?.isOpening && !opts?.silent) {
    env.notify = { "*": safeSummary };
  }
  return env;
}

export function buildWorkspaceConfigSnapshot(
  workspaceDir: string,
  opts: { seq: number; title?: string; state?: "open" | "closed"; notice?: string },
): BotConfigSnapshot {
  const title = sanitizeText(opts.title ?? "Bot settings", { min: 1, max: 80 }) ?? "Bot settings";
  const notice = opts.notice ? sanitizeText(opts.notice, { min: 1, max: 200 }) ?? undefined : undefined;
  const state = opts.state ?? "open";

  if (state === "closed") {
    return {
      v: 1,
      seq: opts.seq,
      state: "closed",
      title,
      ...(notice ? { notice } : {}),
      documents: [],
      routines: [],
      settings: [],
    };
  }

  const seenRoutineIds = new Set<string>();
  const routines: BotConfigRoutine[] = loadRoutines(join(workspaceDir, "routines"))
    .filter((r) => ID_RE.test(r.id) && !seenRoutineIds.has(r.id) && (seenRoutineIds.add(r.id), true))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      label: formatRoutineLabel(r.id),
      schedule: formatSchedule(r.intervalMinutes),
      enabled: r.enabled,
      canRunNow: true,
    }));

  // Load allowlisted docs and fit within the 8,192 UTF-8 byte update limit.
  const rawDocs: BotConfigDocument[] = [];
  for (const spec of ALLOWED_DOCS) {
    const filePath = join(workspaceDir, spec.file);
    const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const normalized = raw.replace(/\r\n?/g, "\n").replace(CTRL_MULTI_RE, "").replace(BIDI_RE, "");
    const cps = Array.from(normalized);
    const fitsLimit = cps.length <= MAX_DOC_CONTENT_CODE_POINTS && normalized === raw.replace(/\r\n?/g, "\n");
    const content = cps.length <= MAX_DOC_CONTENT_CODE_POINTS
      ? normalized
      : cps.slice(0, MAX_DOC_CONTENT_CODE_POINTS).join("");
    rawDocs.push({
      id: spec.id,
      name: spec.name,
      rev: computeRev(raw),
      editable: spec.editable && fitsLimit,
      content,
    });
  }

  // Ensure serialized envelope stays <= 8,192 UTF-8 bytes by trimming largest docs (by UTF-8 bytes) read-only.
  const documents: BotConfigDocument[] = [...rawDocs];
  for (let guard = 0; guard < 24; guard += 1) {
    const candidate: BotConfigSnapshot = {
      v: 1,
      seq: opts.seq,
      state: "open",
      title,
      ...(notice ? { notice } : {}),
      documents,
      routines,
      settings: [],
    };
    const bytes = Buffer.byteLength(
      JSON.stringify(buildBotConfigEnvelope(candidate, { isOpening: opts.seq === 1 })),
      "utf8",
    );
    if (bytes <= MAX_BOT_CONFIG_UPDATE_BYTES) {
      return candidate;
    }
    let largestIdx = -1;
    let largestBytes = 0;
    for (let i = 0; i < documents.length; i += 1) {
      const docBytes = Buffer.byteLength(documents[i]!.content, "utf8");
      if (docBytes > largestBytes) {
        largestBytes = docBytes;
        largestIdx = i;
      }
    }
    if (largestIdx === -1) break;
    const target = documents[largestIdx]!;
    const cps = Array.from(target.content);
    const nextCount = Math.max(0, Math.floor(cps.length * 0.5) - 32);
    documents[largestIdx] = {
      ...target,
      editable: false,
      content: cps.slice(0, nextCount).join(""),
    };
  }

  return {
    v: 1,
    seq: opts.seq,
    state: "open",
    title,
    ...(notice ? { notice } : {}),
    documents,
    routines,
    settings: [],
  };
}

export function parseIncomingBotConfigAction(
  payload: unknown,
  snapshot: BotConfigSnapshot,
): BotConfigAction | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (snapshot.state !== "open") return null;
  const raw = payload as Record<string, unknown>;
  if (raw.v !== 1 || raw.seq !== snapshot.seq) return null;
  if (raw.action === "close") return { action: "close", seq: snapshot.seq };
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) return null;

  if (raw.action === "update_document") {
    const doc = snapshot.documents.find((d) => d.id === raw.id);
    if (!doc || !doc.editable) return null;
    const baseRev = sanitizeText(raw.baseRev, { min: 1, max: 32 });
    const content = sanitizeText(raw.content, { min: 0, max: MAX_DOC_CONTENT_CODE_POINTS, multiline: true });
    if (baseRev === null || content === null) return null;
    return { action: "update_document", seq: snapshot.seq, id: raw.id, baseRev, content };
  }
  if (raw.action === "toggle_routine") {
    const r = snapshot.routines.find((item) => item.id === raw.id);
    if (!r || typeof raw.enabled !== "boolean") return null;
    return { action: "toggle_routine", seq: snapshot.seq, id: raw.id, enabled: raw.enabled };
  }
  if (raw.action === "run_routine") {
    const r = snapshot.routines.find((item) => item.id === raw.id);
    if (!r || !r.canRunNow) return null;
    return { action: "run_routine", seq: snapshot.seq, id: raw.id };
  }
  if (raw.action === "set_setting") {
    const s = snapshot.settings.find((item) => item.id === raw.id);
    if (!s) return null;
    if (s.kind === "toggle" && typeof raw.value === "boolean") {
      return { action: "set_setting", seq: snapshot.seq, id: raw.id, value: raw.value };
    }
    if (s.kind === "select" && typeof raw.value === "string" && s.options?.includes(raw.value)) {
      return { action: "set_setting", seq: snapshot.seq, id: raw.id, value: raw.value };
    }
  }
  return null;
}

function updateRoutineEnabledOnDisk(routinesDir: string, routineId: string, enabled: boolean): boolean {
  if (!existsSync(routinesDir)) return false;
  for (const file of readdirSync(routinesDir).filter((f) => f.endsWith(".md")).sort()) {
    const fullPath = join(routinesDir, file);
    const raw = readFileSync(fullPath, "utf8");
    const match = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n[\s\S]*)$/);
    if (!match) continue;
    const fm = match[2]!;
    const id = fm.match(/^id:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() || file.replace(/\.md$/, "");
    if (id !== routineId) continue;

    const updatedFm = /^enabled:[ \t]*[^\r\n]*$/m.test(fm)
      ? fm.replace(/^enabled:[ \t]*[^\r\n]*$/m, `enabled: ${enabled ? "true" : "false"}`)
      : `${fm}\nenabled: ${enabled ? "true" : "false"}`;
    writeFileSync(fullPath, `${match[1]}${updatedFm}${match[3]}`, "utf8");
    return true;
  }
  return false;
}

export async function applyBotConfigAction(
  workspaceDir: string,
  current: BotConfigSnapshot,
  action: BotConfigAction,
  opts?: { onRunRoutine?: (routineId: string) => Promise<void> },
): Promise<BotConfigSnapshot> {
  const nextSeq = current.seq + 1;

  if (action.action === "close") {
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      state: "closed",
    });
  }

  if (action.action === "update_document") {
    const spec = ALLOWED_DOCS.find((d) => d.id === action.id);
    if (!spec) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: "Unknown document.",
      });
    }
    const filePath = join(workspaceDir, spec.file);
    const onDisk = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const currentRev = computeRev(onDisk);
    if (currentRev !== action.baseRev) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: `Conflict: ${spec.name} changed on disk. Reloaded latest version.`,
      });
    }
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(filePath, action.content, "utf8");
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: `Saved ${spec.name}`,
    });
  }

  if (action.action === "toggle_routine") {
    const ok = updateRoutineEnabledOnDisk(join(workspaceDir, "routines"), action.id, action.enabled);
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: ok
        ? `${action.enabled ? "Enabled" : "Paused"} ${label}`
        : `Routine ${label} not found.`,
    });
  }

  if (action.action === "run_routine") {
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    if (opts?.onRunRoutine) {
      await opts.onRunRoutine(action.id);
    }
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: `Started ${label}`,
    });
  }

  return buildWorkspaceConfigSnapshot(workspaceDir, {
    seq: nextSeq,
    title: current.title,
  });
}
