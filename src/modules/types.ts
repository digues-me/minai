import type { Extension } from "@earendil-works/pi-durable";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolPolicyMeta } from "../tools.ts";

export interface BotModuleRuntime {
  runRoutine(params: {
    routineId: string;
    slotKey: string;
    prompt: string;
    maxTurns: number;
    chatId?: number;
    model?: { provider: string; modelId: string };
  }): Promise<{ delivered: boolean; text: string; skippedReason?: string; failed?: boolean; error?: string }>;
  cleanupRoutineConversation?(routineId: string): Promise<void>;
  refreshOpenConfigCards?(notice?: string): Promise<void>;
  sendDirectMessage?(chatId: number, text: string, source: string): Promise<boolean>;
  getDefaultChatId?(): Promise<number | undefined>;
  resolveChatIdForConversation?(conversationId: number): Promise<number | undefined>;
  resolveToolRisk?(toolName: string, args: Record<string, unknown>): "read" | "confirm";
  invokeReadTool?(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; text: string; isError?: boolean }>;
  getSchedulesState?<T>(): Promise<T | undefined>;
  updateSchedulesState?<T>(mutator: (draft: T) => void): Promise<void>;
  readonly timeZone?: string;
  readonly maxTurns?: number;
}

export interface BotModule {
  readonly name: string;
  readonly extension: Extension;
  readonly policies: Readonly<Record<string, ToolPolicyMeta>>;
  start?(runtime: BotModuleRuntime): Promise<() => Promise<void>>;
}

/**
 * Copies `templates/` into `workspaceDir` on first run without overwriting any
 * files the owner has already customized (so `git pull` never clobbers SOUL.md,
 * MEMORY.md, or routines).
 */
export function ensureWorkspaceSeeded(templatesDir: string, workspaceDir: string): void {
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(join(workspaceDir, "memory"), { recursive: true });
  mkdirSync(join(workspaceDir, "routines"), { recursive: true });
  mkdirSync(join(workspaceDir, "skills"), { recursive: true });

  const seedFiles = ["SOUL.md", "RULES.md", "MEMORY.md"] as const;
  for (const file of seedFiles) {
    const dest = join(workspaceDir, file);
    const src = join(templatesDir, file);
    if (!existsSync(dest) && existsSync(src)) {
      cpSync(src, dest);
    }
  }

  const sampleDest = join(workspaceDir, "routines", "daily-checkin.md");
  const sampleSrc = join(templatesDir, "routines", "daily-checkin.md");
  if (!existsSync(sampleDest) && existsSync(sampleSrc)) {
    cpSync(sampleSrc, sampleDest);
  }

  const skillsSrcDir = join(templatesDir, "skills");
  if (existsSync(skillsSrcDir)) {
    for (const entry of readdirSync(skillsSrcDir)) {
      const src = join(skillsSrcDir, entry);
      const dest = join(workspaceDir, "skills", entry);
      if (!existsSync(dest)) {
        cpSync(src, dest, { recursive: true });
      }
    }
  }
}
