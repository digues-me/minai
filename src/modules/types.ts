import type { Extension } from "@earendil-works/pi-durable";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolPolicyMeta, ToolRisk } from "../tools.ts";

export interface TopicSummary {
  readonly slug: string;
  readonly name: string;
  readonly chatId: number;
  readonly dir: string;
  readonly model?: string;
  readonly archived?: boolean;
}

export interface BotModuleRuntime {
  runRoutine(params: {
    routineId: string;
    slotKey: string;
    prompt: string;
    maxTurns: number;
    chatId?: number;
    model?: { provider: string; modelId: string };
    tainted?: boolean;
  }): Promise<{ delivered: boolean; text: string; skippedReason?: string; failed?: boolean; error?: string }>;
  cleanupRoutineConversation?(routineId: string): Promise<void>;
  refreshOpenConfigCards?(notice?: string): Promise<void>;
  sendDirectMessage?(chatId: number, text: string, source: string): Promise<boolean>;
  getDefaultChatId?(): Promise<number | undefined>;
  resolveChatIdForConversation?(conversationId: number): Promise<number | undefined>;
  resolveTopicChatId?(ref: string): number | undefined;
  getTopicByChatId?(chatId: number): TopicSummary | undefined;
  getRecentNotifications?(chatId: number): Promise<ReadonlyArray<{ at: number; source: string; text: string }>>;
  resolveToolRisk?(toolName: string, args: Record<string, unknown>): ToolRisk;
  invokeReadTool?(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; text: string; isError?: boolean }>;
  getSchedulesState?<T>(): Promise<T | undefined>;
  updateSchedulesState?<T>(mutator: (draft: T) => void): Promise<void>;
  readonly timeZone?: string;
  readonly maxTurns?: number;
  hasPendingT3Launch?(conversationId: number): boolean;
}

export interface BotModule {
  readonly name: string;
  readonly extension: Extension;
  readonly policies: Readonly<Record<string, ToolPolicyMeta>>;
  start?(runtime: BotModuleRuntime): Promise<() => Promise<void>>;
  hasPendingT3Launch?(conversationId: number): boolean;
  onIncomingChat?(info: {
    readonly chatId: number;
    readonly chatKind: "single" | "topic";
    readonly chatName?: string;
  }): Promise<void>;
  isTopicChat?(chatId: number): boolean;
  resolveTopicChatId?(ref: string): number | undefined;
  getTopicByChatId?(chatId: number): TopicSummary | undefined;
  modelForChat?(chatId: number): string | undefined;
  setTopicModel?(chatId: number, modelSpec: string | undefined): boolean;
  createSubbotChat?(params: {
    readonly name: string;
    readonly brief?: string;
    readonly imagePath?: string;
    readonly avatarPackPath?: string;
    readonly ownerAddr: string;
    readonly ownerContactId?: number;
  }): Promise<{ readonly slug: string; readonly name: string; readonly chatId: number; readonly alreadyExists?: boolean }>;
  archiveTopicByChatId?(chatId: number): Promise<boolean>;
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
  mkdirSync(join(workspaceDir, "topics"), { recursive: true });

  const seedFiles = ["SOUL.md", "STYLE.md", "MEMORY.md"] as const;
  for (const file of seedFiles) {
    const dest = join(workspaceDir, file);
    const src = join(templatesDir, file);
    if (!existsSync(dest) && existsSync(src)) {
      cpSync(src, dest);
    }
  }

  const routinesSrcDir = join(templatesDir, "routines");
  if (existsSync(routinesSrcDir)) {
    const markerPath = join(workspaceDir, ".seeded-routines.json");
    let seeded = new Set<string>();
    if (existsSync(markerPath)) {
      try {
        const parsed = JSON.parse(readFileSync(markerPath, "utf8"));
        if (Array.isArray(parsed)) {
          seeded = new Set(parsed.filter((item): item is string => typeof item === "string"));
        }
      } catch {
        // Ignore malformed marker and re-record existing files.
      }
    }
    let changed = false;
    for (const entry of readdirSync(routinesSrcDir)) {
      if (!entry.endsWith(".md")) continue;
      if (seeded.has(entry)) continue;
      const src = join(routinesSrcDir, entry);
      const dest = join(workspaceDir, "routines", entry);
      if (!existsSync(dest)) {
        cpSync(src, dest);
      }
      seeded.add(entry);
      changed = true;
    }
    if (changed || !existsSync(markerPath)) {
      writeFileSync(markerPath, JSON.stringify([...seeded].sort(), null, 2) + "\n", "utf8");
    }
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
