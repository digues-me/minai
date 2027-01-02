import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, lit, map, num, obj, opt, str, union, unknown, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatApprovalArgs } from "../ask.ts";
import { getSystemMessages, humanizeIdentifier, parseBotLocale } from "../i18n.ts";
import type { ToolRisk } from "../tools.ts";
import type { BotModule, BotModuleRuntime } from "./types.ts";
import { commitWorkspaceChange } from "./workspace-git.ts";

export const ROUTINE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_ROUTINE_TURNS = 50;
export const WATCH_MIN_SECONDS = 15;
export const WATCH_MAX_SECONDS = 3600;
export const WATCH_DEFAULT_SECONDS = 30;
export const WATCH_DEFAULT_DURATION_SECONDS = 2 * 3600;
export const WATCH_MAX_DURATION_SECONDS = 24 * 3600;
export const MAX_ACTIVE_WATCHES = 5;
export const MAX_ACTIVE_REMINDERS = 20;
export const MAX_WATCH_FAILURES = 5;
export const MAX_ROUTINE_FAILURES = 5;
const MAX_TIMER_SLEEP_MS = 60_000;
const MIN_TIMER_SLEEP_MS = 1_000;
const REMINDER_MIN_DELAY_MS = 15_000;
const REMINDER_MAX_DELAY_MS = 30 * 24 * 3600 * 1000;

export type DailyScheduleTime = {
  hour: number;
  minute: number;
};

export type RoutineSchedule =
  | { readonly kind: "every"; readonly minutes: number }
  | {
      readonly kind: "daily";
      readonly hour: number;
      readonly minute: number;
      readonly times?: DailyScheduleTime[];
      readonly days: "all" | "weekdays";
      readonly tz: string;
    };

export interface RoutineDefinition {
  readonly id: string;
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly schedule: RoutineSchedule;
  readonly maxTurns: number;
  readonly maxRuns?: number;
  readonly expiresAt?: string;
  readonly ownerChatId?: number;
  readonly model?: string;
  readonly prompt: string;
  readonly extraFrontmatter?: readonly string[];
  readonly contentHash: string;
}

export type RoutineRuntimeState = {
  nextAt: number;
  lastAt?: number;
  runs: number;
  lastStatus?: "ok" | "no_reply" | "error" | "skipped_budget";
  lastError?: string;
  failStreak: number;
  contentHash?: string;
  ownerChatId?: number;
};

export type ReminderJob = {
  id: string;
  ownerChatId: number;
  at: number;
  text: string;
  createdAt: number;
  status: "active" | "completed" | "cancelled";
  deliveredAt?: number;
};

export type WatchProbe = {
  tool: string;
  args: Record<string, any>;
  path?: string;
};

export type WatchCondition = {
  op: "eq" | "neq" | "contains" | "not_contains" | "changed";
  value?: string;
};

export type WatchJob = {
  id: string;
  ownerChatId: number;
  everySeconds: number;
  probe: WatchProbe;
  until: WatchCondition;
  notify: string;
  agentPrompt?: string;
  createdAt: number;
  expiresAt: number;
  nextAt: number;
  lastAt?: number;
  lastValue?: string;
  hasBaseline?: boolean;
  polls: number;
  maxPolls?: number;
  failStreak: number;
  lastError?: string;
  status: "active" | "matched" | "expired" | "paused" | "cancelled";
};

export type SchedulesState = {
  routines: Record<string, RoutineRuntimeState>;
  reminders: Record<string, ReminderJob>;
  watches: Record<string, WatchJob>;
};

export function createEmptySchedulesState(): SchedulesState {
  return { routines: {}, reminders: {}, watches: {} };
}

// --- Schedule parsing, formatting & timezone-aware next-run calculation ---

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

function getDailyTimes(
  schedule: Extract<RoutineSchedule, { kind: "daily" }>,
): readonly DailyScheduleTime[] {
  return schedule.times && schedule.times.length > 0
    ? schedule.times
    : [{ hour: schedule.hour, minute: schedule.minute }];
}

function normalizeDailyTimes(times: readonly DailyScheduleTime[]): DailyScheduleTime[] | null {
  if (times.length === 0 || times.length > 24) return null;
  const seen = new Set<number>();
  const out: DailyScheduleTime[] = [];
  for (const t of times) {
    if (
      typeof t.hour !== "number" ||
      !Number.isInteger(t.hour) ||
      t.hour < 0 ||
      t.hour > 23 ||
      typeof t.minute !== "number" ||
      !Number.isInteger(t.minute) ||
      t.minute < 0 ||
      t.minute > 59
    ) {
      return null;
    }
    const key = t.hour * 60 + t.minute;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ hour: t.hour, minute: t.minute });
    }
  }
  out.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  if (out.length > 1) {
    for (let i = 0; i < out.length; i++) {
      const cur = out[i]!;
      const next = out[(i + 1) % out.length]!;
      const curMin = cur.hour * 60 + cur.minute;
      const nextMin = next.hour * 60 + next.minute + (i + 1 === out.length ? 1440 : 0);
      if (nextMin - curMin < MIN_INTERVAL_MINUTES) {
        return null;
      }
    }
  }
  return out;
}

function dailyIntervalMinutes(times: readonly DailyScheduleTime[]): number {
  return Math.max(MIN_INTERVAL_MINUTES, Math.round(1440 / Math.max(1, times.length)));
}

export function parseRoutineSchedule(
  rawSchedule: string | undefined,
  intervalMinutesRaw: number | undefined,
  defaultTz = "UTC",
): { schedule: RoutineSchedule; intervalMinutes: number } {
  const safeDefaultTz = isValidTimeZone(defaultTz) ? defaultTz : "UTC";
  if (rawSchedule) {
    const trimmed = rawSchedule.trim();
    const dailyMatch = trimmed.match(
      /^(daily|weekdays)\s+(\d{1,2}:\d{2}(?:\s*,\s*\d{1,2}:\d{2})*)(?:\s+(\S+))?$/i,
    );
    if (dailyMatch) {
      const days = dailyMatch[1]!.toLowerCase() === "weekdays" ? "weekdays" : "all";
      const rawTimes = dailyMatch[2]!.split(",").map((part) => {
        const [h, m] = part.trim().split(":");
        return { hour: Number(h), minute: Number(m) };
      });
      const normalized = normalizeDailyTimes(rawTimes);
      const tzCandidate = dailyMatch[3]?.trim() || safeDefaultTz;
      if (normalized && normalized.length > 0 && isValidTimeZone(tzCandidate)) {
        const first = normalized[0]!;
        return {
          schedule: {
            kind: "daily",
            hour: first.hour,
            minute: first.minute,
            ...(normalized.length > 1 ? { times: normalized } : {}),
            days,
            tz: tzCandidate,
          },
          intervalMinutes: dailyIntervalMinutes(normalized),
        };
      }
    }
    const everyMatch = trimmed.match(/^every\s+(\d+)\s*([mh])$/i);
    if (everyMatch) {
      const value = Number(everyMatch[1]);
      const unit = everyMatch[2]!.toLowerCase();
      const minutes = Math.min(43_200, Math.max(MIN_INTERVAL_MINUTES, unit === "h" ? value * 60 : value));
      return {
        schedule: { kind: "every", minutes },
        intervalMinutes: minutes,
      };
    }
  }
  const minutes = Math.min(
    43_200,
    Math.max(
      MIN_INTERVAL_MINUTES,
      Math.floor(Number.isFinite(intervalMinutesRaw) ? (intervalMinutesRaw as number) : 60),
    ),
  );
  return {
    schedule: { kind: "every", minutes },
    intervalMinutes: minutes,
  };
}

const MAX_FORMATTED_SCHEDULE_CHARS = 60;

export function formatRoutineSchedule(def: Pick<RoutineDefinition, "schedule" | "intervalMinutes">): string {
  if (def.schedule.kind === "daily") {
    const times = getDailyTimes(def.schedule);
    const formattedList = times.map(
      (t) => `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`,
    );
    const prefix = def.schedule.days === "weekdays" ? "Weekdays" : "Daily";
    const full = `${prefix} ${formattedList.join(", ")} (${def.schedule.tz})`;
    if (Array.from(full).length <= MAX_FORMATTED_SCHEDULE_CHARS) {
      return full;
    }
    const compact = `${prefix} ${formattedList[0]!} +${times.length - 1} (${def.schedule.tz})`;
    const compactChars = Array.from(compact);
    if (compactChars.length <= MAX_FORMATTED_SCHEDULE_CHARS) {
      return compact;
    }
    return `${compactChars.slice(0, MAX_FORMATTED_SCHEDULE_CHARS - 1).join("")}…`;
  }
  const m = def.schedule.minutes;
  if (m >= 60 && m % 60 === 0) return `Every ${m / 60}h`;
  return `Every ${m}m`;
}

