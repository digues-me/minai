import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotModule, BotModuleRuntime } from "./types.ts";

const ROUTINE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MIN_INTERVAL_MINUTES = 15;
const MAX_ROUTINE_TURNS = 16;

export interface RoutineDefinition {
  readonly id: string;
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly maxTurns: number;
  readonly prompt: string;
}

export function loadRoutines(routinesDir: string): RoutineDefinition[] {
  if (!existsSync(routinesDir)) return [];
  const out: RoutineDefinition[] = [];
  for (const file of readdirSync(routinesDir).filter((f) => f.endsWith(".md")).sort()) {
    const raw = readFileSync(join(routinesDir, file), "utf8");
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match) continue;
    const fm = match[1]!;
    const body = match[2]!.trim();
    if (!body) continue;

    const id = fm.match(/^id:\s*(.+)$/m)?.[1]?.trim() || file.replace(/\.md$/, "");
    const enabled = (fm.match(/^enabled:\s*(.+)$/m)?.[1]?.trim() ?? "false") === "true";
    const intervalMinutes = Math.max(
      1,
      Number(fm.match(/^intervalMinutes:\s*(\d+)/m)?.[1] ?? "60"),
    );
    const maxTurns = Math.max(1, Number(fm.match(/^maxTurns:\s*(\d+)/m)?.[1] ?? "4"));

    out.push({ id, enabled, intervalMinutes, maxTurns, prompt: body });
  }
  return out;
}

function writeRoutineFile(routinesDir: string, def: RoutineDefinition): void {
  mkdirSync(routinesDir, { recursive: true });
  const content = [
    "---",
    `id: ${def.id}`,
    `enabled: ${def.enabled ? "true" : "false"}`,
    `intervalMinutes: ${def.intervalMinutes}`,
    `maxTurns: ${def.maxTurns}`,
    "---",
    def.prompt.trim(),
    "",
  ].join("\n");
  writeFileSync(join(routinesDir, `${def.id}.md`), content, "utf8");
}

const UpsertRoutineParams = obj({
  id: str({ description: "Routine slug ID (1-32 chars: letters, digits, - or _)" }),
  prompt: str({ description: "Instructions executed when the routine runs (1-2000 chars)" }),
  intervalMinutes: opt(num({ description: "Run interval in minutes (minimum 15, default 60)" })),
  maxTurns: opt(num({ description: "Maximum tool turns per run (1-16, default 4)" })),
  enabled: opt(bool({ description: "Whether the routine is active (default true)" })),
});

const ToggleRoutineParams = obj({
  id: str({ description: "Existing routine ID to enable or pause" }),
  enabled: bool({ description: "true to enable, false to pause" }),
});

const RunRoutineParams = obj({
  id: str({ description: "Existing routine ID to run immediately" }),
});

/**
 * Schedules Markdown routines from `workspace/routines/*.md` and exposes
 * agent tools (`list_routines`, `upsert_routine`, `toggle_routine`, `run_routine`).
 * Each occurrence gets a deterministic `slotKey` (`routine:<id>:<bucket>`) and
 * runs in its own isolated `pi-durable` conversation with overlap protection.
 */
export function createRoutinesModule(
  workspaceDir: string,
  opts?: { tickMs?: number; now?: () => number },
): BotModule {
  const routinesDir = join(workspaceDir, "routines");
  const tickMs = opts?.tickMs ?? 60_000;
  const nowFn = opts?.now ?? (() => Date.now());
  const inFlight = new Set<string>();
  const lastSlot = new Map<string, number>();
  let runtimeRef: BotModuleRuntime | null = null;

  const listRoutinesTool = defineTool({
    name: "list_routines",
    description: "List all scheduled routines (id, enabled, intervalMinutes, maxTurns, prompt).",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const routines = loadRoutines(routinesDir);
      return {
        output: [{ type: "text", text: JSON.stringify({ routines }) }],
      };
    },
  });

  const upsertRoutineTool = defineTool({
    name: "upsert_routine",
    description:
      "Create or update a scheduled routine in workspace/routines/<id>.md. Enforces minimum 15m interval and max 16 turns.",
    parameters: UpsertRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof UpsertRoutineParams>) => {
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
      const intervalMinutes = Math.max(
        MIN_INTERVAL_MINUTES,
        Math.floor(args.intervalMinutes ?? 60),
      );
      const maxTurns = Math.min(
        MAX_ROUTINE_TURNS,
        Math.max(1, Math.floor(args.maxTurns ?? 4)),
      );
      const def: RoutineDefinition = {
        id,
        enabled: args.enabled ?? true,
        intervalMinutes,
        maxTurns,
        prompt,
      };
      writeRoutineFile(routinesDir, def);
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, routine: def }) }],
      };
    },
  });

  const toggleRoutineTool = defineTool({
    name: "toggle_routine",
    description: "Enable or pause an existing scheduled routine by ID.",
    parameters: ToggleRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof ToggleRoutineParams>) => {
      const existing = loadRoutines(routinesDir).find((r) => r.id === args.id.trim());
      if (!existing) {
        return {
          output: [{ type: "text", text: `Routine "${args.id}" not found.` }],
          isError: true,
        };
      }
      const updated: RoutineDefinition = { ...existing, enabled: args.enabled };
      writeRoutineFile(routinesDir, updated);
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, routine: updated }) }],
      };
    },
  });

  const runRoutineTool = defineTool({
    name: "run_routine",
    description: "Trigger an existing scheduled routine immediately in the background.",
    parameters: RunRoutineParams,
    replay: "safe",
    execute: async (args: Static<typeof RunRoutineParams>) => {
      const existing = loadRoutines(routinesDir).find((r) => r.id === args.id.trim());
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
      void runtimeRef
        .runRoutine({
          routineId: existing.id,
          slotKey: `routine:${existing.id}:tool:${nowFn()}`,
          prompt: existing.prompt,
          maxTurns: existing.maxTurns,
        })
        .catch(() => {});
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, started: existing.id }) }],
      };
    },
  });

  const extension = defineExtension({
    name: "askbot.routines",
    tools: [listRoutinesTool, upsertRoutineTool, toggleRoutineTool, runRoutineTool],
  });

  return {
    name: "routines",
    extension,
    policies: {
      list_routines: { risk: "read" },
      upsert_routine: { risk: "read" },
      toggle_routine: { risk: "read" },
      run_routine: { risk: "read" },
    },
    start: async (runtime: BotModuleRuntime) => {
      runtimeRef = runtime;
      const tick = async () => {
        const now = nowFn();
        const routines = loadRoutines(routinesDir).filter((r) => r.enabled);
        for (const r of routines) {
          const intervalMs = r.intervalMinutes * 60_000;
          const bucket = Math.floor(now / intervalMs);
          if (lastSlot.get(r.id) === bucket || inFlight.has(r.id)) continue;

          lastSlot.set(r.id, bucket);
          inFlight.add(r.id);
          void runtime
            .runRoutine({
              routineId: r.id,
              slotKey: `routine:${r.id}:${bucket}`,
              prompt: r.prompt,
              maxTurns: r.maxTurns,
            })
            .catch(() => {
              // Routine failures are already logged by the harness onReport.
            })
            .finally(() => {
              inFlight.delete(r.id);
            });
        }
      };

      const timer = setInterval(() => void tick(), tickMs);
      timer.unref();
      return async () => {
        clearInterval(timer);
        runtimeRef = null;
      };
    },
  };
}
