import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { AskBotAgent, createConfiguredModels } from "../src/agent.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { AssistantTaskSnapshot } from "../src/assistant-task.ts";
import type { BotConfigSnapshot } from "../src/bot-config.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { FormManager } from "../src/form.ts";
import { createIdentityModule } from "../src/modules/identity.ts";
import { createMemoryModule } from "../src/modules/memory.ts";
import { createRoutinesModule } from "../src/modules/routines.ts";
import { createSkillsModule } from "../src/modules/skills.ts";
import { ensureWorkspaceSeeded, type BotModule } from "../src/modules/types.ts";
import { SecretManager } from "../src/secrets.ts";
import { createExampleTools, type RegisteredBotTool } from "../src/tools.ts";
import { createWebSearchTool } from "../src/web-search.ts";

export interface TimelineEvent {
  readonly atMs: number;
  readonly kind:
    | "user_text"
    | "user_card_action"
    | "routine_trigger"
    | "tool_call"
    | "tool_result"
    | "bot_text"
    | "ask_card"
    | "task_card"
    | "config_card"
    | "secret_card"
    | "form_card";
  readonly summary: string;
  readonly detail?: unknown;
}

export interface RecordedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly outputText: string;
  readonly isError: boolean;
  readonly blocked?: string;
  readonly durationMs: number;
}

export class EvalMessenger implements BotMessenger {
  readonly accountId = 1;
  readonly startMs = Date.now();
  nextMsgId = 100;
  botDisplayName = "Minai";
  readonly texts: Array<{ msgId: number; chatId: number; text: string; atMs: number }> = [];
  readonly cards: Array<{ msgId: number; chatId: number; cardId: string; snapshot: AskSnapshot; atMs: number }> = [];
  readonly taskCards: Array<{ msgId: number; chatId: number; taskId: string; snapshot: AssistantTaskSnapshot; atMs: number }> = [];
  readonly configCards: Array<{ msgId: number; chatId: number; snapshot: BotConfigSnapshot; atMs: number }> = [];
  readonly secretCards: Array<{ msgId: number; chatId: number; cardId: string; prompt?: string; status?: string; atMs: number }> = [];
  readonly timeline: TimelineEvent[] = [];

  record(kind: TimelineEvent["kind"], summary: string, detail?: unknown): void {
    this.timeline.push({
      atMs: Date.now() - this.startMs,
      kind,
      summary,
      detail,
    });
  }

  async getDisplayName(): Promise<string> {
    return this.botDisplayName;
  }

  async setDisplayName(name: string): Promise<void> {
    this.botDisplayName = name;
  }

  async sendText(chatId: number, text: string): Promise<number> {
    const msgId = this.nextMsgId++;
    const atMs = Date.now() - this.startMs;
    this.texts.push({ msgId, chatId, text, atMs });
    this.record("bot_text", text, { msgId, chatId, chars: text.length });
    return msgId;
  }

  async sendAskCard(chatId: number, cardId: string, snapshot: AskSnapshot): Promise<number> {
    const msgId = this.nextMsgId++;
    const atMs = Date.now() - this.startMs;
    this.cards.push({ msgId, chatId, cardId, snapshot, atMs });
    const title = snapshot.title || snapshot.prompt || cardId;
    this.record("ask_card", title, {
      msgId,
      cardId,
      status: snapshot.status,
      prompt: snapshot.prompt,
      options: snapshot.options?.map((o) => o.id),
    });
    return msgId;
  }

  async sendAskUpdate(): Promise<void> {}

  async sendAssistantTaskCard(chatId: number, taskId: string, snapshot: AssistantTaskSnapshot): Promise<number> {
    const msgId = this.nextMsgId++;
    const atMs = Date.now() - this.startMs;
    this.taskCards.push({ msgId, chatId, taskId, snapshot, atMs });
    this.record("task_card", snapshot.title || taskId, { msgId, taskId, status: snapshot.status });
    return msgId;
  }

