import { defineExtension } from "@earendil-works/pi-durable";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BotModule, BotModuleRuntime } from "./types.ts";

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

/**
 * Schedules Markdown routines from `workspace/routines/*.md`.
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

  const extension = defineExtension({
    name: "askbot.routines",
  });

  return {
    name: "routines",
    extension,
    policies: {},
    start: async (runtime: BotModuleRuntime) => {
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
      };
    },
  };
}
