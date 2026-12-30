import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  computeNextRoutineAt,
  createEmptySchedulesState,
  evaluateWatchCondition,
  extractProbeValue,
  getSystemDefaultTimeZone,
  loadRoutines,
  MAX_ACTIVE_REMINDERS,
  MAX_ACTIVE_WATCHES,
  MAX_ROUTINE_FAILURES,
  MAX_WATCH_FAILURES,
  setRoutineEnabled,
  type ReminderJob,
  type RoutineDefinition,
  type RoutineRuntimeState,
  type SchedulesState,
  type WatchCondition,
  type WatchJob,
  type WatchProbe,
} from "./modules/routines.ts";

export interface AcpSchedulerNotice {
  readonly at: number;
  readonly source: string;
  readonly text: string;
}

export interface AcpRoutineRunResult {
  readonly reply: string | null;
}

export interface AcpSchedulerOptions {
  readonly statePath: string;
  readonly workspaceDir: string;
  readonly timeZone?: string;
  readonly tickIntervalMs?: number;
  readonly now?: () => number;
  readonly getDefaultChatId: () => number | undefined;
  readonly sendText: (chatId: number, text: string) => Promise<void>;
  readonly runRoutineTurn: (def: RoutineDefinition, chatId: number) => Promise<AcpRoutineRunResult>;
  readonly runWatchProbe?: (probe: WatchProbe) => Promise<string>;
}

const MAX_RECENT_NOTICES_PER_CHAT = 8;

export class AcpScheduler {
  readonly #statePath: string;
  readonly #routinesDir: string;
  readonly #timeZone: string;
  readonly #tickIntervalMs: number;
  readonly #now: () => number;
  readonly #getDefaultChatId: () => number | undefined;
  readonly #sendText: (chatId: number, text: string) => Promise<void>;
  readonly #runRoutineTurn: (def: RoutineDefinition, chatId: number) => Promise<AcpRoutineRunResult>;
  readonly #runWatchProbe?: (probe: WatchProbe) => Promise<string>;

  #state: SchedulesState;
  readonly #noticesByChat = new Map<number, AcpSchedulerNotice[]>();
  readonly #inFlightRoutines = new Set<string>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking = false;

  constructor(opts: AcpSchedulerOptions) {
    this.#statePath = opts.statePath;
    this.#routinesDir = join(opts.workspaceDir, "routines");
    this.#timeZone = opts.timeZone || getSystemDefaultTimeZone();
    this.#tickIntervalMs = opts.tickIntervalMs ?? 5_000;
    this.#now = opts.now ?? (() => Date.now());
    this.#getDefaultChatId = opts.getDefaultChatId;
    this.#sendText = opts.sendText;
    this.#runRoutineTurn = opts.runRoutineTurn;
    this.#runWatchProbe = opts.runWatchProbe;
    this.#state = this.#loadState();
    this.syncRoutinesOnDisk();
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick();
    }, this.#tickIntervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  getRoutineStates(): Readonly<Record<string, RoutineRuntimeState>> {
    return { ...this.#state.routines };
  }