function serializeScheduleField(schedule: RoutineSchedule): string {
  if (schedule.kind === "daily") {
    const serializedTimes = getDailyTimes(schedule)
      .map((t) => `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`)
      .join(",");
    const prefix = schedule.days === "weekdays" ? "weekdays" : "daily";
    return `${prefix} ${serializedTimes} ${schedule.tz}`;
  }
  return `every ${schedule.minutes}m`;
}

function getZonedParts(
  epochMs: number,
  tz: string,
): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = dtf.formatToParts(new Date(epochMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const rawHour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get("minute")),
    weekday: wdMap[get("weekday")] ?? 0,
  };
}

/**
 * Computes the next strictly future occurrence (> afterMs) for a routine schedule.
 * DST-safe using Intl.DateTimeFormat without external dependencies.
 */
export function computeNextRoutineAt(schedule: RoutineSchedule, afterMs: number): number {
  if (schedule.kind === "every") {
    const intervalMs = Math.max(MIN_INTERVAL_MINUTES, schedule.minutes) * 60_000;
    return afterMs + intervalMs;
  }

  // Daily / weekdays HH:MM[,HH:MM...] in IANA timezone: search day-by-day up to 8 days ahead.
  const base = getZonedParts(afterMs, schedule.tz);
  const times = getDailyTimes(schedule);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    let earliestForDay: number | undefined;
    for (const slot of times) {
      // Approximate UTC timestamp for target local date/time, then converge to exact local HH:MM.
      const approxUtc = Date.UTC(base.year, base.month - 1, base.day + dayOffset, slot.hour, slot.minute, 0, 0);
      let candidate = approxUtc;
      for (let iter = 0; iter < 3; iter++) {
        const actual = getZonedParts(candidate, schedule.tz);
        const targetUtc = Date.UTC(base.year, base.month - 1, base.day + dayOffset, slot.hour, slot.minute);
        const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute);
        const diffMs = targetUtc - actualUtc;
        if (diffMs === 0) break;
        candidate += diffMs;
      }
      if (candidate <= afterMs) continue;
      const finalParts = getZonedParts(candidate, schedule.tz);
      if (schedule.days === "weekdays" && (finalParts.weekday === 0 || finalParts.weekday === 6)) {
        continue;
      }
      if (earliestForDay === undefined || candidate < earliestForDay) {
        earliestForDay = candidate;
      }
    }
    if (earliestForDay !== undefined) {
      return earliestForDay;
    }
  }
  return afterMs + 24 * 3600_000;
}

function routinePeriodMs(schedule: RoutineSchedule): number {
  if (schedule.kind === "every") return schedule.minutes * 60_000;
  const times = getDailyTimes(schedule);
  if (times.length <= 1) return 24 * 3600_000;
  let minGapMinutes = 1440;
  for (let i = 0; i < times.length; i++) {
    const cur = times[i]!;
    const next = times[(i + 1) % times.length]!;
    const curMin = cur.hour * 60 + cur.minute;
    const nextMin = next.hour * 60 + next.minute + (i + 1 === times.length ? 1440 : 0);
    minGapMinutes = Math.min(minGapMinutes, nextMin - curMin);
  }
  return Math.max(MIN_INTERVAL_MINUTES, minGapMinutes) * 60_000;
}

// --- Shared Markdown frontmatter loader / writer (single source of truth) ---

const KNOWN_FM_KEYS = new Set([
  "id",
  "enabled",
  "intervalMinutes",
  "schedule",
  "maxTurns",
  "maxRuns",
  "expiresAt",
  "ownerChatId",
  "model",
]);

