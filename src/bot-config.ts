import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteRoutineFile, formatRoutineSchedule, loadRoutines, setRoutineEnabled } from "./modules/routines.ts";

export const MAX_BOT_CONFIG_UPDATE_BYTES = 8_192;
export const MAX_DOC_CONTENT_CODE_POINTS = 4_000;
export const MAX_BOT_CONFIG_COMMANDS = 20;
export const MAX_BOT_CONFIG_COMMAND_OPTIONS = 16;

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
  readonly canDelete?: boolean;
};

export type BotConfigSetting = {
  readonly id: string;
  readonly label: string;
  readonly kind: "toggle" | "select";
  readonly value: boolean | string;
  readonly options?: string[];
};

export type BotConfigCommand = {
  readonly name: string;
  readonly description?: string;
  readonly args?: string;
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
  readonly commands?: BotConfigCommand[];
};

export type BotConfigAction =
  | { readonly action: "update_document"; readonly seq: number; readonly id: string; readonly baseRev: string; readonly content: string }
  | { readonly action: "toggle_routine"; readonly seq: number; readonly id: string; readonly enabled: boolean }
  | { readonly action: "run_routine"; readonly seq: number; readonly id: string }
  | { readonly action: "delete_routine"; readonly seq: number; readonly id: string }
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

export function formatCommandsForStatus(commands: readonly BotConfigCommand[]): string {
  const lines: string[] = [];
  for (const cmd of commands) {
    if (!ID_RE.test(cmd.name)) continue;
    const desc = cmd.description ? sanitizeText(cmd.description, { min: 0, max: 100 }) : "";
    lines.push(desc ? `/${cmd.name} - ${desc}` : `/${cmd.name}`);
  }
  return lines.join("\n");
}

export function sanitizeBotConfigCommands(rawCommands?: readonly BotConfigCommand[]): BotConfigCommand[] {
  const commands: BotConfigCommand[] = [];
  const seenNames = new Set<string>();
  for (const raw of rawCommands ?? []) {
    if (typeof raw.name !== "string" || !ID_RE.test(raw.name)) continue;
    const lower = raw.name.toLowerCase();
    if (seenNames.has(lower)) continue;
    seenNames.add(lower);

    const description =
      raw.description !== undefined
        ? sanitizeText(raw.description, { min: 0, max: 100 }) ?? undefined
        : undefined;
    const args =
      raw.args !== undefined
        ? sanitizeText(raw.args, { min: 1, max: 60 }) ?? undefined
        : undefined;

    let options: string[] | undefined;
    if (Array.isArray(raw.options)) {
      const seenOpt = new Set<string>();
      const cleaned: string[] = [];
      for (const opt of raw.options) {
        const s = sanitizeText(opt, { min: 1, max: 40 });
        if (!s) continue;
        const optLower = s.toLowerCase();
        if (seenOpt.has(optLower)) continue;
        seenOpt.add(optLower);
        cleaned.push(s);
        if (cleaned.length >= MAX_BOT_CONFIG_COMMAND_OPTIONS) break;
      }
      if (cleaned.length > 0) options = cleaned;
    }

    commands.push({
      name: raw.name,
      ...(description ? { description } : {}),
      ...(args ? { args } : {}),
      ...(options ? { options } : {}),
    });
    if (commands.length >= MAX_BOT_CONFIG_COMMANDS) break;
  }
  return commands;
}