  getState(): Readonly<SchedulesState> {
    return {
      routines: { ...this.#state.routines },
      reminders: { ...this.#state.reminders },
      watches: { ...this.#state.watches },
    };
  }

  consumeRecentNotices(chatId: number): AcpSchedulerNotice[] {
    const items = this.#noticesByChat.get(chatId);
    if (!items || items.length === 0) return [];
    this.#noticesByChat.delete(chatId);
    return items;
  }

  addReminder(input: { readonly ownerChatId: number; readonly at: number; readonly text: string }): ReminderJob {
    const active = Object.values(this.#state.reminders).filter((r) => r.status === "active");
    if (active.length >= MAX_ACTIVE_REMINDERS) {
      throw new Error(`Too many active reminders (max ${MAX_ACTIVE_REMINDERS})`);
    }
    const id = `rem-${randomBytes(4).toString("hex")}`;
    const job: ReminderJob = {
      id,
      ownerChatId: input.ownerChatId,
      at: input.at,
      text: input.text.trim(),
      createdAt: this.#now(),
      status: "active",
    };
    this.#state.reminders[id] = job;
    this.#saveState();
    return job;
  }

  addWatch(input: {
    readonly ownerChatId: number;
    readonly everySeconds: number;
    readonly probe: WatchProbe;
    readonly until: WatchCondition;
    readonly notify: string;
    readonly durationSeconds?: number;
    readonly agentPrompt?: string;
  }): WatchJob {
    const active = Object.values(this.#state.watches).filter((w) => w.status === "active");
    if (active.length >= MAX_ACTIVE_WATCHES) {
      throw new Error(`Too many active watches (max ${MAX_ACTIVE_WATCHES})`);
    }
    const now = this.#now();
    const id = `watch-${randomBytes(4).toString("hex")}`;
    const durationMs = Math.max(60, input.durationSeconds ?? 7_200) * 1000;
    const job: WatchJob = {
      id,
      ownerChatId: input.ownerChatId,
      everySeconds: Math.max(15, Math.min(3600, Math.floor(input.everySeconds))),
      probe: input.probe,
      until: input.until,
      notify: input.notify.trim(),
      ...(input.agentPrompt ? { agentPrompt: input.agentPrompt } : {}),
      createdAt: now,
      expiresAt: now + durationMs,
      nextAt: now + Math.max(15, Math.floor(input.everySeconds)) * 1000,
      polls: 0,
      failStreak: 0,
      status: "active",
    };
    this.#state.watches[id] = job;
    this.#saveState();
    return job;
  }

  cancelSchedule(id: string): { readonly ok: boolean; readonly kind?: "reminder" | "watch" } {
    const rem = this.#state.reminders[id];
    if (rem && rem.status === "active") {
      rem.status = "cancelled";
      this.#saveState();
      return { ok: true, kind: "reminder" };
    }
    const watch = this.#state.watches[id];
    if (watch && watch.status === "active") {
      watch.status = "cancelled";
      this.#saveState();
      return { ok: true, kind: "watch" };
    }
    return { ok: false };
  }

  syncRoutinesOnDisk(): RoutineDefinition[] {
    const defs = loadRoutines(this.#routinesDir, { defaultTz: this.#timeZone });
    const now = this.#now();
    let changed = false;

    for (const def of defs) {
      const existing = this.#state.routines[def.id];
      if (!existing) {
        this.#state.routines[def.id] = {
          nextAt: computeNextRoutineAt(def.schedule, now),
          runs: 0,
          failStreak: 0,
          contentHash: def.contentHash,
          ...(def.ownerChatId !== undefined ? { ownerChatId: def.ownerChatId } : {}),
        };
        changed = true;
      } else if (existing.contentHash !== def.contentHash) {
        existing.contentHash = def.contentHash;
        existing.nextAt = computeNextRoutineAt(def.schedule, now);
        changed = true;
      }
    }

    if (changed) this.#saveState();
    return defs;
  }

  async triggerRoutineNow(routineId: string, overrideChatId?: number): Promise<boolean> {
    const defs = this.syncRoutinesOnDisk();
    const def = defs.find((d) => d.id === routineId);
    if (!def) return false;
    await this.#executeRoutine(def, overrideChatId);
    return true;
  }

  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const now = this.#now();
      await this.#tickReminders(now);
      await this.#tickWatches(now);
      await this.#tickRoutines(now);
    } finally {
      this.#ticking = false;
    }
  }

  async #tickReminders(now: number): Promise<void> {
    let changed = false;
    for (const job of Object.values(this.#state.reminders)) {
      if (job.status !== "active" || job.at > now) continue;
      job.status = "completed";
      job.deliveredAt = now;
      changed = true;
      try {
        await this.#sendText(job.ownerChatId, job.text);
        this.#pushNotice(job.ownerChatId, `reminder:${job.id}`, job.text);
      } catch {
        // Already marked completed to avoid duplicate storm on transient send errors.
      }
    }
    if (changed) this.#saveState();
  }

  async #tickWatches(now: number): Promise<void> {
    let changed = false;
    for (const job of Object.values(this.#state.watches)) {
      if (job.status !== "active") continue;
      if (now >= job.expiresAt) {
        job.status = "expired";
        changed = true;
        continue;
      }
      if (job.nextAt > now) continue;
      if (!this.#runWatchProbe) continue;

      job.lastAt = now;
      job.polls += 1;
      job.nextAt = now + job.everySeconds * 1000;
      changed = true;

      try {
        const raw = await this.#runWatchProbe(job.probe);
        const value = extractProbeValue(raw, job.probe.path);
        job.failStreak = 0;
        const matched = evaluateWatchCondition(job.until, value, job.lastValue, Boolean(job.hasBaseline));
        job.lastValue = value;
        job.hasBaseline = true;

        if (matched) {
          job.status = "matched";
          const msg = job.notify.replace(/\{\{value\}\}/g, value);
          await this.#sendText(job.ownerChatId, msg);
          this.#pushNotice(job.ownerChatId, `watch:${job.id}`, msg);
        }
      } catch (err) {
        job.failStreak += 1;
        job.lastError = err instanceof Error ? err.message : String(err);
        if (job.failStreak >= MAX_WATCH_FAILURES) {
          job.status = "paused";
          const notice = `Watch ${job.id} pausat després de ${MAX_WATCH_FAILURES} errors seguits: ${job.lastError}`;
          await this.#sendText(job.ownerChatId, notice).catch(() => {});
        }
      }
    }
    if (changed) this.#saveState();
  }

  async #tickRoutines(now: number): Promise<void> {
    const defs = this.syncRoutinesOnDisk();
    for (const def of defs) {
      if (!def.enabled) continue;
      const state = this.#state.routines[def.id];
      if (!state || state.nextAt > now) continue;
      if (this.#inFlightRoutines.has(def.id)) continue;
      await this.#executeRoutine(def);
    }
  }

  async #executeRoutine(def: RoutineDefinition, overrideChatId?: number): Promise<void> {
    const now = this.#now();
    const state = this.#state.routines[def.id] ?? {
      nextAt: computeNextRoutineAt(def.schedule, now),
      runs: 0,
      failStreak: 0,
      contentHash: def.contentHash,
    };
    this.#state.routines[def.id] = state;

    const chatId = overrideChatId ?? def.ownerChatId ?? state.ownerChatId ?? this.#getDefaultChatId();
    state.lastAt = now;
    state.nextAt = computeNextRoutineAt(def.schedule, now);
    this.#saveState();

    if (chatId === undefined) return;
    this.#inFlightRoutines.add(def.id);
    try {
      const res = await this.#runRoutineTurn(def, chatId);
      state.runs += 1;
      state.failStreak = 0;
      state.lastError = undefined;

      const reply = res.reply?.trim() ?? "";
      if (!reply || reply === "NO_REPLY") {
        state.lastStatus = "no_reply";
      } else {
        state.lastStatus = "ok";
        await this.#sendText(chatId, reply);
        this.#pushNotice(chatId, `routine:${def.id}`, reply);
      }
    } catch (err) {
      state.failStreak += 1;
      state.lastStatus = "error";
      state.lastError = err instanceof Error ? err.message : String(err);
      if (state.failStreak >= MAX_ROUTINE_FAILURES) {
        setRoutineEnabled(this.#routinesDir, def.id, false);
        const notice = `Rutina "${def.id}" pausada després de ${MAX_ROUTINE_FAILURES} errors seguits: ${state.lastError}`;
        await this.#sendText(chatId, notice).catch(() => {});
        this.#pushNotice(chatId, `routine:${def.id}`, notice);
      }
    } finally {
      this.#inFlightRoutines.delete(def.id);
      this.#saveState();
    }
  }

  #pushNotice(chatId: number, source: string, text: string): void {
    const list = this.#noticesByChat.get(chatId) ?? [];
    list.push({ at: this.#now(), source, text: text.slice(0, 400) });
    while (list.length > MAX_RECENT_NOTICES_PER_CHAT) list.shift();
    this.#noticesByChat.set(chatId, list);
  }

  #loadState(): SchedulesState {
    if (!existsSync(this.#statePath)) return createEmptySchedulesState();
    try {
      const parsed = JSON.parse(readFileSync(this.#statePath, "utf8")) as Partial<SchedulesState>;
      return {
        routines: parsed.routines && typeof parsed.routines === "object" ? parsed.routines : {},
        reminders: parsed.reminders && typeof parsed.reminders === "object" ? parsed.reminders : {},
        watches: parsed.watches && typeof parsed.watches === "object" ? parsed.watches : {},
      };
    } catch {
      return createEmptySchedulesState();
    }
  }

  #saveState(): void {
    mkdirSync(dirname(this.#statePath), { recursive: true });
    const tmp = `${this.#statePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.#state, null, 2)}\n`, "utf8");
    renameSync(tmp, this.#statePath);
  }
}