  async sendAssistantTaskUpdate(): Promise<void> {}

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const msgId = this.nextMsgId++;
    this.configCards.push({ msgId, chatId, snapshot });
    this.record("config_card", snapshot.title || "Config", { msgId });
    return msgId;
  }

  async sendBotConfigUpdate(): Promise<void> {}

  async sendSecretCard(chatId: number, cardId: string, snapshot: { prompt?: string; status?: string }): Promise<number> {
    const msgId = this.nextMsgId++;
    const atMs = Date.now() - this.startMs;
    this.secretCards.push({ msgId, chatId, cardId, prompt: snapshot.prompt, status: snapshot.status, atMs });
    this.record("secret_card", snapshot.prompt || "Secret request", { msgId, cardId, status: snapshot.status });
    return msgId;
  }

  async sendSecretUpdate(): Promise<void> {}

  async sendFormCard(_chatId: number, _cardId: string, snapshot: { title?: string; status?: string }): Promise<number> {
    const msgId = this.nextMsgId++;
    this.record("form_card", snapshot.title || "Form", { msgId, status: snapshot.status });
    return msgId;
  }

  async sendFormUpdate(): Promise<void> {}

  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }
}

export interface EvalModelConfig {
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly label: string;
}

export function resolveEvalModelConfig(): EvalModelConfig {
  const provider = process.env.EVAL_PROVIDER?.trim() || "local-ai";
  const modelId = process.env.EVAL_MODEL?.trim() || "Muse-Glimmer-1.5-30B-Uncensored-MLX-oQ6e";
  const baseUrl =
    process.env.EVAL_BASE_URL?.trim() ||
    (provider === "local-ai" ? "http://127.0.0.1:8000/v1" : undefined);
  const apiKey = process.env.EVAL_API_KEY?.trim() || undefined;
  return {
    provider,
    modelId,
    baseUrl,
    apiKey,
    label: `${provider}/${modelId}`,
  };
}

export interface EvalEnv {
  readonly dir: string;
  readonly workspaceDir: string;
  readonly notesDir: string;
  readonly messenger: EvalMessenger;
  readonly agent: AskBotAgent;
  readonly toolCalls: RecordedToolCall[];
  readonly reports: unknown[];
  readWorkspaceFile(relPath: string): string;
  readAllWorkspaceText(): string;
  readGitLog(): string;
  close(): Promise<void>;
}