export function buildWorkspaceConfigSnapshot(
  workspaceDir: string,
  opts: {
    seq: number;
    title?: string;
    state?: "open" | "closed";
    notice?: string;
    settings?: readonly BotConfigSetting[];
    commands?: readonly BotConfigCommand[];
  },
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

  const seenSettingIds = new Set<string>();
  const settings: BotConfigSetting[] = [];
  for (const rawSetting of opts.settings ?? []) {
    if (!ID_RE.test(rawSetting.id) || seenSettingIds.has(rawSetting.id)) continue;
    const label = sanitizeText(rawSetting.label, { min: 1, max: 60 });
    if (!label) continue;
    if (rawSetting.kind === "toggle" && typeof rawSetting.value === "boolean") {
      seenSettingIds.add(rawSetting.id);
      settings.push({ id: rawSetting.id, label, kind: "toggle", value: rawSetting.value });
    } else if (rawSetting.kind === "select" && Array.isArray(rawSetting.options)) {
      const options = Array.from(
        new Set(
          rawSetting.options
            .map((o) => sanitizeText(o, { min: 1, max: 40 }))
            .filter((o): o is string => o !== null),
        ),
      ).slice(0, 8);
      if (options.length < 2) continue;
      const value =
        typeof rawSetting.value === "string" && options.includes(rawSetting.value)
          ? rawSetting.value
          : options[0]!;
      seenSettingIds.add(rawSetting.id);
      settings.push({ id: rawSetting.id, label, kind: "select", value, options });
    }
    if (settings.length >= 8) break;
  }

  const seenRoutineIds = new Set<string>();
  const routines: BotConfigRoutine[] = loadRoutines(join(workspaceDir, "routines"))
    .filter((r) => ID_RE.test(r.id) && !seenRoutineIds.has(r.id) && (seenRoutineIds.add(r.id), true))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      label: formatRoutineLabel(r.id),
      schedule: formatRoutineSchedule(r),
      enabled: r.enabled,
      canRunNow: true,
      canDelete: true,
    }));

  const commands = sanitizeBotConfigCommands(opts.commands);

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

  // Ensure serialized envelope stays <= 8,192 UTF-8 bytes by trimming largest docs first, then commands if needed.
  const documents: BotConfigDocument[] = [...rawDocs];
  const fittedCommands: BotConfigCommand[] = commands.map((c) => ({
    ...c,
    ...(c.options ? { options: [...c.options] } : {}),
  }));
  for (let guard = 0; guard < 48; guard += 1) {
    const candidate: BotConfigSnapshot = {
      v: 1,
      seq: opts.seq,
      state: "open",
      title,
      ...(notice ? { notice } : {}),
      documents,
      routines,
      settings,
      ...(fittedCommands.length > 0 ? { commands: fittedCommands } : {}),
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
    if (largestIdx !== -1) {
      const target = documents[largestIdx]!;
      const cps = Array.from(target.content);
      const nextCount = Math.max(0, Math.floor(cps.length * 0.5) - 32);
      documents[largestIdx] = {
        ...target,
        editable: false,
        content: cps.slice(0, nextCount).join(""),
      };
      continue;
    }
    // Documents are already empty; trim commands (options -> description/args -> drop tail) to guarantee <= 8,192 B.
    const withOptionsIdx = fittedCommands.findIndex((c) => c.options && c.options.length > 0);
    if (withOptionsIdx !== -1) {
      const cmd = fittedCommands[withOptionsIdx]!;
      const { options: _dropped, ...rest } = cmd;
      fittedCommands[withOptionsIdx] = rest;
      continue;
    }
    const withMetaIdx = fittedCommands.findIndex((c) => c.description || c.args);
    if (withMetaIdx !== -1) {
      fittedCommands[withMetaIdx] = { name: fittedCommands[withMetaIdx]!.name };
      continue;
    }
    if (fittedCommands.length > 0) {
      fittedCommands.pop();
      continue;
    }
    break;
  }

  return {
    v: 1,
    seq: opts.seq,
    state: "open",
    title,
    ...(notice ? { notice } : {}),
    documents,
    routines,
    settings,
    ...(fittedCommands.length > 0 ? { commands: fittedCommands } : {}),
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
  if (raw.action === "delete_routine") {
    const r = snapshot.routines.find((item) => item.id === raw.id);
    if (!r || !r.canDelete) return null;
    return { action: "delete_routine", seq: snapshot.seq, id: raw.id };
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

export async function applyBotConfigAction(
  workspaceDir: string,
  current: BotConfigSnapshot,
  action: BotConfigAction,
  opts?: {
    onToggleRoutine?: (routineId: string, enabled: boolean) => Promise<void>;
    onRunRoutine?: (routineId: string) => Promise<void>;
    onDeleteRoutine?: (routineId: string) => Promise<void>;
    onSetSetting?: (
      id: string,
      value: boolean | string,
    ) => Promise<{ notice?: string; settings?: readonly BotConfigSetting[] } | void>;
    getSettings?: () => readonly BotConfigSetting[];
    getCommands?: () => readonly BotConfigCommand[];
  },
): Promise<BotConfigSnapshot> {
  const nextSeq = current.seq + 1;
  const currentSettings = () => opts?.getSettings?.() ?? current.settings;
  const currentCommands = () => opts?.getCommands?.() ?? current.commands;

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
        settings: currentSettings(),
        commands: currentCommands(),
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
        settings: currentSettings(),
        commands: currentCommands(),
      });
    }
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(filePath, action.content, "utf8");
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: `Saved ${spec.name}`,
      settings: currentSettings(),
      commands: currentCommands(),
    });
  }

  if (action.action === "toggle_routine") {
    const ok = setRoutineEnabled(join(workspaceDir, "routines"), action.id, action.enabled);
    if (ok && opts?.onToggleRoutine) {
      await opts.onToggleRoutine(action.id, action.enabled);
    }
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: ok
        ? `${action.enabled ? "Enabled" : "Paused"} ${label}`
        : `Routine ${label} not found.`,
      settings: currentSettings(),
      commands: currentCommands(),
    });
  }

  if (action.action === "delete_routine") {
    const ok = deleteRoutineFile(join(workspaceDir, "routines"), action.id);
    if (ok && opts?.onDeleteRoutine) {
      await opts.onDeleteRoutine(action.id);
    }
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: ok ? `Deleted ${label}` : `Routine ${label} not found.`,
      settings: currentSettings(),
      commands: currentCommands(),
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
      settings: currentSettings(),
      commands: currentCommands(),
    });
  }

  if (action.action === "set_setting") {
    const setting = current.settings.find((s) => s.id === action.id);
    const result = opts?.onSetSetting
      ? await opts.onSetSetting(action.id, action.value)
      : undefined;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: result?.notice ?? `Updated ${setting?.label ?? action.id}`,
      settings: result?.settings ?? currentSettings(),
      commands: currentCommands(),
    });
  }

  return buildWorkspaceConfigSnapshot(workspaceDir, {
    seq: nextSeq,
    title: current.title,
    settings: currentSettings(),
    commands: currentCommands(),
  });
}