function hashRoutineContent(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

export function loadRoutines(
  routinesDir: string,
  opts?: { defaultTz?: string; maxGlobalTurns?: number },
): RoutineDefinition[] {
  if (!existsSync(routinesDir)) return [];
  const defaultTz = opts?.defaultTz ?? "UTC";
  const maxTurnsCap = Math.min(
    MAX_ROUTINE_TURNS,
    Math.max(1, opts?.maxGlobalTurns ?? MAX_ROUTINE_TURNS),
  );
  const seenIds = new Set<string>();
  const out: RoutineDefinition[] = [];

  for (const file of readdirSync(routinesDir).filter((f) => f.endsWith(".md")).sort()) {
    let raw: string;
    try {
      raw = readFileSync(join(routinesDir, file), "utf8");
    } catch {
      continue;
    }
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match) continue;
    const fm = match[1]!;
    const body = match[2]!.trim();
    if (!body) continue;

    const rawId = fm.match(/^id:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() || file.replace(/\.md$/, "");
    if (!ROUTINE_ID_RE.test(rawId) || seenIds.has(rawId)) continue;
    seenIds.add(rawId);

    const enabled = (fm.match(/^enabled:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() ?? "false") === "true";
    const scheduleStr = fm.match(/^schedule:[ \t]*([^\r\n]+)$/m)?.[1]?.trim();
    const intervalRawStr = fm.match(/^intervalMinutes:[ \t]*(\d+)[ \t]*$/m)?.[1];
    const intervalRaw = intervalRawStr !== undefined ? Number(intervalRawStr) : undefined;
    const { schedule, intervalMinutes } = parseRoutineSchedule(scheduleStr, intervalRaw, defaultTz);

    const maxTurnsRaw = Number(fm.match(/^maxTurns:[ \t]*(\d+)[ \t]*$/m)?.[1] ?? "12");
    const maxTurns = Math.min(maxTurnsCap, Math.max(1, Number.isFinite(maxTurnsRaw) ? maxTurnsRaw : 12));

    const maxRunsStr = fm.match(/^maxRuns:[ \t]*(\d+)[ \t]*$/m)?.[1];
    const maxRuns = maxRunsStr ? Math.max(1, Number(maxRunsStr)) : undefined;

    const expiresAt = fm.match(/^expiresAt:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() || undefined;

    const ownerChatIdStr = fm.match(/^ownerChatId:[ \t]*(\d+)[ \t]*$/m)?.[1];
    const ownerChatId = ownerChatIdStr ? Number(ownerChatIdStr) : undefined;

    const model = fm.match(/^model:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() || undefined;

    const extraFrontmatter = fm
      .split(/\r?\n/)
      .filter((line) => {
        const key = line.match(/^([A-Za-z0-9_-]+):/)?.[1];
        return key && !KNOWN_FM_KEYS.has(key);
      });

    out.push({
      id: rawId,
      enabled,
      intervalMinutes,
      schedule,
      maxTurns,
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(ownerChatId !== undefined ? { ownerChatId } : {}),
      ...(model ? { model } : {}),
      prompt: body,
      ...(extraFrontmatter.length > 0 ? { extraFrontmatter } : {}),
      contentHash: hashRoutineContent(raw),
    });
  }
  return out;
}

function atomicWriteFile(destPath: string, content: string): void {
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, destPath);
}

const PROBE_BLOCKED_TOOLS = new Set([
  "upsert_routine",
  "toggle_routine",
  "delete_routine",
  "run_routine",
  "watch_create",
  "t3_wait_run",
  "remind",
  "cancel_schedule",
  "open_bot_config",
  "update_workspace_doc",
  "update_style",
  "memory_log",
  "memory_propose_update",
  "ask_user",
  "set_model",
  "set_bot_avatar_pack",
  "set_bot_name",
  "topic_create",
  "topic_update",
  "topic_archive",
]);

function assertSingleLine(field: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Frontmatter field "${field}" must not contain newlines`);
  }
  return value.trim();
}

function findRoutineFilePath(routinesDir: string, routineId: string): string | null {
  if (!ROUTINE_ID_RE.test(routineId) || !existsSync(routinesDir)) return null;
  for (const file of readdirSync(routinesDir).filter((f) => f.endsWith(".md")).sort()) {
    const filePath = join(routinesDir, file);
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match || !match[2]!.trim()) continue;
    const rawId = match[1]!.match(/^id:[ \t]*([^\r\n]+)$/m)?.[1]?.trim() || file.replace(/\.md$/, "");
    if (rawId === routineId) return filePath;
  }
  return null;
}

export function writeRoutineFile(
  routinesDir: string,
  def: Omit<RoutineDefinition, "contentHash">,
  targetFilePath?: string,
): void {
  if (!ROUTINE_ID_RE.test(def.id)) {
    throw new Error(`Invalid routine id "${def.id}"`);
  }
  mkdirSync(routinesDir, { recursive: true });
  const lines = [
    "---",
    `id: ${def.id}`,
    `enabled: ${def.enabled ? "true" : "false"}`,
    `intervalMinutes: ${def.intervalMinutes}`,
  ];
  if (def.schedule.kind === "daily") {
    lines.push(`schedule: ${assertSingleLine("schedule", serializeScheduleField(def.schedule))}`);
  }
  lines.push(`maxTurns: ${def.maxTurns}`);
  if (def.maxRuns !== undefined) lines.push(`maxRuns: ${def.maxRuns}`);
  if (def.expiresAt) {
    const parsedExp = Date.parse(assertSingleLine("expiresAt", def.expiresAt));
    if (!Number.isFinite(parsedExp)) {
      throw new Error(`Invalid expiresAt timestamp "${def.expiresAt}"`);
    }
    lines.push(`expiresAt: ${new Date(parsedExp).toISOString()}`);
  }
  if (def.ownerChatId !== undefined) lines.push(`ownerChatId: ${def.ownerChatId}`);
  if (def.model) lines.push(`model: ${assertSingleLine("model", def.model)}`);
  if (def.extraFrontmatter) {
    for (const extra of def.extraFrontmatter) lines.push(assertSingleLine("extra", extra));
  }
  lines.push("---", def.prompt.trim(), "");
  atomicWriteFile(targetFilePath ?? join(routinesDir, `${def.id}.md`), lines.join("\n"));
}

export function getSystemDefaultTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {}
  return "UTC";
}

export function setRoutineEnabled(
  routinesDir: string,
  routineId: string,
  enabled: boolean,
  defaultTz = getSystemDefaultTimeZone(),
): boolean {
  if (!ROUTINE_ID_RE.test(routineId)) return false;
  const existing = loadRoutines(routinesDir, { defaultTz }).find((r) => r.id === routineId);
  if (!existing) return false;
  const targetFilePath = findRoutineFilePath(routinesDir, routineId) ?? join(routinesDir, `${routineId}.md`);
  writeRoutineFile(routinesDir, { ...existing, enabled }, targetFilePath);
  return true;
}

export function computeRoutineRev(contentHash: string): string {
  return `r-${contentHash.slice(0, 8)}`;
}

export function validateRoutineScheduleSpec(spec: unknown): RoutineSchedule | null {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  const raw = spec as Record<string, unknown>;
  if (raw.kind === "every") {
    const minutes = raw.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes)) return null;
    if (minutes < MIN_INTERVAL_MINUTES || minutes > 43_200) return null;
    return { kind: "every", minutes };
  }
  if (raw.kind === "daily") {
    const days = raw.days;
    const tz = raw.tz;
    if (days !== "all" && days !== "weekdays") return null;
    if (typeof tz !== "string" || !tz.trim() || tz.length > 64 || !isValidTimeZone(tz.trim())) return null;
    if (raw.times !== undefined) {
      if (!Array.isArray(raw.times)) return null;
      const normalized = normalizeDailyTimes(
        raw.times.map((item) => {
          const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
          return { hour: rec.hour as number, minute: rec.minute as number };
        }),
      );
      if (!normalized || normalized.length === 0) return null;
      const first = normalized[0]!;
      return {
        kind: "daily",
        days,
        hour: first.hour,
        minute: first.minute,
        ...(normalized.length > 1 ? { times: normalized } : {}),
        tz: tz.trim(),
      };
    }
    const hour = raw.hour;
    const minute = raw.minute;
    if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
    if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    return { kind: "daily", days, hour, minute, tz: tz.trim() };
  }
  return null;
}

export function updateRoutineFile(
  routinesDir: string,
  routineId: string,
  patch: { readonly prompt?: string; readonly schedule?: RoutineSchedule },
  expectedRev?: string,
  defaultTz = getSystemDefaultTimeZone(),
): { ok: true; def: RoutineDefinition } | { ok: false; reason: "not_found" | "conflict" | "invalid"; message: string } {
  if (!ROUTINE_ID_RE.test(routineId)) {
    return { ok: false, reason: "invalid", message: "Invalid routine id." };
  }
  const existing = loadRoutines(routinesDir, { defaultTz }).find((r) => r.id === routineId);
  if (!existing) {
    return { ok: false, reason: "not_found", message: `Routine ${routineId} not found.` };
  }
  if (expectedRev && computeRoutineRev(existing.contentHash) !== expectedRev) {
    return { ok: false, reason: "conflict", message: "Routine changed on disk. Reloaded latest version." };
  }
  let nextPrompt = existing.prompt;
  if (patch.prompt !== undefined) {
    const trimmed = patch.prompt.trim();
    const len = Array.from(trimmed).length;
    if (len < 1 || len > 2_000) {
      return { ok: false, reason: "invalid", message: "Prompt must be between 1 and 2,000 characters." };
    }
    nextPrompt = trimmed;
  }
  let nextSchedule = existing.schedule;
  let nextIntervalMinutes = existing.intervalMinutes;
  if (patch.schedule !== undefined) {
    const valid = validateRoutineScheduleSpec(patch.schedule);
    if (!valid) {
      return { ok: false, reason: "invalid", message: "Invalid schedule (minimum interval is 15 minutes)." };
    }
    nextSchedule = valid;
    nextIntervalMinutes =
      valid.kind === "every" ? valid.minutes : dailyIntervalMinutes(getDailyTimes(valid));
  }
  const targetFilePath = findRoutineFilePath(routinesDir, routineId) ?? join(routinesDir, `${routineId}.md`);
  writeRoutineFile(
    routinesDir,
    {
      ...existing,
      prompt: nextPrompt,
      schedule: nextSchedule,
      intervalMinutes: nextIntervalMinutes,
    },
    targetFilePath,
  );
  const reloaded = loadRoutines(routinesDir, { defaultTz }).find((r) => r.id === routineId);
  if (!reloaded) {
    return { ok: false, reason: "not_found", message: `Routine ${routineId} not found after save.` };
  }
  return { ok: true, def: reloaded };
}

export function deleteRoutineFile(routinesDir: string, routineId: string): boolean {
  const target = findRoutineFilePath(routinesDir, routineId);
  if (!target || !existsSync(target)) return false;
  unlinkSync(target);
  return true;
}

// --- Watch probe extraction & condition evaluation (0 LLM tokens) ---

export function extractProbeValue(rawText: string, path?: string): string {
  const trimmed = rawText.trim();
  if (!path) return trimmed;
  try {
    let cur: unknown = JSON.parse(trimmed);
    for (const seg of path.split(".").filter(Boolean)) {
      if (cur === null || cur === undefined) return "";
      if (Array.isArray(cur)) {
        const idx = Number(seg);
        cur = Number.isInteger(idx) ? cur[idx] : undefined;
      } else if (typeof cur === "object") {
        cur = (cur as Record<string, unknown>)[seg];
      } else {
        return "";
      }
    }
    if (cur === null || cur === undefined) return "";
    return typeof cur === "string" ? cur : JSON.stringify(cur);
  } catch {
    return trimmed;
  }
}

export function evaluateWatchCondition(
  cond: WatchCondition,
  currentValue: string,
  lastValue: string | undefined,
  hasBaseline: boolean,
): boolean {
  switch (cond.op) {
    case "eq":
      return currentValue === (cond.value ?? "");
    case "neq":
      return currentValue !== (cond.value ?? "");
    case "contains":
      return currentValue.includes(cond.value ?? "");
    case "not_contains":
      return !currentValue.includes(cond.value ?? "");
    case "changed":
      return hasBaseline && currentValue !== lastValue;
    default:
      return false;
  }
}

function makeReplaySafeId(prefix: string, taskId: number, nowMs: number): string {
  if (Number.isFinite(taskId) && taskId > 0) {
    return `${prefix}_${taskId}`.slice(0, 32);
  }
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${prefix}_${nowMs.toString(36)}_${suffix}`.slice(0, 32);
}

// --- Tool schemas ---

const UpsertRoutineParams = obj({
  id: str({ description: "Routine slug ID (1-32 chars: letters, digits, - or _)" }),
  prompt: str({ description: "Instructions executed when the routine runs (1-2000 chars)" }),
  intervalMinutes: opt(num({ description: "Run interval in minutes (minimum 15, default 60)" })),
  schedule: opt(
    str({
      description:
        "Optional schedule expression: 'daily HH:MM[,HH:MM...] [IANA_TZ]', 'weekdays HH:MM[,HH:MM...] [IANA_TZ]', or 'every <N>m|h'",
    }),
  ),
  maxTurns: opt(num({ description: "Maximum tool turns per run (1-50, default 4; capped by global MAX_TURNS)" })),
  maxRuns: opt(num({ description: "Optional maximum number of runs before auto-disabling" })),
  expiresAt: opt(str({ description: "Optional ISO 8601 expiry timestamp" })),
  enabled: opt(bool({ description: "Whether the routine is active (default true for new, preserved on update)" })),
  topic: opt(str({ description: "Optional topic channel slug or name to deliver this routine to (defaults to current chat)" })),
});

const ToggleRoutineParams = obj({
  id: str({ description: "Existing routine ID to enable or pause" }),
  enabled: bool({ description: "true to enable, false to pause" }),
});

const DeleteRoutineParams = obj({
  id: str({ description: "Existing routine ID to permanently delete" }),
});

const RunRoutineParams = obj({
  id: str({ description: "Existing routine ID to run immediately" }),
});

const RemindParams = obj({
  text: str({ description: "Plain reminder message to send directly (1-500 chars, no LLM)" }),
  inSeconds: opt(num({ description: "Delay in seconds (15 to 2592000)" })),
  inMinutes: opt(num({ description: "Delay in minutes (0.25 to 43200)" })),
  at: opt(str({ description: "ISO 8601 timestamp when the reminder should fire" })),
  topic: opt(str({ description: "Optional topic channel slug or name to deliver this reminder to (defaults to current chat)" })),
});

const WatchCreateParams = obj({
  id: opt(str({ description: "Optional watch slug ID (1-32 chars [A-Za-z0-9_-])" })),
  tool: str({ description: "Read-only tool name to probe (e.g. 'mcp_call', 'read_note')" }),
  args: opt(map(unknown(), { description: "Frozen JSON arguments passed to the probe tool" })),
  path: opt(str({ description: "Optional dot-path into JSON tool output (e.g. 'status' or 'workState')" })),
  op: union([lit("eq"), lit("neq"), lit("contains"), lit("not_contains"), lit("changed")], {
    description: "Condition operator evaluated against extracted value",
  }),
  value: opt(str({ description: "Target value for eq/neq/contains/not_contains (omit for changed)" })),
  everySeconds: opt(num({ description: "Poll interval in seconds (15-3600, default 30)" })),
  maxDurationSeconds: opt(num({ description: "Watch expiry in seconds (60-86400, default 7200 = 2h)" })),
  notify: str({ description: "Message sent when condition matches; {value} is replaced with extracted value" }),
  agentPrompt: opt(
    str({
      description:
        "Optional one-shot LLM prompt to run after match (opens an approval card at creation)",
    }),
  ),
  topic: opt(str({ description: "Optional topic channel slug or name to deliver this watch notification to (defaults to current chat)" })),
});

const CancelScheduleParams = obj({
  id: str({ description: "ID of the reminder, watch, or routine to cancel/pause" }),
});

/**
 * Unified persistent scheduler module for:
 * - Markdown recurring routines (`workspace/routines/*.md`)
 * - One-shot reminders (SQLite, 0 LLM tokens)
 * - Short-cadence read-only watches (SQLite, 15s-3600s, 0 LLM tokens per poll)
 */
export function createRoutinesModule(
  workspaceDir: string,
  opts?: { tickMs?: number; now?: () => number; timeZone?: string },
): BotModule {
  const routinesDir = join(workspaceDir, "routines");
  const nowFn = opts?.now ?? (() => Date.now());
  const inFlight = new Set<string>();
  let runtimeRef: BotModuleRuntime | null = null;
  let memoryFallbackState: SchedulesState = createEmptySchedulesState();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let ticking = false;

  const logError = (label: string, err: unknown): void => {
    console.error(`[routines] ${label}:`, err);
  };

  const safeArmTimer = (): void => {
    void armTimer().catch((err) => logError("armTimer failed", err));
  };

  const getDefaultTz = (): string =>
    opts?.timeZone ?? runtimeRef?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

  const readState = async (): Promise<SchedulesState> => {
    if (runtimeRef?.getSchedulesState) {
      const s = await runtimeRef.getSchedulesState<SchedulesState>();
      if (s) return s;
    }
    return memoryFallbackState;
  };

  const mutateState = async (mutator: (draft: SchedulesState) => void): Promise<void> => {
    if (runtimeRef?.updateSchedulesState) {
      await runtimeRef.updateSchedulesState<SchedulesState>((draft) => {
        if (!draft.routines) draft.routines = {};
        if (!draft.reminders) draft.reminders = {};
        if (!draft.watches) draft.watches = {};
        mutator(draft);
      });
      return;
    }
    mutator(memoryFallbackState);
  };

  const resolveWatchRisk = (args: Record<string, unknown>): ToolRisk => {
    const toolName = typeof args.tool === "string" ? args.tool.trim() : "";
    if (!toolName || PROBE_BLOCKED_TOOLS.has(toolName) || !runtimeRef?.resolveToolRisk) return "confirm";
    const toolArgs =
      args.args && typeof args.args === "object" && !Array.isArray(args.args)
        ? (args.args as Record<string, unknown>)
        : {};
    if (runtimeRef.resolveToolRisk(toolName, toolArgs) !== "read") return "confirm";
    const agentPrompt = typeof args.agentPrompt === "string" ? args.agentPrompt.trim() : "";
    return agentPrompt.length > 0 ? "owner" : "read";
  };

  const armTimer = async (): Promise<void> => {
    if (stopped || !runtimeRef) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const now = nowFn();
    const state = await readState();
    let earliest = now + (opts?.tickMs ?? MAX_TIMER_SLEEP_MS);

    for (const r of loadRoutines(routinesDir, { defaultTz: getDefaultTz(), maxGlobalTurns: runtimeRef.maxTurns })) {
      if (!r.enabled) continue;
      const rt = state.routines[r.id];
      if (rt && rt.nextAt < earliest) earliest = rt.nextAt;
    }
    for (const rem of Object.values(state.reminders)) {
      if (rem.status === "active" && rem.at < earliest) earliest = rem.at;
    }
    for (const w of Object.values(state.watches)) {
      if (w.status === "active" && w.nextAt < earliest) earliest = w.nextAt;
    }

    const delayMs = Math.max(
      MIN_TIMER_SLEEP_MS,
      Math.min(earliest - now, opts?.tickMs ?? MAX_TIMER_SLEEP_MS),
    );
    timer = setTimeout(() => {
      void tick()
        .catch((err) => logError("tick failed", err))
        .finally(() => {
          safeArmTimer();
        });
    }, delayMs);
    timer.unref();
  };

  const executeWatchPoll = async (watchId: string): Promise<void> => {
    if (!runtimeRef || inFlight.has(`watch:${watchId}`)) return;
    inFlight.add(`watch:${watchId}`);
    try {
      const latestState = await readState();
      const watch = latestState.watches[watchId];
      if (!watch || watch.status !== "active") return;

      const now = nowFn();
      if (now >= watch.expiresAt || (watch.maxPolls !== undefined && watch.polls >= watch.maxPolls)) {
        await mutateState((draft) => {
          const cur = draft.watches[watch.id];
          if (cur && cur.status === "active") cur.status = "expired";
        });
        return;
      }

      // Re-verify probe risk before every poll (if risk flipped to confirm, pause and notify once).
      const probeRisk = PROBE_BLOCKED_TOOLS.has(watch.probe.tool)
        ? "confirm"
        : (runtimeRef.resolveToolRisk?.(watch.probe.tool, watch.probe.args) ?? "confirm");
      if (probeRisk !== "read") {
        let didPause = false;
        await mutateState((draft) => {
          const cur = draft.watches[watch.id];
          if (cur && cur.status === "active") {
            cur.status = "paused";
            cur.lastError = `Probe tool "${watch.probe.tool}" now requires confirmation`;
            didPause = true;
          }
        });
        if (didPause) {
          await runtimeRef.sendDirectMessage
            ?.(
              watch.ownerChatId,
              `[Watch ${watch.id}] Paused: tool "${watch.probe.tool}" no longer has read-only risk.`,
              `watch:${watch.id}`,
            )
            .catch((err) => logError(`watch ${watch.id} pause notice failed`, err));
        }
        return;
      }

      const res = runtimeRef.invokeReadTool
        ? await runtimeRef.invokeReadTool(watch.probe.tool, watch.probe.args, 5_000)
        : { ok: false, text: "Read tool probe runtime unavailable", isError: true };

      if (!res.ok || res.isError) {
        const nextStreak = watch.failStreak + 1;
        const shouldPause = nextStreak >= MAX_WATCH_FAILURES;
        const backoffSec = Math.max(
          watch.everySeconds,
          Math.min(3600, watch.everySeconds * Math.pow(2, nextStreak)),
        );
        let didPause = false;
        await mutateState((draft) => {
          const cur = draft.watches[watch.id];
          if (!cur || cur.status !== "active") return;
          cur.lastAt = now;
          cur.polls += 1;
          cur.failStreak = nextStreak;
          cur.lastError = res.text.slice(0, 200);
          if (shouldPause) {
            cur.status = "paused";
            didPause = true;
          } else {
            cur.nextAt = now + backoffSec * 1000;
          }
        });
        if (didPause) {
          console.warn(
            `[watch-paused] id=${watch.id} failures=${MAX_WATCH_FAILURES}: ${res.text.slice(0, 160)}`,
          );
          const msgs = getSystemMessages(parseBotLocale(process.env.BOT_LANG) ?? "en");
          const label = humanizeIdentifier(watch.probe.tool);
          await runtimeRef.sendDirectMessage
            ?.(
              watch.ownerChatId,
              msgs.watchPausedNotice(label),
              `watch:${watch.id}`,
            )
            .catch((err) => logError(`watch ${watch.id} failure notice failed`, err));
        }
        return;
      }

      const extracted = extractProbeValue(res.text, watch.probe.path).slice(0, 500);
      const matched = evaluateWatchCondition(
        watch.until,
        extracted,
        watch.lastValue,
        Boolean(watch.hasBaseline),
      );

      let didMatch = false;
      await mutateState((draft) => {
        const cur = draft.watches[watch.id];
        if (!cur || cur.status !== "active") return;
        cur.lastAt = now;
        cur.polls += 1;
        cur.failStreak = 0;
        cur.lastError = undefined;
        cur.lastValue = extracted;
        cur.hasBaseline = true;
        if (matched) {
          cur.status = "matched";
          didMatch = true;
        } else {
          cur.nextAt = now + cur.everySeconds * 1000;
        }
      });

      if (didMatch) {
        const rendered = watch.notify.replaceAll("{value}", extracted);
        if (watch.agentPrompt) {
          try {
            const res = await runtimeRef.runRoutine({
              routineId: `watch-${watch.id}`,
              slotKey: `watch:${watch.id}:match:${now}`,
              prompt: `${watch.agentPrompt}\n\nMatched value: ${extracted}`,
              maxTurns: 16,
              chatId: watch.ownerChatId,
              tainted: true,
            });
            if (!res.delivered) {
              const reason = res.error ?? res.skippedReason;
              if (reason) logError(`watch ${watch.id} agentPrompt did not deliver`, reason);
              await runtimeRef.sendDirectMessage
                ?.(watch.ownerChatId, rendered, `watch:${watch.id}`)
                .catch((err) => logError(`watch ${watch.id} fallback notify failed`, err));
            }
          } catch (err) {
            logError(`watch ${watch.id} agentPrompt failed`, err);
            await runtimeRef.sendDirectMessage
              ?.(watch.ownerChatId, rendered, `watch:${watch.id}`)
              .catch((sendErr) => logError(`watch ${watch.id} notify failed`, sendErr));
          }
        } else {
          await runtimeRef.sendDirectMessage
            ?.(watch.ownerChatId, rendered, `watch:${watch.id}`)
            .catch((err) => logError(`watch ${watch.id} notify failed`, err));
        }
      }
    } catch (err) {
      logError(`watch ${watchId} poll error`, err);
    } finally {
      inFlight.delete(`watch:${watchId}`);
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped || !runtimeRef || ticking) return;
    ticking = true;
    try {
      const now = nowFn();
      const defaultTz = getDefaultTz();
      const routines = loadRoutines(routinesDir, {
        defaultTz,
        maxGlobalTurns: runtimeRef.maxTurns,
      });
      const state = await readState();

      // 1. Reconcile & evaluate Markdown routines (restart-safe: no immediate fire on fresh boot).
      for (const r of routines) {
        if (!r.enabled) continue;
        if (r.expiresAt) {
          const expMs = Date.parse(r.expiresAt);
          if (Number.isFinite(expMs) && now >= expMs) {
            setRoutineEnabled(routinesDir, r.id, false);
            continue;
          }
        }

        const rt = state.routines[r.id];
        if (!rt || rt.contentHash !== r.contentHash) {
          // First time seeing this routine or user edited the file: schedule next future run without firing now.
          const nextAt = computeNextRoutineAt(r.schedule, now);
          await mutateState((draft) => {
            const prev = draft.routines[r.id];
            const ownerChatId = r.ownerChatId ?? prev?.ownerChatId;
            draft.routines[r.id] = {
              nextAt,
              ...(prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
              runs: prev?.runs ?? 0,
              ...(prev?.lastStatus !== undefined ? { lastStatus: prev.lastStatus } : {}),
              ...(prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
              failStreak: prev?.failStreak ?? 0,
              contentHash: r.contentHash,
              ...(ownerChatId !== undefined ? { ownerChatId } : {}),
            };
          });
          continue;
        }

        if (r.maxRuns !== undefined && rt.runs >= r.maxRuns) {
          setRoutineEnabled(routinesDir, r.id, false);
          continue;
        }

        if (now < rt.nextAt || inFlight.has(`routine:${r.id}`)) continue;

        const graceMs = Math.min(Math.floor(routinePeriodMs(r.schedule) * 0.1), 3600_000);
        const overdueMs = now - rt.nextAt;
        const nextAt = computeNextRoutineAt(r.schedule, now);
        const scheduledSlot = rt.nextAt;

        // Always advance nextAt first so a restart during execution never double-fires.
        await mutateState((draft) => {
          const cur = draft.routines[r.id];
          if (cur) cur.nextAt = nextAt;
        });

        if (overdueMs > graceMs) {
          // Missed while offline beyond grace window: skip without burst-firing.
          continue;
        }

        inFlight.add(`routine:${r.id}`);
        const activeRuntime = runtimeRef;
        const modelRef = r.model?.includes("/")
          ? { provider: r.model.slice(0, r.model.indexOf("/")), modelId: r.model.slice(r.model.indexOf("/") + 1) }
          : undefined;
        const recordFailure = async (errorMsg: string): Promise<void> => {
          let shouldAutoDisable = false;
          await mutateState((draft) => {
            const cur = draft.routines[r.id];
            if (!cur || cur.contentHash !== r.contentHash) return;
            cur.lastAt = now;
            cur.lastStatus = "error";
            cur.failStreak += 1;
            cur.lastError = errorMsg;
            if (cur.failStreak >= MAX_ROUTINE_FAILURES) {
              shouldAutoDisable = true;
              cur.failStreak = 0;
            }
          }).catch(() => {});

          if (!shouldAutoDisable) return;
          const currentOnDisk = loadRoutines(routinesDir, {
            defaultTz,
            maxGlobalTurns: activeRuntime.maxTurns,
          }).find((item) => item.id === r.id);
          if (!currentOnDisk || !currentOnDisk.enabled || currentOnDisk.contentHash !== r.contentHash) {
            return;
          }
          if (!setRoutineEnabled(routinesDir, r.id, false)) return;
          await activeRuntime.refreshOpenConfigCards?.(`Paused ${r.id} after ${MAX_ROUTINE_FAILURES} failures`).catch(() => {});
          const targetChatId =
            r.ownerChatId ?? rt.ownerChatId ?? (await activeRuntime.getDefaultChatId?.().catch(() => undefined));
          if (targetChatId !== undefined) {
            console.warn(
              `[routine-paused] id=${r.id} failures=${MAX_ROUTINE_FAILURES}: ${errorMsg.slice(0, 160)}`,
            );
            const msgs = getSystemMessages(parseBotLocale(process.env.BOT_LANG) ?? "en");
            const label = humanizeIdentifier(r.id);
            try {
              await activeRuntime.sendDirectMessage?.(
                targetChatId,
                msgs.routinePausedNotice(label),
                `routine:${r.id}`,
              );
            } catch {
              // Isolate notification failures from scheduler state.
            }
          }
        };

        void runtimeRef
          .runRoutine({
            routineId: r.id,
            slotKey: `routine:${r.id}:${scheduledSlot}`,
            prompt: r.prompt,
            maxTurns: r.maxTurns,
            chatId: r.ownerChatId ?? rt.ownerChatId,
            model: modelRef,
          })
          .then(async (res) => {
            if (res.failed) {
              await recordFailure(res.error || "routine_failed");
              return;
            }
            await mutateState((draft) => {
              const cur = draft.routines[r.id];
              if (!cur || cur.contentHash !== r.contentHash) return;
              cur.lastAt = now;
              if (res.skippedReason) {
                cur.lastStatus = res.skippedReason === "budget" ? "skipped_budget" : cur.lastStatus;
              } else {
                cur.runs += 1;
                cur.lastStatus = res.delivered ? "ok" : "no_reply";
                cur.failStreak = 0;
                delete cur.lastError;
              }
            });
          })
          .catch(async (err) => {
            logError(`routine ${r.id} failed`, err);
            await recordFailure(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            inFlight.delete(`routine:${r.id}`);
          });
      }

      // 2. Fire due one-shot reminders (0 LLM tokens).
      for (const rem of Object.values(state.reminders)) {
        if (rem.status !== "active" || now < rem.at || inFlight.has(`reminder:${rem.id}`)) continue;
        inFlight.add(`reminder:${rem.id}`);
        try {
          const lateNote = now - rem.at > 5 * 60_000 ? " (delayed)" : "";
          await runtimeRef.sendDirectMessage?.(
            rem.ownerChatId,
            `⏰ ${rem.text}${lateNote}`,
            `reminder:${rem.id}`,
          );
          await mutateState((draft) => {
            const cur = draft.reminders[rem.id];
            if (cur) {
              cur.status = "completed";
              cur.deliveredAt = now;
            }
          });
        } catch (err) {
          logError(`reminder ${rem.id} delivery failed`, err);
        } finally {
          inFlight.delete(`reminder:${rem.id}`);
        }
      }

      // 3. Poll due watches (0 LLM tokens per poll).
      for (const w of Object.values(state.watches)) {
        if (w.status !== "active") continue;
        if (now >= w.expiresAt || now >= w.nextAt) {
          void executeWatchPoll(w.id).catch((err) => logError(`watch ${w.id} dispatch failed`, err));
        }
      }
    } finally {
      ticking = false;
    }
  };

  // --- Tools ---

  const listSchedulesTool = defineTool({
    name: "list_schedules",
    description:
      "List all scheduled items: recurring routines, active one-shot reminders, and active watches, including next run time, status, and expiry.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const state = await readState();
      const routines = loadRoutines(routinesDir, {
        defaultTz: getDefaultTz(),
        maxGlobalTurns: runtimeRef?.maxTurns,
      }).map((r) => {
        const rt = state.routines[r.id];
        return {
          id: r.id,
          enabled: r.enabled,
          schedule: formatRoutineSchedule(r),
          intervalMinutes: r.intervalMinutes,
          maxTurns: r.maxTurns,
          ...(r.maxRuns !== undefined ? { maxRuns: r.maxRuns } : {}),
          ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
          nextAt: rt?.nextAt ? new Date(rt.nextAt).toISOString() : undefined,
          lastAt: rt?.lastAt ? new Date(rt.lastAt).toISOString() : undefined,
          runs: rt?.runs ?? 0,
          lastStatus: rt?.lastStatus,
          prompt: r.prompt,
        };
      });
      const reminders = Object.values(state.reminders)
        .filter((r) => r.status === "active")
        .map((r) => ({
          id: r.id,
          at: new Date(r.at).toISOString(),
          text: r.text,
          status: r.status,
        }));
      const watches = Object.values(state.watches)
        .filter((w) => w.status === "active" || w.status === "paused")
        .map((w) => ({
          id: w.id,
          status: w.status,
          everySeconds: w.everySeconds,
          tool: w.probe.tool,
          until: w.until,
          polls: w.polls,
          lastValue: w.lastValue,
          nextAt: new Date(w.nextAt).toISOString(),
          expiresAt: new Date(w.expiresAt).toISOString(),
          lastError: w.lastError,
        }));
      return {
        output: [{ type: "text", text: JSON.stringify({ routines, reminders, watches }) }],
      };
    },
  });

  const listRoutinesTool = defineTool({
    name: "list_routines",
    description: "List all recurring Markdown routines (id, enabled, schedule, intervalMinutes, maxTurns, prompt, nextAt).",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const state = await readState();
      const routines = loadRoutines(routinesDir, {
        defaultTz: getDefaultTz(),
        maxGlobalTurns: runtimeRef?.maxTurns,
      }).map((r) => ({
        id: r.id,
        enabled: r.enabled,
        intervalMinutes: r.intervalMinutes,
        schedule: formatRoutineSchedule(r),
        maxTurns: r.maxTurns,
        nextAt: state.routines[r.id]?.nextAt
          ? new Date(state.routines[r.id]!.nextAt).toISOString()
          : undefined,
        runs: state.routines[r.id]?.runs ?? 0,
        prompt: r.prompt,
      }));
      return {
        output: [{ type: "text", text: JSON.stringify({ routines }) }],
      };
    },
  });

  const upsertRoutineTool = defineTool({
    name: "upsert_routine",
    description:
      "Create or update a recurring routine in workspace/routines/<id>.md. Enforces minimum 15m interval and max 50 turns (capped by global MAX_TURNS). Supports 'daily HH:MM[,HH:MM...] [TZ]', 'weekdays HH:MM[,HH:MM...] [TZ]', or intervalMinutes.",
    parameters: UpsertRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof UpsertRoutineParams>, api) => {
      const id = args.id.trim();
      if (!ROUTINE_ID_RE.test(id)) {
        return {
          output: [{ type: "text", text: `Invalid routine id "${args.id}". Use 1-32 chars [A-Za-z0-9_-].` }],
          isError: true,
        };
      }
      const prompt = args.prompt.trim();
      if (!prompt || prompt.length > 2000) {
        return {
          output: [{ type: "text", text: "Routine prompt must be between 1 and 2000 characters." }],
          isError: true,
        };
      }
      const existing = loadRoutines(routinesDir, {
        defaultTz: getDefaultTz(),
        maxGlobalTurns: runtimeRef?.maxTurns,
      }).find((r) => r.id === id);

      const { schedule, intervalMinutes } =
        args.schedule !== undefined || args.intervalMinutes !== undefined
          ? parseRoutineSchedule(args.schedule, args.intervalMinutes, getDefaultTz())
          : existing
            ? { schedule: existing.schedule, intervalMinutes: existing.intervalMinutes }
            : parseRoutineSchedule(undefined, 60, getDefaultTz());

      const maxTurnsCap = Math.min(
        MAX_ROUTINE_TURNS,
        Math.max(1, runtimeRef?.maxTurns ?? MAX_ROUTINE_TURNS),
      );
      const maxTurns = Math.min(
        maxTurnsCap,
        Math.max(1, Math.floor(args.maxTurns ?? existing?.maxTurns ?? 12)),
      );
      let explicitTopicChatId: number | undefined;
      if (args.topic?.trim()) {
        explicitTopicChatId = runtimeRef?.resolveTopicChatId?.(args.topic.trim());
        if (explicitTopicChatId === undefined) {
          return {
            output: [{ type: "text", text: `Unknown topic channel "${args.topic}".` }],
            isError: true,
          };
        }
      }
      const ownerChatId =
        explicitTopicChatId ??
        existing?.ownerChatId ??
        (await runtimeRef?.resolveChatIdForConversation?.(api.conversationId)) ??
        (await runtimeRef?.getDefaultChatId?.());

      let normalizedExpiresAt: string | undefined = existing?.expiresAt;
      if (args.expiresAt !== undefined) {
        const trimmedExp = args.expiresAt.trim();
        if (!trimmedExp) {
          normalizedExpiresAt = undefined;
        } else {
          if (/[\r\n]/.test(trimmedExp)) {
            return { output: [{ type: "text", text: "expiresAt must be a single-line ISO 8601 timestamp." }], isError: true };
          }
          const parsedExp = Date.parse(trimmedExp);
          if (!Number.isFinite(parsedExp)) {
            return { output: [{ type: "text", text: `Invalid expiresAt timestamp "${trimmedExp}".` }], isError: true };
          }
          normalizedExpiresAt = new Date(parsedExp).toISOString();
        }
      }

      const def: Omit<RoutineDefinition, "contentHash"> = {
        id,
        enabled: args.enabled ?? existing?.enabled ?? true,
        intervalMinutes,
        schedule,
        maxTurns,
        maxRuns: args.maxRuns !== undefined ? Math.max(1, Math.floor(args.maxRuns)) : existing?.maxRuns,
        expiresAt: normalizedExpiresAt,
        ownerChatId,
        model: existing?.model,
        prompt,
        extraFrontmatter: existing?.extraFrontmatter,
      };
      const existingPath = findRoutineFilePath(routinesDir, id) ?? undefined;
      writeRoutineFile(routinesDir, def, existingPath);
      commitWorkspaceChange(workspaceDir, `routine: upsert ${id}`, ["routines"]);

      const now = nowFn();
      const nextAt = computeNextRoutineAt(schedule, now);
      await mutateState((draft) => {
        const prev = draft.routines[id];
        draft.routines[id] = {
          nextAt,
          ...(prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
          runs: prev?.runs ?? 0,
          ...(prev?.lastStatus !== undefined ? { lastStatus: prev.lastStatus } : {}),
          failStreak: 0,
          ...(ownerChatId !== undefined ? { ownerChatId } : {}),
        };
      });
      safeArmTimer();

      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              routine: { ...def, scheduleFormatted: formatRoutineSchedule(def), nextAt: new Date(nextAt).toISOString() },
            }),
          },
        ],
      };
    },
  });

  const toggleRoutineTool = defineTool({
    name: "toggle_routine",
    description: "Enable or pause an existing recurring routine by ID. Pausing runs immediately.",
    parameters: ToggleRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof ToggleRoutineParams>) => {
      const id = args.id.trim();
      const existing = loadRoutines(routinesDir, {
        defaultTz: getDefaultTz(),
        maxGlobalTurns: runtimeRef?.maxTurns,
      }).find((r) => r.id === id);
      if (!existing) {
        return {
          output: [{ type: "text", text: `Routine "${args.id}" not found.` }],
          isError: true,
        };
      }
      const updated: Omit<RoutineDefinition, "contentHash"> = { ...existing, enabled: args.enabled };
      const existingPath = findRoutineFilePath(routinesDir, id) ?? undefined;
      writeRoutineFile(routinesDir, updated, existingPath);
      if (args.enabled) {
        const nextAt = computeNextRoutineAt(existing.schedule, nowFn());
        await mutateState((draft) => {
          const prev = draft.routines[id];
          const hitMaxRuns =
            existing.maxRuns !== undefined && (prev?.runs ?? 0) >= existing.maxRuns;
          const resolvedOwner = existing.ownerChatId ?? prev?.ownerChatId;
          draft.routines[id] = {
            nextAt,
            ...(prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
            runs: hitMaxRuns ? 0 : (prev?.runs ?? 0),
            failStreak: 0,
            ...(resolvedOwner !== undefined ? { ownerChatId: resolvedOwner } : {}),
          };
        });
      }
      safeArmTimer();
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, routine: updated }) }],
      };
    },
  });

  const deleteRoutineTool = defineTool({
    name: "delete_routine",
    description: "Permanently delete a recurring routine file by ID.",
    parameters: DeleteRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof DeleteRoutineParams>) => {
      const id = args.id.trim();
      if (!deleteRoutineFile(routinesDir, id)) {
        return {
          output: [{ type: "text", text: `Routine "${args.id}" not found.` }],
          isError: true,
        };
      }
      await mutateState((draft) => {
        delete draft.routines[id];
      });
      commitWorkspaceChange(workspaceDir, `routine: delete ${id}`, ["routines"]);
      await runtimeRef?.cleanupRoutineConversation?.(id).catch(() => {});
      await runtimeRef?.refreshOpenConfigCards?.(`Deleted ${id}`).catch(() => {});
      safeArmTimer();
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, deleted: id }) }],
      };
    },
  });

  const runRoutineTool = defineTool({
    name: "run_routine",
    description: "Trigger an existing recurring routine immediately in the background (respects single-flight lock).",
    parameters: RunRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof RunRoutineParams>, api) => {
      const id = args.id.trim();
      const existing = loadRoutines(routinesDir, {
        defaultTz: getDefaultTz(),
        maxGlobalTurns: runtimeRef?.maxTurns,
      }).find((r) => r.id === id);
      if (!existing) {
        return {
          output: [{ type: "text", text: `Routine "${args.id}" not found.` }],
          isError: true,
        };
      }
      if (!runtimeRef) {
        return {
          output: [{ type: "text", text: "Routine scheduler is not running yet." }],
          isError: true,
        };
      }
      if (inFlight.has(`routine:${existing.id}`)) {
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: false, reason: "already_running", id: existing.id }) }],
        };
      }
      inFlight.add(`routine:${existing.id}`);
      void runtimeRef
        .runRoutine({
          routineId: existing.id,
          slotKey: `routine:${existing.id}:tool:${api.taskId}`,
          prompt: existing.prompt,
          maxTurns: existing.maxTurns,
          chatId: existing.ownerChatId,
        })
        .catch(() => {})
        .finally(() => {
          inFlight.delete(`routine:${existing.id}`);
        });
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, started: existing.id }) }],
      };
    },
  });

  const remindTool = defineTool({
    name: "remind",
    description:
      "Schedule a one-shot plain text reminder (0 LLM tokens). Provide either inSeconds, inMinutes, or an ISO 8601 'at' timestamp.",
    parameters: RemindParams,
    replay: "safe",
    execute: async (args: Static<typeof RemindParams>, api) => {
      const text = args.text.trim();
      if (!text || text.length > 500) {
        return {
          output: [{ type: "text", text: "Reminder text must be between 1 and 500 characters." }],
          isError: true,
        };
      }
      const now = nowFn();
      let targetMs: number | undefined;
      if (args.at) {
        const parsed = Date.parse(args.at);
        if (Number.isFinite(parsed)) targetMs = parsed;
      } else if (args.inSeconds !== undefined) {
        targetMs = now + Math.floor(args.inSeconds * 1000);
      } else if (args.inMinutes !== undefined) {
        targetMs = now + Math.floor(args.inMinutes * 60_000);
      }
      if (targetMs === undefined || !Number.isFinite(targetMs)) {
        return {
          output: [{ type: "text", text: "Provide a valid 'at' ISO timestamp, 'inSeconds', or 'inMinutes'." }],
          isError: true,
        };
      }
      const delayMs = targetMs - now;
      if (delayMs < REMINDER_MIN_DELAY_MS || delayMs > REMINDER_MAX_DELAY_MS) {
        return {
          output: [{ type: "text", text: "Reminder delay must be between 15 seconds and 30 days." }],
          isError: true,
        };
      }

      const state = await readState();
      const activeCount = Object.values(state.reminders).filter((r) => r.status === "active").length;
      if (activeCount >= MAX_ACTIVE_REMINDERS) {
        return {
          output: [{ type: "text", text: `Maximum of ${MAX_ACTIVE_REMINDERS} active reminders reached.` }],
          isError: true,
        };
      }

      let explicitTopicChatId: number | undefined;
      if (args.topic?.trim()) {
        explicitTopicChatId = runtimeRef?.resolveTopicChatId?.(args.topic.trim());
        if (explicitTopicChatId === undefined) {
          return {
            output: [{ type: "text", text: `Unknown topic channel "${args.topic}".` }],
            isError: true,
          };
        }
      }
      const ownerChatId =
        explicitTopicChatId ??
        (await runtimeRef?.resolveChatIdForConversation?.(api.conversationId)) ??
        (await runtimeRef?.getDefaultChatId?.());
      if (ownerChatId === undefined) {
        return {
          output: [
            {
              type: "text",
              text: "Reminder NOT created: no owner chat is available yet. Tell the user the reminder could not be set.",
            },
          ],
          isError: true,
        };
      }

      const id = makeReplaySafeId("rem", api.taskId, now);
      const job: ReminderJob = {
        id,
        ownerChatId,
        at: targetMs,
        text,
        createdAt: now,
        status: "active",
      };
      await mutateState((draft) => {
        draft.reminders[id] = job;
      });
      safeArmTimer();
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, id, at: new Date(targetMs).toISOString(), text }),
          },
        ],
      };
    },
  });

  const watchCreateTool = defineTool({
    name: "watch_create",
    description:
      "Poll a read-only tool every 15s-3600s (default 30s) with 0 LLM tokens per poll, notify once when the condition matches, and auto-expire (default 2h, max 24h). Ideal for monitoring external state (flights, prices, builds). Do NOT use for T3 Code threads launched in a task; use t3_wait_run instead.",
    parameters: WatchCreateParams,
    replay: "safe",
    execute: async (args: Static<typeof WatchCreateParams>, api) => {
      const toolName = args.tool.trim();
      const probeArgs = (args.args ?? {}) as Record<string, unknown>;
      if (!toolName) {
        return { output: [{ type: "text", text: "Probe tool name is required." }], isError: true };
      }
      if (PROBE_BLOCKED_TOOLS.has(toolName)) {
        return {
          output: [{ type: "text", text: `Tool "${toolName}" is not allowed as a watch probe.` }],
          isError: true,
        };
      }
      const probeRisk = runtimeRef?.resolveToolRisk?.(toolName, probeArgs) ?? "confirm";
      if (probeRisk !== "read") {
        return {
          output: [
            {
              type: "text",
              text: `Watch probe tool "${toolName}" must have read-only risk (resolved: "${probeRisk}").`,
            },
          ],
          isError: true,
        };
      }

      const notify = args.notify.trim();
      if (!notify || notify.length > 500) {
        return {
          output: [{ type: "text", text: "Watch notify template must be 1-500 characters." }],
          isError: true,
        };
      }

      const state = await readState();
      const activeCount = Object.values(state.watches).filter((w) => w.status === "active").length;
      if (activeCount >= MAX_ACTIVE_WATCHES) {
        return {
          output: [{ type: "text", text: `Maximum of ${MAX_ACTIVE_WATCHES} active watches reached.` }],
          isError: true,
        };
      }

      let explicitTopicChatId: number | undefined;
      if (args.topic?.trim()) {
        explicitTopicChatId = runtimeRef?.resolveTopicChatId?.(args.topic.trim());
        if (explicitTopicChatId === undefined) {
          return {
            output: [{ type: "text", text: `Unknown topic channel "${args.topic}".` }],
            isError: true,
          };
        }
      }
      const ownerChatId =
        explicitTopicChatId ??
        (await runtimeRef?.resolveChatIdForConversation?.(api.conversationId)) ??
        (await runtimeRef?.getDefaultChatId?.());
      if (ownerChatId === undefined) {
        return {
          output: [
            {
              type: "text",
              text: "Watch NOT created: no owner chat is available yet. Tell the user the watch could not be created.",
            },
          ],
          isError: true,
        };
      }

      const now = nowFn();
      const id = args.id?.trim() ? args.id.trim() : makeReplaySafeId("watch", api.taskId, now);
      if (!ROUTINE_ID_RE.test(id)) {
        return {
          output: [{ type: "text", text: `Invalid watch id "${id}". Use 1-32 chars [A-Za-z0-9_-].` }],
          isError: true,
        };
      }

      const everySeconds = Math.min(
        WATCH_MAX_SECONDS,
        Math.max(WATCH_MIN_SECONDS, Math.floor(args.everySeconds ?? WATCH_DEFAULT_SECONDS)),
      );
      const maxDurationSeconds = Math.min(
        WATCH_MAX_DURATION_SECONDS,
        Math.max(60, Math.floor(args.maxDurationSeconds ?? WATCH_DEFAULT_DURATION_SECONDS)),
      );
      const expiresAt = now + maxDurationSeconds * 1000;
      const agentPrompt = args.agentPrompt?.trim() || undefined;

      const job: WatchJob = {
        id,
        ownerChatId,
        everySeconds,
        probe: { tool: toolName, args: probeArgs, ...(args.path?.trim() ? { path: args.path.trim() } : {}) },
        until: { op: args.op, ...(args.value !== undefined ? { value: args.value } : {}) },
        notify,
        ...(agentPrompt ? { agentPrompt } : {}),
        createdAt: now,
        expiresAt,
        nextAt: now + everySeconds * 1000,
        polls: 0,
        failStreak: 0,
        status: "active",
      };

      await mutateState((draft) => {
        draft.watches[id] = job;
      });
      safeArmTimer();

      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              id,
              everySeconds,
              expiresAt: new Date(expiresAt).toISOString(),
              tool: toolName,
              until: job.until,
            }),
          },
        ],
      };
    },
  });

  const cancelScheduleTool = defineTool({
    name: "cancel_schedule",
    description: "Cancel an active reminder or watch by ID, or pause a recurring routine by ID.",
    parameters: CancelScheduleParams,
    replay: "safe",
    execute: async (args: Static<typeof CancelScheduleParams>) => {
      const id = args.id.trim();
      const state = await readState();
      if (state.reminders[id] && state.reminders[id]!.status === "active") {
        await mutateState((draft) => {
          if (draft.reminders[id]) draft.reminders[id]!.status = "cancelled";
        });
        safeArmTimer();
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, kind: "reminder", cancelled: id }) }] };
      }
      if (state.watches[id] && (state.watches[id]!.status === "active" || state.watches[id]!.status === "paused")) {
        await mutateState((draft) => {
          if (draft.watches[id]) draft.watches[id]!.status = "cancelled";
        });
        safeArmTimer();
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, kind: "watch", cancelled: id }) }] };
      }
      if (setRoutineEnabled(routinesDir, id, false)) {
        safeArmTimer();
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, kind: "routine", paused: id }) }] };
      }
      return {
        output: [{ type: "text", text: `Schedule "${id}" not found.` }],
        isError: true,
      };
    },
  });

  const extension = defineExtension({
    name: "askbot.routines",
    tools: [
      listSchedulesTool,
      listRoutinesTool,
      upsertRoutineTool,
      toggleRoutineTool,
      deleteRoutineTool,
      runRoutineTool,
      remindTool,
      watchCreateTool,
      cancelScheduleTool,
    ],
  });

  const humanizeRoutineName = (raw: string): string => humanizeIdentifier(raw);

  const humanizeSchedule = (raw: unknown, intervalMinutes: unknown): string => {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      const dailyMatch = /^daily\s+(.+)$/i.exec(trimmed);
      if (dailyMatch) return `every day at ${dailyMatch[1]}`;
      const weekdaysMatch = /^weekdays\s+(.+)$/i.exec(trimmed);
      if (weekdaysMatch) return `weekdays at ${weekdaysMatch[1]}`;
      const everyMin = /^every\s+(\d+)\s*m$/i.exec(trimmed);
      if (everyMin) {
        const mins = Number(everyMin[1]);
        if (mins >= 60 && mins % 60 === 0) return mins === 60 ? "every hour" : `every ${mins / 60} hours`;
        return `every ${mins} minutes`;
      }
      return trimmed;
    }
    if (intervalMinutes !== undefined) {
      const mins = Math.max(MIN_INTERVAL_MINUTES, Math.floor(Number(intervalMinutes)));
      if (mins >= 60 && mins % 60 === 0) return mins === 60 ? "every hour" : `every ${mins / 60} hours`;
      return `every ${mins} minutes`;
    }
    return "every hour";
  };

  const humanizeDate = (raw: unknown): string => {
    const str = String(raw ?? "").trim();
    const parsed = Date.parse(str);
    if (!Number.isFinite(parsed)) return str;
    try {
      return new Intl.DateTimeFormat("en-GB", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: getDefaultTz(),
      }).format(new Date(parsed));
    } catch {
      return str;
    }
  };

  const humanizeWatchCondition = (op: unknown, value: unknown): string => {
    const opStr = String(op ?? "").trim().toLowerCase();
    const valStr = value !== undefined && value !== null ? String(value) : "";
    switch (opStr) {
      case "changed":
        return "value changes";
      case "equals":
      case "eq":
        return `equals "${valStr}"`;
      case "not_equals":
      case "neq":
        return `is not "${valStr}"`;
      case "contains":
        return `contains "${valStr}"`;
      case "not_contains":
        return `does not contain "${valStr}"`;
      case "lt":
        return `drops below ${valStr}`;
      case "lte":
        return `is at most ${valStr}`;
      case "gt":
        return `goes above ${valStr}`;
      case "gte":
        return `is at least ${valStr}`;
      default:
        return valStr ? `${opStr} ${valStr}`.trim() : opStr || "matches condition";
    }
  };

  return {
    name: "routines",
    extension,
    policies: {
      list_schedules: { risk: "read" },
      list_routines: { risk: "read" },
      remind: { risk: "read" },
      cancel_schedule: { risk: "read" },
      upsert_routine: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Save routine",
        formatApproval: (args) => {
          const id = String(args.id ?? "");
          const label = humanizeRoutineName(id);
          const sched = humanizeSchedule(args.schedule, args.intervalMinutes);
          const detailsLines = [`Schedule: ${sched}`];
          if (args.enabled === false) detailsLines.push("Starts paused");
          if (args.maxRuns !== undefined) detailsLines.push(`Stops after: ${String(args.maxRuns)} runs`);
          if (args.expiresAt) detailsLines.push(`Ends: ${humanizeDate(args.expiresAt)}`);
          const promptText = String(args.prompt ?? "").trim();
          if (promptText) detailsLines.push("", promptText);
          return {
            title: `Routine: ${label}`,
            prompt: `Save routine "${label}" (${sched})?`,
            details: detailsLines.join("\n"),
          };
        },
      },
      toggle_routine: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Turn on routine",
        resolveRisk: (args) => (args.enabled === false ? "read" : "owner"),
        formatApproval: (args) => {
          const label = humanizeRoutineName(String(args.id ?? ""));
          return {
            title: `Routine: ${label}`,
            prompt: `Turn on "${label}"?`,
            details: `"${label}" will run automatically on its schedule.`,
          };
        },
      },
      delete_routine: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Delete routine",
        formatApproval: (args) => {
          const label = humanizeRoutineName(String(args.id ?? ""));
          return {
            title: "Delete routine",
            prompt: `Permanently delete "${label}"?`,
            details: `This permanently deletes "${label}" and stops it from running.`,
          };
        },
      },
      run_routine: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Run routine",
        formatApproval: (args) => {
          const label = humanizeRoutineName(String(args.id ?? ""));
          return {
            title: "Run routine",
            prompt: `Run "${label}" now?`,
            details: `Starts "${label}" right away.`,
          };
        },
      },
      watch_create: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Monitor update",
        resolveRisk: (args) => resolveWatchRisk(args),
        formatApproval: (args) => {
          const label = humanizeRoutineName(String(args.tool ?? "update"));
          const everySec = Number(args.everySeconds ?? WATCH_DEFAULT_SECONDS);
          const cadence =
            everySec >= 60 && everySec % 60 === 0
              ? everySec === 60
                ? "every minute"
                : `every ${everySec / 60} minutes`
              : `every ${everySec}s`;
          const formattedArgs = formatApprovalArgs(args.args);
          const detailsLines = [
            `Checks: ${label} (${cadence})`,
            `When: ${humanizeWatchCondition(args.op, args.value)}`,
          ];
          if (args.notify) detailsLines.push(`Message: ${String(args.notify)}`);
          if (args.agentPrompt) detailsLines.push(`Then I will: ${String(args.agentPrompt)}`);
          if (formattedArgs !== "(no arguments)") {
            detailsLines.push("", formattedArgs);
          }
          return {
            title: `Monitor: ${label}`,
            prompt: `Check "${label}" ${cadence}?`,
            details: detailsLines.join("\n"),
          };
        },
      },
    },
    start: async (runtime: BotModuleRuntime) => {
      runtimeRef = runtime;
      stopped = false;
      // Reconcile on startup without burst-firing routines (reminders/watches due will arm immediately).
      await tick().catch(() => {});
      await armTimer();
      return async () => {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        runtimeRef = null;
      };
    },
  };
}