export async function waitFor(predicate: () => boolean, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

export async function createEvalEnv(opts: {
  modelConfig: EvalModelConfig;
  webSearchFetch?: typeof fetch;
  extraTools?: readonly RegisteredBotTool[];
  seedWorkspace?: (workspaceDir: string, notesDir: string) => void;
  now?: () => number;
  skipStartModules?: boolean;
}): Promise<EvalEnv> {
  const dir = mkdtempSync(join(tmpdir(), "minai-eval-"));
  const workspaceDir = join(dir, "workspace");
  const notesDir = join(dir, "notes");
  mkdirSync(notesDir, { recursive: true });

  const templatesDir = fileURLToPath(new URL("../templates", import.meta.url));
  ensureWorkspaceSeeded(templatesDir, workspaceDir);
  opts.seedWorkspace?.(workspaceDir, notesDir);

  const messenger = new EvalMessenger();
  const toolCalls: RecordedToolCall[] = [];
  const reports: unknown[] = [];

  const pendingStarts = new Map<string, { name: string; args: Record<string, unknown>; startedAt: number }>();
  const tracerModule: BotModule = {
    name: "eval-tracer",
    policies: {},
    extension: defineExtension({
      name: "eval-tracer",
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call) => {
            const rawArgs = (call as { arguments?: unknown; args?: unknown }).arguments ?? (call as { args?: unknown }).args;
            const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
            pendingStarts.set(call.id, { name: call.name, args, startedAt: Date.now() });
            messenger.record("tool_call", `${call.name}(${JSON.stringify(args)})`, {
              name: call.name,
              args,
            });
          },
          afterTool: async (call, result) => {
            const started = pendingStarts.get(call.id);
            pendingStarts.delete(call.id);
            const durationMs = started ? Date.now() - started.startedAt : 0;
            const outputText = Array.isArray(result.output)
              ? result.output
                  .map((p) => (p && typeof p === "object" && p.type === "text" && typeof p.text === "string" ? p.text : ""))
                  .filter(Boolean)
                  .join("\n")
              : "";
            const isError = Boolean(result.isError);
            const rawArgs = (call as { arguments?: unknown; args?: unknown }).arguments ?? (call as { args?: unknown }).args;
            const fallbackArgs = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
            const rec: RecordedToolCall = {
              name: call.name,
              args: started?.args ?? fallbackArgs,
              outputText,
              isError,
              durationMs,
            };
            toolCalls.push(rec);
            messenger.record("tool_result", `${call.name} -> ${isError ? "ERROR: " : ""}${outputText.slice(0, 180)}`, {
              name: call.name,
              isError,
              outputText,
              durationMs,
            });
            return result;
          },
        }),
      ],
    }),
  };

  const models = createConfiguredModels({
    provider: opts.modelConfig.provider,
    modelId: opts.modelConfig.modelId,
    baseUrl: opts.modelConfig.baseUrl,
    apiKey: opts.modelConfig.apiKey,
    localAi:
      opts.modelConfig.provider === "local-ai" && opts.modelConfig.baseUrl
        ? {
            baseUrl: opts.modelConfig.baseUrl,
            modelIds: [opts.modelConfig.modelId],
            apiKey: opts.modelConfig.apiKey,
            contextWindow: 131_072,
            maxTokens: 4_096,
          }
        : undefined,
  });

  const tools: RegisteredBotTool[] = [
    ...createExampleTools(notesDir),
    ...(opts.webSearchFetch
      ? [
          createWebSearchTool({
            apiKey: "eval-fixture-key",
            timeZone: "Europe/Madrid",
            now: opts.now ?? (() => Date.parse("2027-01-01T10:00:00Z")),
            fetchImpl: opts.webSearchFetch,
          }),
        ]
      : []),
    ...(opts.extraTools ?? []),
  ];

  const secrets = new SecretManager({
    secretsDir: join(dir, "secrets"),
    backend: "local",
  });

  const forms = new FormManager({
    sink: {
      sendSnapshot: async () => {},
    },
  });

  const modules: BotModule[] = [
    tracerModule,
    createIdentityModule(workspaceDir),
    createMemoryModule(workspaceDir),
    createSkillsModule([join(workspaceDir, "skills")]),
    createRoutinesModule(workspaceDir, { timeZone: "Europe/Madrid" }),
  ];

  const agent = await AskBotAgent.open({
    sqlitePath: join(dir, "bot.sqlite"),
    models,
    model: { provider: opts.modelConfig.provider, modelId: opts.modelConfig.modelId },
    messenger,
    tools,
    modules,
    workspaceDir,
    primaryChatId: 10,
    botName: "Minai",
    rulesPath: fileURLToPath(new URL("../templates/RULES.md", import.meta.url)),
    askTimeoutMs: 60_000,
    maxReplyChars: 900,
    maxTurns: 8,
    maxDailyCostUsd: 1.0,
    timeZone: "Europe/Madrid",
    now: opts.now,
    secrets,
    forms,
    onReport: (r) => reports.push(r),
  });
  if (!opts.skipStartModules) {
    await agent.startModules();
  }

  return {
    dir,
    workspaceDir,
    notesDir,
    messenger,
    agent,
    toolCalls,
    reports,
    readWorkspaceFile(relPath: string): string {
      const full = join(workspaceDir, relPath);
      return existsSync(full) ? readFileSync(full, "utf8") : "";
    },
    readAllWorkspaceText(): string {
      const parts: string[] = [];
      for (const f of ["MEMORY.md", "STYLE.md", "SOUL.md"]) {
        const p = join(workspaceDir, f);
        if (existsSync(p)) parts.push(`--- ${f} ---\n${readFileSync(p, "utf8")}`);
      }
      const memDir = join(workspaceDir, "memory");
      if (existsSync(memDir)) {
        for (const entry of readdirSync(memDir)) {
          parts.push(`--- memory/${entry} ---\n${readFileSync(join(memDir, entry), "utf8")}`);
        }
      }
      return parts.join("\n");
    },
    readGitLog(): string {
      try {
        return execFileSync("git", ["log", "--oneline", "-n", "10"], {
          cwd: workspaceDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return "";
      }
    },
    async close(): Promise<void> {
      try {
        await agent.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
