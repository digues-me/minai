import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./auth.ts";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  stream as openaiCompletionsStream,
  streamSimple as openaiCompletionsStreamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type Models,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  section,
  ToolTask,
  UsageDoc,
  type ConversationId,
  type EntryId,
  type ModelRef,
  type Storage,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { arr, bool, lit, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AlwaysAllowStore, isAlwaysAllowSettingId } from "./approvals.ts";
import {
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildTerminalSnapshot,
  codePointLength,
  escapeControlAndBidi,
  parseIncomingAction,
  type AskBatchAnswer,
  type AskSnapshot,
  type TerminalOutcome,
} from "./ask.ts";
import {
  applyBotConfigAction,
  buildWorkspaceConfigSnapshot,
  formatCommandsForStatus,
  parseIncomingBotConfigAction,
  sanitizeBotConfigCommands,
  type BotConfigCommand,
  type BotConfigSetting,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import {
  createEmptySchedulesState,
  isValidTimeZone,
  loadRoutines,
  type SchedulesState,
} from "./modules/routines.ts";
import type { BotMessenger } from "./deltachat.ts";
import type { BotModule, BotModuleRuntime } from "./modules/types.ts";
import type { RegisteredBotTool, ToolPolicyMeta } from "./tools.ts";

// --- Durable session document (stored in the same SQLite DB as pi-durable) ---

export type StoredCard = {
  readonly cardId: string;
  readonly kind: "approval" | "question";
  readonly chatId: number;
  readonly conversationId: number;
  readonly msgId: number;
  readonly taskId: number;
  readonly signalKey: string;
  readonly snapshot: AskSnapshot;
  readonly expiresAt: number;
  readonly closed: boolean;
};

export type StoredConfigCard = {
  readonly chatId: number;
  readonly msgId: number;
  readonly snapshot: BotConfigSnapshot;
};

export type RecentNotification = {
  readonly at: number;
  readonly source: string;
  readonly text: string;
};

export type BotState = {
  chats: Record<string, number>;
  chatByConversation: Record<string, number>;
  cards: Record<string, StoredCard>;
  cardByMsgId: Record<string, string>;
  configCardsByMsgId: Record<string, StoredConfigCard>;
  lastSerialByMsgId: Record<string, number>;
  deliveredAnswers: Record<string, boolean>;
  dailySpendBaseline: Record<string, number>;
  globalDailySpendBaseline?: Record<string, number>;
  backgroundSpendByDay?: Record<string, number>;
  routineConversations?: Record<string, number>;
  recentNotificationsByChat?: Record<string, RecentNotification[]>;
  activeModel?: ModelRef;
  fallbackAttemptsByRun?: Record<string, boolean>;
  routineErrorNoticeByDay?: Record<string, boolean>;
};

export const BotStateDoc = defineDoc<BotState>({
  kind: "askbot.state",
  version: 1,
  scope: "session",
  initial: () => ({
    chats: {},
    chatByConversation: {},
    cards: {},
    cardByMsgId: {},
    configCardsByMsgId: {},
    lastSerialByMsgId: {},
    deliveredAnswers: {},
    dailySpendBaseline: {},
    globalDailySpendBaseline: {},
    backgroundSpendByDay: {},
    routineConversations: {},
    recentNotificationsByChat: {},
    fallbackAttemptsByRun: {},
    routineErrorNoticeByDay: {},
  }),
  checkpointWhen: () => true,
});

export const SchedulesDoc = defineDoc<SchedulesState>({
  kind: "askbot.schedules",
  version: 1,
  scope: "session",
  initial: () => createEmptySchedulesState(),
  checkpointWhen: () => true,
});

const AUTOMATED_BLOCKED_TOOL_NAMES = new Set([
  "upsert_routine",
  "toggle_routine",
  "delete_routine",
  "run_routine",
  "watch_create",
  "remind",
  "react_to_message",
  "send_gif",
  "cancel_schedule",
  "open_bot_config",
  "update_workspace_doc",
]);

const MAX_CONCURRENT_BACKGROUND_RUNS = 2;

// --- Durable signals for ask v1 cards ---

const ApprovalSignal = defineSignal({
  name: "askbot.approval",
  version: 1,
  schema: obj({
    decision: union([lit("approve"), lit("approve_always"), lit("deny"), lit("cancelled")]),
  }),
});

const BatchAnswerSignalSchema = obj({
  id: str(),
  options: opt(arr(str())),
  text: opt(str()),
});

const QuestionSignal = defineSignal({
  name: "askbot.question",
  version: 1,
  schema: obj({
    outcome: union([lit("answered"), lit("cancelled")]),
    options: opt(arr(str())),
    text: opt(str()),
    answers: opt(arr(BatchAnswerSignalSchema)),
  }),
});

// --- ask_user tool schema (strictly kind: "question", single or 2..4 batch) ---

const AskUserOptionSchema = obj({
  id: str({ description: "1-32 ASCII chars [A-Za-z0-9_-]" }),
  label: str({ description: "Short button label (1-60 chars)" }),
  description: opt(str({ description: "Optional helper text (1-120 chars)" })),
  style: opt(union([lit("default"), lit("primary"), lit("destructive")])),
});

const AskUserBatchItemSchema = obj({
  id: str({ description: "Unique question ID, 1-32 ASCII chars [A-Za-z0-9_-]" }),
  title: opt(str({ description: "Short step title (1-80 chars)" })),
  prompt: str({ description: "Question shown to the user (1-500 chars)" }),
  details: opt(str({ description: "Optional extra context (1-500 chars)" })),
  selection: opt(union([lit("single"), lit("multiple")])),
  options: arr(AskUserOptionSchema, { description: "1 to 8 options" }),
  allowFreeText: opt(bool({ description: "Allow custom text reply (max 200 chars in batch)" })),
});

const AskUserParams = obj({
  title: opt(str({ description: "Short card title (1-80 chars)" })),
  prompt: opt(str({ description: "Question for single-question card (omit when using questions[])" })),
  details: opt(str({ description: "Optional extra context for single-question card" })),
  selection: opt(union([lit("single"), lit("multiple")])),
  options: opt(arr(AskUserOptionSchema, { description: "1 to 8 options for single-question card" })),
  allowFreeText: opt(bool({ description: "Allow custom text reply for single-question card" })),
  questions: opt(
    arr(AskUserBatchItemSchema, {
      description: "2 to 4 related questions shown as a 1/N stepper card with atomic submit",
    }),
  ),
});

// --- Helpers ---

function digestArgs(args: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 12);
}

function extractAssistantText(msg: AssistantMessage | undefined): string {
  if (!msg) return "";
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text" && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join("\n\n").trim();
}

function totalUsageCost(usage: Readonly<{ models: Record<string, { cost?: { total?: number } }>; tools: Record<string, { cost?: { total?: number } }> }> | undefined): number {
  if (!usage) return 0;
  let total = 0;
  for (const bucket of Object.values(usage.models)) {
    total += bucket.cost?.total ?? 0;
  }
  for (const bucket of Object.values(usage.tools)) {
    total += bucket.cost?.total ?? 0;
  }
  return total;
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function formatClockPrefix(nowMs: number, timeZone: string): string {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    return `[${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")} ${safeTz}]`;
  } catch {
    return `[${new Date(nowMs).toISOString().slice(0, 16).replace("T", " ")} UTC]`;
  }
}

function trimVisibly(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const suffix = " ... [trimmed]";
  const keep = Math.max(1, maxChars - suffix.length);
  return `${chars.slice(0, keep).join("").trimEnd()}${suffix}`;
}

export interface LocalAiConfig {
  readonly baseUrl: string;
  readonly modelIds: readonly string[];
  readonly apiKey?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly providerId?: string;
}

export interface ProviderConfig {
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly credentialsPath?: string;
  readonly localAi?: LocalAiConfig;
}

export interface ModelPreset {
  readonly alias: string;
  readonly provider: string;
  readonly modelId: string;
}

export type RunFailureCategory =
  | "quota"
  | "auth"
  | "rate_limit"
  | "context_overflow"
  | "turn_limit"
  | "no_model"
  | "transient"
  | "other";

export interface RunFailureClassification {
  readonly category: RunFailureCategory;
  readonly userMessage: string;
  readonly presenceLabel: string;
  readonly fallbackEligible: boolean;
}

function firstErrorLine(detail: string | undefined, maxChars = 180): string {
  if (!detail) return "";
  const line = detail
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return "";
  return trimVisibly(line, maxChars);
}

function makeErrorAssistantStub(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "unknown",
    model: "unknown",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
}

export function classifyRunFailure(
  reason: string,
  detail?: string,
): RunFailureClassification {
  const shortDetail = firstErrorLine(detail);

  if (reason === "turn_limit") {
    return {
      category: "turn_limit",
      userMessage: `Turn limit reached (${shortDetail || "max turns"}). Send another message to continue.`,
      presenceLabel: "Turn limit reached",
      fallbackEligible: false,
    };
  }

  if (reason === "no_model") {
    return {
      category: "no_model",
      userMessage: `Configured model is unavailable${shortDetail ? `: ${shortDetail}` : "."}`,
      presenceLabel: "Model unavailable",
      fallbackEligible: true,
    };
  }

  if (reason === "model_error") {
    const raw = detail ?? "";
    const stub = makeErrorAssistantStub(raw);

    if (raw && isContextOverflow(stub)) {
      return {
        category: "context_overflow",
        userMessage: `Context limit reached for the current model${shortDetail ? `: ${shortDetail}` : "."}`,
        presenceLabel: "Context limit reached",
        fallbackEligible: false,
      };
    }

    if (
      /subscription sharing|usage limit|insufficient_quota|quota|billing|credit balance|limit resets/i.test(
        raw,
      )
    ) {
      return {
        category: "quota",
        userMessage: `Provider usage limit reached: ${shortDetail || "quota exceeded"}`,
        presenceLabel: "Usage limit reached",
        fallbackEligible: true,
      };
    }

    if (
      /\b401\b|\b403\b|unauthorized|invalid_grant|invalid.*api.?key|authentication|token.*expired|revoked|missing.*credentials|no.*credentials|not logged in/i.test(
        raw,
      )
    ) {
      return {
        category: "auth",
        userMessage: `Provider authentication failed: ${shortDetail || "check credentials"}`,
        presenceLabel: "Auth failed",
        fallbackEligible: true,
      };
    }

    if (/\b429\b|rate.?limit|too many requests/i.test(raw)) {
      return {
        category: "rate_limit",
        userMessage: `Provider rate limit reached: ${shortDetail || "too many requests"}`,
        presenceLabel: "Rate limited",
        fallbackEligible: true,
      };
    }

    if (raw && isRetryableAssistantError(stub)) {
      return {
        category: "transient",
        userMessage: `Temporary provider error: ${shortDetail}`,
        presenceLabel: "Provider error",
        fallbackEligible: false,
      };
    }

    return {
      category: "other",
      userMessage: shortDetail
        ? `Provider error: ${shortDetail}`
        : "Could not complete that request due to a model error.",
      presenceLabel: "Model error",
      fallbackEligible: false,
    };
  }

  return {
    category: "other",
    userMessage: shortDetail
      ? `Could not complete that request (${reason}: ${shortDetail}).`
      : `Could not complete that request (${reason}).`,
    presenceLabel: "Could not complete request",
    fallbackEligible: false,
  };
}

function makeSafeAlias(rawAlias: string, used: Set<string>): string {
  const cleaned = Array.from(rawAlias.trim()).slice(0, 40).join("").trim() || "model";
  if (!used.has(cleaned.toLowerCase())) {
    used.add(cleaned.toLowerCase());
    return cleaned;
  }
  for (let i = 2; i <= 99; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${Array.from(cleaned).slice(0, 40 - suffix.length).join("")}${suffix}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }
  return cleaned;
}

function parseProviderModelSpec(spec: string): ModelRef | null {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return null;
  const provider = spec.slice(0, slash).trim();
  const modelId = spec.slice(slash + 1).trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

export function parseModelPresets(
  raw: string | undefined,
  defaultModel: ModelRef,
): ModelPreset[] {
  const presets: ModelPreset[] = [];
  const usedAliases = new Set<string>();
  const seenKeys = new Set<string>();

  const addEntry = (aliasRaw: string | undefined, ref: ModelRef): void => {
    const key = `${ref.provider}/${ref.modelId}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const preferredAlias =
      aliasRaw && aliasRaw.trim().length > 0
        ? aliasRaw.trim()
        : key.length <= 40
          ? key
          : ref.modelId.length <= 40
            ? ref.modelId
            : `${ref.provider}/${ref.modelId}`;
    presets.push({
      alias: makeSafeAlias(preferredAlias, usedAliases),
      provider: ref.provider,
      modelId: ref.modelId,
    });
  };

  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      const alias = trimmed.slice(0, eq).trim();
      const ref = parseProviderModelSpec(trimmed.slice(eq + 1).trim());
      if (ref) addEntry(alias, ref);
    } else {
      const ref = parseProviderModelSpec(trimmed);
      if (ref) addEntry(undefined, ref);
    }
  }

  addEntry(undefined, defaultModel);
  return presets;
}

export function parseFallbackModels(
  raw: string | undefined,
  presets: readonly ModelPreset[],
  defaultModel: ModelRef,
  autoFallback = true,
): ModelRef[] {
  if (!autoFallback) return [];
  const out: ModelRef[] = [];
  const seen = new Set<string>();
  const pushRef = (ref: ModelRef): void => {
    const key = `${ref.provider}/${ref.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };

  if (raw && raw.trim().length > 0) {
    for (const part of raw.split(",")) {
      const token = part.trim();
      if (!token) continue;
      const byAlias = presets.find((p) => p.alias.toLowerCase() === token.toLowerCase());
      if (byAlias) {
        pushRef({ provider: byAlias.provider, modelId: byAlias.modelId });
        continue;
      }
      const ref = parseProviderModelSpec(token);
      if (ref) pushRef(ref);
    }
    return out;
  }

  for (const preset of presets) {
    if (preset.provider === defaultModel.provider && preset.modelId === defaultModel.modelId) {
      continue;
    }
    pushRef({ provider: preset.provider, modelId: preset.modelId });
  }
  return out;
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (!a || !b) return false;
  return a.provider === b.provider && a.modelId === b.modelId;
}

function buildAgentSlashCommands(
  models: Models,
  modelPresets: readonly ModelPreset[],
  hasBotConfig: boolean,
  hasAnchorSync: boolean,
  extraSlashCommands: readonly BotConfigCommand[],
): BotConfigCommand[] {
  const modelOptions = modelPresets
    .filter((p) => models.getModel(p.provider, p.modelId) !== undefined)
    .map((p) => p.alias);
  const commands: BotConfigCommand[] = [
    {
      name: "model",
      description: "Switch active AI model",
      args: "<alias|provider/model>",
      ...(modelOptions.length > 0 ? { options: modelOptions } : {}),
    },
  ];
  if (hasBotConfig) {
    commands.push({
      name: "config",
      description: "Open bot settings",
    });
  }
  if (hasAnchorSync || hasBotConfig) {
    commands.push({
      name: "sync",
      description: "Restore bot presence, avatar, and settings",
    });
  }
  commands.push({
    name: "approvals",
    description: "View or revoke always-allow permissions",
    args: "[revoke <tool>|clear]",
  });
  for (const extra of extraSlashCommands) {
    commands.push(extra);
  }
  return commands;
}

function createOpenAICompatibleProvider(cfg: {
  id: string;
  baseUrl: string;
  apiKey?: string;
  modelIds: readonly string[];
  contextWindow: number;
  maxTokens: number;
}) {
  const uniqueIds = Array.from(new Set(cfg.modelIds.map((s) => s.trim()).filter(Boolean)));
  return createProvider({
    id: cfg.id,
    name: cfg.id,
    baseUrl: cfg.baseUrl,
    auth: {
      apiKey: {
        name: `${cfg.id} API key`,
        resolve: async () => ({
          auth: { apiKey: cfg.apiKey || "local", baseUrl: cfg.baseUrl },
          source: "LOCAL_AI_API_KEY",
        }),
      },
    },
    api: {
      stream: openaiCompletionsStream,
      streamSimple: openaiCompletionsStreamSimple,
    },
    models: uniqueIds.map((id) => ({
      id,
      name: id,
      api: "openai-completions" as const,
      provider: cfg.id,
      baseUrl: cfg.baseUrl,
      reasoning: false,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: cfg.contextWindow,
      maxTokens: cfg.maxTokens,
    })),
  });
}

/**
 * Configures pi-ai with cloud providers (Anthropic, OpenAI, Google, OpenRouter,
 * OpenCode Go), optional file-backed OAuth credentials (data/oauth.json), and an
 * optional OpenAI-compatible local-ai provider (e.g. oMLX / Ollama / LM Studio).
 */
export function createConfiguredModels(cfg: ProviderConfig): MutableModels {
  const credentials = cfg.credentialsPath ? new FileCredentialStore(cfg.credentialsPath) : undefined;
  const models = createModels(credentials ? { credentials } : undefined);

  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(googleProvider());
  models.setProvider(openrouterProvider());
  models.setProvider(opencodeGoProvider());

  if (cfg.localAi && cfg.localAi.baseUrl && cfg.localAi.modelIds.length > 0) {
    models.setProvider(
      createOpenAICompatibleProvider({
        id: cfg.localAi.providerId?.trim() || "local-ai",
        baseUrl: cfg.localAi.baseUrl,
        apiKey: cfg.localAi.apiKey,
        modelIds: cfg.localAi.modelIds,
        contextWindow: cfg.localAi.contextWindow ?? 131_072,
        maxTokens: cfg.localAi.maxTokens ?? 8_192,
      }),
    );
  } else if (cfg.baseUrl) {
    // Legacy single custom baseUrl compatibility: register under cfg.provider without dropping others.
    models.setProvider(
      createOpenAICompatibleProvider({
        id: cfg.provider,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        modelIds: [cfg.modelId],
        contextWindow: 32_768,
        maxTokens: 4_096,
      }),
    );
  }

  return models;
}

export interface AskBotOptions {
  readonly storage?: Storage;
  readonly sqlitePath?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly modelPresets?: readonly ModelPreset[];
  readonly fallbackModels?: readonly ModelRef[];
  readonly messenger: BotMessenger;
  readonly tools: readonly RegisteredBotTool[];
  readonly modules?: readonly BotModule[];
  readonly workspaceDir?: string;
  readonly botName?: string;
  readonly slashCommands?: readonly BotConfigCommand[];
  readonly primaryChatId?: number;
  readonly rulesPath?: string;
  readonly rulesText?: string;
  readonly askTimeoutMs?: number;
  readonly maxReplyChars?: number;
  readonly maxTurns?: number;
  readonly maxDailyCostUsd?: number;
  readonly maxBackgroundCostUsd?: number;
  readonly timeZone?: string;
  readonly now?: () => number;
  readonly onReport?: (report: unknown) => void;
}

export class AskBotAgent {
  readonly #harness: Harness;
  readonly #models: Models;
  readonly #messenger: BotMessenger;
  readonly #model: ModelRef;
  readonly #modelPresets: readonly ModelPreset[];
  readonly #fallbackModels: readonly ModelRef[];
  readonly #maxTurns: number;
  readonly #maxDailyCostUsd: number;
  readonly #maxBackgroundCostUsd: number;
  readonly #timeZone: string;
  readonly #now: () => number;
  readonly #modules: readonly BotModule[];
  readonly #policyByTool: ReadonlyMap<string, ToolPolicyMeta>;
  readonly #toolExecutors: ReadonlyMap<
    string,
    (args: Record<string, unknown>) => Promise<{ output: ReadonlyArray<{ type: string; text?: string }>; isError?: boolean }>
  >;
  readonly #blockedToolsForAutomation: readonly ToolRegistration[];
  readonly #workspaceDir?: string;
  readonly #approvals: AlwaysAllowStore;
  readonly #botName: string;
  readonly #extraSlashCommands: readonly BotConfigCommand[];
  readonly #primaryChatId?: number;
  readonly #stopCallbacks: Array<() => Promise<void>> = [];
  readonly #configInitInFlight = new Set<number>();
  readonly #syncInFlight = new Set<number>();
  readonly #lastSyncAtByChat = new Map<number, number>();
  #activeBackgroundRuns = 0;

  private constructor(
    harness: Harness,
    models: Models,
    messenger: BotMessenger,
    model: ModelRef,
    modelPresets: readonly ModelPreset[],
    fallbackModels: readonly ModelRef[],
    maxTurns: number,
    maxDailyCostUsd: number,
    maxBackgroundCostUsd: number,
    timeZone: string,
    now: () => number,
    modules: readonly BotModule[],
    policyByTool: ReadonlyMap<string, ToolPolicyMeta>,
    toolExecutors: ReadonlyMap<
      string,
      (args: Record<string, unknown>) => Promise<{ output: ReadonlyArray<{ type: string; text?: string }>; isError?: boolean }>
    >,
    blockedToolsForAutomation: readonly ToolRegistration[],
    approvals: AlwaysAllowStore,
    primaryChatId?: number,
    workspaceDir?: string,
    botName = "Minai",
    extraSlashCommands: readonly BotConfigCommand[] = [],
  ) {
    this.#harness = harness;
    this.#models = models;
    this.#messenger = messenger;
    this.#model = model;
    this.#modelPresets = modelPresets;
    this.#fallbackModels = fallbackModels;
    this.#maxTurns = maxTurns;
    this.#maxDailyCostUsd = maxDailyCostUsd;
    this.#maxBackgroundCostUsd = maxBackgroundCostUsd;
    this.#timeZone = timeZone;
    this.#now = now;
    this.#modules = modules;
    this.#policyByTool = policyByTool;
    this.#toolExecutors = toolExecutors;
    this.#blockedToolsForAutomation = blockedToolsForAutomation;
    this.#approvals = approvals;
    this.#primaryChatId = primaryChatId;
    this.#workspaceDir = workspaceDir;
    this.#botName = botName;
    this.#extraSlashCommands = extraSlashCommands;
  }

  static async open(options: AskBotOptions, context: Context = BACKGROUND_CONTEXT): Promise<AskBotAgent> {
    const askTimeoutMs = options.askTimeoutMs ?? 3_600_000;
    const maxReplyChars = options.maxReplyChars ?? 900;
    const maxTurns = options.maxTurns ?? 8;
    const maxDailyCostUsd = options.maxDailyCostUsd ?? 0.5;
    const maxBackgroundCostUsd = options.maxBackgroundCostUsd ?? Number((maxDailyCostUsd * 0.4).toFixed(4));
    const rawTz = options.timeZone?.trim() || process.env.BOT_TZ?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const timeZone = isValidTimeZone(rawTz) ? rawTz : "UTC";
    const nowFn = options.now ?? (() => Date.now());
    const modelPresets: readonly ModelPreset[] =
      options.modelPresets && options.modelPresets.length > 0
        ? options.modelPresets
        : parseModelPresets(undefined, options.model);
    const fallbackModels: readonly ModelRef[] = options.fallbackModels ?? [];
    const rulesText =
      options.rulesText ??
      (options.rulesPath ? readFileSync(options.rulesPath, "utf8").trim() : "Be concise and direct.");

    const formatModelLabel = (ref: ModelRef): string => {
      const preset = modelPresets.find((p) => sameModel(p, ref));
      return preset ? preset.alias : `${ref.provider}/${ref.modelId}`;
    };

    const approvals = new AlwaysAllowStore(
      options.workspaceDir ? join(options.workspaceDir, "approvals.json") : undefined,
      { now: nowFn },
    );

    const buildModelConfigSettings = (activeModel: ModelRef): BotConfigSetting[] => {
      const settings: BotConfigSetting[] = [];
      if (modelPresets.length >= 2) {
        const optionsList = modelPresets.slice(0, 8).map((p) => p.alias);
        const activePreset = modelPresets.find((p) => sameModel(p, activeModel));
        const activeValue =
          activePreset && optionsList.includes(activePreset.alias)
            ? activePreset.alias
            : optionsList[0]!;
        settings.push({
          id: "model",
          label: "Model",
          kind: "select",
          value: activeValue,
          options: optionsList,
        });
      }
      settings.push(...approvals.toBotConfigSettings(8 - settings.length));
      return settings;
    };

    const buildSlashCommands = (): BotConfigCommand[] =>
      buildAgentSlashCommands(
        options.models,
        modelPresets,
        Boolean(options.workspaceDir && options.messenger.sendBotConfigCard),
        Boolean(options.messenger.republishAnchors),
        options.slashCommands ?? [],
      );

    const policyByTool = new Map<string, ToolPolicyMeta>();
    const toolExecutors = new Map<
      string,
      (args: Record<string, unknown>) => Promise<{ output: ReadonlyArray<{ type: string; text?: string }>; isError?: boolean }>
    >();
    const registerExecutor = (tool: { name: string; execute: (...a: any[]) => Promise<any> }) => {
      toolExecutors.set(tool.name, async (args) => {
        const res = await tool.execute(args, { conversationId: 0, taskId: 0, now: nowFn }, BACKGROUND_CONTEXT);
        return res ?? { output: [] };
      });
    };
    for (const item of options.tools) {
      if (!item.policy) {
        throw new Error(
          `Tool "${item.tool.name}" registered without an explicit risk policy`,
        );
      }
      policyByTool.set(item.tool.name, item.policy);
      registerExecutor(item.tool);
    }

    const modules = options.modules ?? [];
    for (const mod of modules) {
      for (const tool of mod.extension.tools ?? []) {
        const policy = mod.policies[tool.name];
        if (!policy) {
          throw new Error(
            `Module "${mod.name}" registers tool "${tool.name}" without an explicit risk policy`,
          );
        }
        policyByTool.set(tool.name, policy);
        registerExecutor(tool);
      }
    }

    let harnessRef: Harness | null = null;
    const getHarness = (): Harness => {
      if (!harnessRef) throw new Error("Harness not initialized yet");
      return harnessRef;
    };

    const closeCardAndEcho = async (
      cardId: string,
      outcome: TerminalOutcome,
      ctx: Context,
    ): Promise<void> => {
      const harness = getHarness();
      const state = await harness.snapshot(BotStateDoc, ctx);
      const card = state?.cards[cardId];
      if (!card || card.closed) return;

      // Send terminal echo BEFORE marking closed so a transient send failure can retry.
      const terminal = buildTerminalSnapshot(card.snapshot, outcome);
      await options.messenger.sendAskUpdate(card.chatId, card.msgId, terminal, false);

      await harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const current = doc.cards[cardId];
        if (!current || current.closed) return;
        const cloned = JSON.parse(JSON.stringify(current)) as StoredCard;
        doc.cards[cardId] = { ...cloned, closed: true };
      }, ctx);
    };

    const resolveChatIdForConversation = async (
      conversationId: ConversationId,
      ctx: Context,
    ): Promise<number | undefined> => {
      const state = await getHarness().snapshot(BotStateDoc, ctx);
      return state?.chatByConversation[conversationId];
    };

    // Durable delivery task run via afterRun (survives restarts, idempotent per answer entry)
    const DeliverReplyTask = defineTask<
      { answerEntryId: EntryId },
      { phase: "deliver" },
      null
    >({
      name: "askbot.deliver-reply",
      version: 1,
      initial: () => ({ phase: "deliver" }),
      phases: {
        deliver: async (task, runtime, ctx) => {
          const harness = getHarness();
          const state = await harness.snapshot(BotStateDoc, ctx);
          if (state?.deliveredAnswers[task.input.answerEntryId]) {
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
              ctx,
            );
            return;
          }

          const chatId = state?.chatByConversation[runtime.conversationId];
          const conv = await harness.conversation(runtime.conversationId, ctx);
          const entry = conv
            ? await conv.commit((tx) => tx.entry(AssistantEntry, task.input.answerEntryId), ctx)
            : undefined;
          const modelMsg = entry?.model?.[0];
          const rawText = modelMsg?.role === "assistant" ? extractAssistantText(modelMsg) : "";

          const isInteractiveChat =
            chatId !== undefined && state?.chats[String(chatId)] === runtime.conversationId;
          if (chatId !== undefined) {
            const isNoReply = rawText.trim() === "NO_REPLY";
            if (rawText.length > 0 && !isNoReply) {
              const finalText = trimVisibly(rawText, maxReplyChars);
              await options.messenger.sendText(chatId, finalText);
              if (!isInteractiveChat) {
                await harness.commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
                  const key = String(chatId);
                  const list = doc.recentNotificationsByChat[key] ?? [];
                  list.push({ at: nowFn(), source: "routine", text: finalText.slice(0, 300) });
                  if (list.length > 5) list.splice(0, list.length - 5);
                  doc.recentNotificationsByChat[key] = list;
                }, ctx);
              }
            }
            if (isInteractiveChat || !isNoReply) {
              await options.messenger.sendPresence?.(chatId, "done", undefined, 4000);
            }
          }

          await harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            doc.deliveredAnswers[task.input.answerEntryId] = true;
          }, ctx);

          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            ctx,
          );
        },
      },
      abort: (_task, runtime, ctx) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });

    // Built-in structured question tool (strictly kind: "question", single or 2..4 batch)
    const askUserTool = defineTool({
      name: "ask_user",
      description:
        "Send a native interactive question card (either 1 question with prompt+options, or a 2-4 question batch via questions[]) and wait for the user's answer. Never use for approvals.",
      parameters: AskUserParams,
      replay: "safe",
      execute: async (args: Static<typeof AskUserParams>, api, ctx) => {
        const cardId = `question:${api.taskId}`;
        const signalState = await api.readSignal(QuestionSignal, cardId, ctx);
        const until = await api.memo(`askbot.q.until.${cardId}`, api.now() + askTimeoutMs, ctx);

        if (signalState === undefined) {
          const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
          if (chatId === undefined) {
            return { output: [{ type: "text", text: "Error: no Delta Chat room bound to this conversation." }], isError: true };
          }

          const built = Array.isArray(args.questions)
            ? buildOpenBatchQuestionSnapshot({
                title: args.title,
                questions: args.questions,
              })
            : args.prompt && Array.isArray(args.options)
              ? buildOpenQuestionSnapshot({
                  title: args.title,
                  prompt: args.prompt,
                  details: args.details,
                  selection: args.selection,
                  options: args.options,
                  allowFreeText: args.allowFreeText,
                })
              : { ok: false as const, error: "Provide either prompt+options or questions[] (2-4 items)" };
          if (!built.ok) {
            return { output: [{ type: "text", text: `Invalid question card: ${built.error}` }], isError: true };
          }

          const state = await getHarness().snapshot(BotStateDoc, ctx);
          if (!state?.cards[cardId]) {
            const msgId = await options.messenger.sendAskCard(chatId, cardId, built.snapshot);
            await getHarness().commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              doc.cards[cardId] = {
                cardId,
                kind: "question",
                chatId,
                conversationId: api.conversationId,
                msgId,
                taskId: api.taskId,
                signalKey: cardId,
                snapshot: built.snapshot,
                expiresAt: until,
                closed: false,
              };
              doc.cardByMsgId[String(msgId)] = cardId;
            }, ctx);
            void options.messenger.sendPresence?.(chatId, "waiting_for_user", "Waiting for your reply", 15000);
          }

          return {
            kind: "sleep",
            signals: [QuestionSignal.key(cardId)],
            until,
          };
        }

        if (signalState.kind === "expired") {
          await closeCardAndEcho(cardId, { state: "expired" }, ctx);
          return { output: [{ type: "text", text: "The user did not answer before the card expired." }] };
        }

        if (signalState.value.outcome === "cancelled") {
          await closeCardAndEcho(cardId, { state: "cancelled" }, ctx);
          return { output: [{ type: "text", text: "The user dismissed or cancelled the question." }] };
        }

        if (Array.isArray(signalState.value.answers)) {
          const normalizedAnswers: AskBatchAnswer[] = signalState.value.answers.map((a) => ({
            id: a.id,
            options: a.options ?? [],
            ...(a.text !== undefined ? { text: a.text } : {}),
          }));
          await closeCardAndEcho(
            cardId,
            { state: "answered", answers: normalizedAnswers },
            ctx,
          );
          return {
            output: [{ type: "text", text: JSON.stringify({ answers: normalizedAnswers }) }],
          };
        }

        await closeCardAndEcho(
          cardId,
          {
            state: "answered",
            options: signalState.value.options,
            text: signalState.value.text,
          },
          ctx,
        );

        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                options: signalState.value.options ?? [],
                text: signalState.value.text ?? null,
              }),
            },
          ],
        };
      },
    });

    const SetBotAvatarPackParams = obj({
      filePath: str(),
    });
    const setBotAvatarPackTool = defineTool({
      name: "set_bot_avatar_pack",
      description:
        "Publish a validated animated webxdc-native bot-avatar v1 (.avatar.xdc) pack to the current chat and sync Delta Chat selfavatar from its poster.",
      parameters: SetBotAvatarPackParams,
      replay: "safe",
      execute: async (args: Static<typeof SetBotAvatarPackParams>, api, ctx) => {
        if (!options.messenger.sendBotAvatarPack) {
          return { output: [{ type: "text", text: "Error: bot avatar publishing is not supported by this transport." }], isError: true };
        }
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "Error: no Delta Chat room bound to this conversation." }], isError: true };
        }
        const msgId = await options.messenger.sendBotAvatarPack(chatId, args.filePath);
        if (msgId === null) {
          return { output: [{ type: "text", text: `Error: invalid or unreadable .avatar.xdc pack at ${args.filePath}` }], isError: true };
        }
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, msgId }) }] };
      },
    });

    const openBotConfigTool = defineTool({
      name: "open_bot_config",
      description:
        "Send a live interactive webxdc-native bot-config v1 card so the owner can view and edit SOUL.md, RULES.md, MEMORY.md, and routines.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, ctx) => {
        if (!options.workspaceDir || !options.messenger.sendBotConfigCard) {
          return { output: [{ type: "text", text: "Error: bot-config is not enabled for this agent." }], isError: true };
        }
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "Error: no Delta Chat room bound to this conversation." }], isError: true };
        }
        const state = await getHarness().snapshot(BotStateDoc, ctx);
        const activeModel = state?.activeModel ?? options.model;
        const snap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
          seq: 1,
          title: `${options.botName ?? "Minai"} settings`,
          settings: buildModelConfigSettings(activeModel),
          commands: buildSlashCommands(),
        });
        const msgId = await options.messenger.sendBotConfigCard(chatId, snap);
        await getHarness().commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (!doc.configCardsByMsgId) doc.configCardsByMsgId = {};
          doc.configCardsByMsgId[String(msgId)] = { chatId, msgId, snapshot: snap };
        }, ctx);
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, msgId }) }] };
      },
    });

    const resolveModelSelection = (
      input: string,
    ): { ref: ModelRef; label: string } | null => {
      const trimmed = input.trim();
      if (!trimmed) return null;

      const byAlias = modelPresets.find(
        (p) => p.alias.toLowerCase() === trimmed.toLowerCase(),
      );
      if (byAlias) {
        if (!options.models.getModel(byAlias.provider, byAlias.modelId)) return null;
        return {
          ref: { provider: byAlias.provider, modelId: byAlias.modelId },
          label: byAlias.alias,
        };
      }

      const parsed = parseProviderModelSpec(trimmed);
      if (parsed && options.models.getModel(parsed.provider, parsed.modelId)) {
        const preset = modelPresets.find((p) => sameModel(p, parsed));
        return {
          ref: parsed,
          label: preset ? preset.alias : `${parsed.provider}/${parsed.modelId}`,
        };
      }

      return null;
    };

    const listModelsTool = defineTool({
      name: "list_models",
      description:
        "List the currently active AI model, all configured model presets (aliases and provider/modelId), and fallback models.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, _api, ctx) => {
        const state = await getHarness().snapshot(BotStateDoc, ctx);
        const active = state?.activeModel ?? options.model;
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                active: {
                  alias: formatModelLabel(active),
                  provider: active.provider,
                  modelId: active.modelId,
                },
                presets: modelPresets.map((p) => ({
                  alias: p.alias,
                  provider: p.provider,
                  modelId: p.modelId,
                  available: options.models.getModel(p.provider, p.modelId) !== undefined,
                })),
                fallbacks: fallbackModels.map((m) => ({
                  alias: formatModelLabel(m),
                  provider: m.provider,
                  modelId: m.modelId,
                })),
              }),
            },
          ],
        };
      },
    });

    const SetModelParams = obj({
      model: str({
        description:
          "Model alias from list_models (e.g. 'qwen4', 'argon', 'glimmer') or 'provider/modelId'",
      }),
    });
    const setModelTool = defineTool({
      name: "set_model",
      description:
        "Switch the active AI model for this chat and future routines. Use whenever the user asks to switch or use another model.",
      parameters: SetModelParams,
      replay: "safe",
      execute: async (args: Static<typeof SetModelParams>, api, ctx) => {
        const resolved = resolveModelSelection(args.model);
        if (!resolved) {
          const available = modelPresets.map((p) => `${p.alias} (${p.provider}/${p.modelId})`).join(", ");
          return {
            output: [
              {
                type: "text",
                text: `Unknown or unavailable model "${args.model}". Available: ${available}`,
              },
            ],
            isError: true,
          };
        }

        const harness = getHarness();
        await harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          doc.activeModel = resolved.ref;
        }, ctx);

        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        const state = await harness.snapshot(BotStateDoc, ctx);
        const targetConvId =
          (chatId !== undefined ? (state?.chats[String(chatId)] as ConversationId | undefined) : undefined) ??
          api.conversationId;
        const conv = await harness.conversation(targetConvId, ctx);
        if (conv) {
          await conv.configure({ model: resolved.ref }, ctx);
        }

        if (chatId !== undefined && options.workspaceDir && options.messenger.sendBotConfigUpdate) {
          const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
            (c) => c.chatId === chatId && c.snapshot.state === "open",
          );
          for (const cfgCard of openCfgs) {
            const updatedSnap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
              seq: cfgCard.snapshot.seq + 1,
              title: cfgCard.snapshot.title,
              notice: `Model set to ${resolved.label}`,
              settings: buildModelConfigSettings(resolved.ref),
              commands: buildSlashCommands(),
            });
            await options.messenger
              .sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap)
              .catch(() => {});
            await harness.commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              if (doc.configCardsByMsgId?.[String(cfgCard.msgId)]) {
                doc.configCardsByMsgId[String(cfgCard.msgId)] = {
                  chatId,
                  msgId: cfgCard.msgId,
                  snapshot: updatedSnap,
                };
              }
            }, ctx);
          }
        }

        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                active: {
                  alias: resolved.label,
                  provider: resolved.ref.provider,
                  modelId: resolved.ref.modelId,
                },
              }),
            },
          ],
        };
      },
    });

    const UpdateWorkspaceDocParams = obj({
      file: union([lit("SOUL.md"), lit("RULES.md")]),
      content: str({ description: "Full updated Markdown content (1-4000 chars)" }),
      reason: opt(str({ description: "Short summary of what changed" })),
    });
    const updateWorkspaceDocTool = defineTool({
      name: "update_workspace_doc",
      description:
        "Propose an update to SOUL.md or RULES.md in the bot workspace. Requires owner confirmation via an approval card.",
      parameters: UpdateWorkspaceDocParams,
      execute: async (args: Static<typeof UpdateWorkspaceDocParams>) => {
        if (!options.workspaceDir) {
          return { output: [{ type: "text", text: "Error: workspace is not enabled." }], isError: true };
        }
        const content = args.content.trim();
        if (!content || Array.from(content).length > 4000) {
          return {
            output: [{ type: "text", text: "Content must be between 1 and 4000 characters." }],
            isError: true,
          };
        }
        mkdirSync(options.workspaceDir, { recursive: true });
        writeFileSync(join(options.workspaceDir, args.file), `${content}\n`, "utf8");
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: true, file: args.file, chars: content.length }) }],
        };
      },
    });

    const hasSetBotAvatarTool =
      options.tools.some((t) => t.tool.name === "set_bot_avatar_pack") ||
      modules.some((m) => "set_bot_avatar_pack" in m.policies);
    const hasOpenBotConfigTool =
      options.tools.some((t) => t.tool.name === "open_bot_config") ||
      modules.some((m) => "open_bot_config" in m.policies);
    const hasListModelsTool =
      options.tools.some((t) => t.tool.name === "list_models") ||
      modules.some((m) => "list_models" in m.policies);
    const hasSetModelTool =
      options.tools.some((t) => t.tool.name === "set_model") ||
      modules.some((m) => "set_model" in m.policies);
    const hasUpdateWorkspaceDocTool =
      options.tools.some((t) => t.tool.name === "update_workspace_doc") ||
      modules.some((m) => "update_workspace_doc" in m.policies);
    const builtInTools = [
      askUserTool,
      ...(hasSetBotAvatarTool ? [] : [setBotAvatarPackTool]),
      ...(hasOpenBotConfigTool || !options.workspaceDir ? [] : [openBotConfigTool]),
      ...(hasListModelsTool ? [] : [listModelsTool]),
      ...(hasSetModelTool ? [] : [setModelTool]),
      ...(hasUpdateWorkspaceDocTool || !options.workspaceDir ? [] : [updateWorkspaceDocTool]),
    ];
    if (!hasListModelsTool) {
      policyByTool.set("list_models", { risk: "read" });
    }
    if (!hasSetModelTool) {
      policyByTool.set("set_model", { risk: "read" });
    }
    if (!hasUpdateWorkspaceDocTool && options.workspaceDir) {
      policyByTool.set("update_workspace_doc", {
        risk: "confirm",
        allowAlways: false,
        approvalTitle: "Update bot rules/soul",
        formatApproval: (args) => ({
          prompt: `Update ${String(args.file ?? "workspace doc")}${args.reason ? ` (${String(args.reason)})` : ""}?`,
          details: String(args.content ?? ""),
        }),
      });
    }
    if (!hasSetBotAvatarTool) {
      policyByTool.set("set_bot_avatar_pack", {
        risk: "confirm",
        approvalTitle: "Update bot avatar",
        formatApproval: (args) => ({
          prompt: "Publish animated avatar pack and sync profile photo?",
          details: String(args.filePath ?? ""),
        }),
      });
    }
    if (!hasOpenBotConfigTool && options.workspaceDir) {
      policyByTool.set("open_bot_config", { risk: "read" });
    }

    const hasIdentityModule = modules.some((m) => m.name === "identity");
    const recentNotificationsSection = section(
      "recent_notifications",
      async (input, ctx) => {
        const state = await getHarness().snapshot(BotStateDoc, ctx);
        const chatId = state?.chatByConversation[input.conversationId];
        if (chatId === undefined || state?.chats[String(chatId)] !== input.conversationId) {
          return undefined;
        }
        const items = state?.recentNotificationsByChat?.[String(chatId)] ?? [];
        if (items.length === 0) return undefined;
        const lines = items.map(
          (n: RecentNotification) => `- ${formatClockPrefix(n.at, timeZone)} [${n.source}] ${n.text}`,
        );
        return `Recent background alerts delivered to this chat:\n${lines.join("\n")}`;
      },
      { tag: false },
    );
    const coreExtension = defineExtension({
      name: "askbot.core",
      tools: [...builtInTools, ...options.tools.map((t) => t.tool)],
      tasks: [DeliverReplyTask],
      sections: [
        ...(hasIdentityModule ? [] : [section("rules", () => rulesText, { tag: false })]),
        recentNotificationsSection,
      ],
      hooks: [
        hook(GenerationTask, {
          onYield: async (answer, api, ctx) => {
            const text = extractAssistantText(answer);
            if (Array.from(text).length <= maxReplyChars) return undefined;

            const alreadyRewritten = await api.memo<boolean>("askbot.rewritten", ctx);
            if (alreadyRewritten) return undefined;

            await api.memo("askbot.rewritten", true, ctx);
            return {
              kind: "continue",
              continue: `Too long for mobile chat. Rewrite in under ${maxReplyChars} characters, direct and plain, no filler.`,
            };
          },
          afterRun: async (run) => {
            if (run.reason !== "answer") return undefined;
            return {
              tasks: [hookTask(DeliverReplyTask, { answerEntryId: run.answer })],
            };
          },
          onRunEnd: async (end, api) => {
            if (end.kind !== "unanswered") return;
            const state = await api.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
            const chatId = state?.chatByConversation[api.conversationId];
            if (end.reason === "aborted" || end.reason === "reset") {
              if (chatId !== undefined) {
                await options.messenger.sendPresence?.(chatId, "idle");
              }
              return;
            }
            if (chatId === undefined) return;

            const classified = classifyRunFailure(end.reason, end.detail);
            const isInteractiveChat = state?.chats[String(chatId)] === api.conversationId;

            if (!isInteractiveChat) {
              console.error(
                `[routine-failure] conv=${api.conversationId} category=${classified.category} reason=${end.reason}: ${classified.userMessage}`,
              );
              await options.messenger.sendPresence?.(chatId, "idle");
              return;
            }

            // Bounded 1-hop automatic fallback for interactive chat on quota/auth/rate-limit/no_model.
            const runKey = String(end.first ?? end.taskId);
            const alreadyTriedFallback = Boolean(state?.fallbackAttemptsByRun?.[runKey]);
            if (classified.fallbackEligible && !alreadyTriedFallback && fallbackModels.length > 0) {
              const harness = getHarness();
              const conv = await harness.conversation(api.conversationId, BACKGROUND_CONTEXT);
              const convAgent = conv ? await conv.agent(BACKGROUND_CONTEXT) : undefined;
              const currentModel = convAgent?.model ?? state?.activeModel ?? options.model;
              const nextModel = fallbackModels.find(
                (candidate) =>
                  !sameModel(candidate, currentModel) &&
                  options.models.getModel(candidate.provider, candidate.modelId) !== undefined,
              );

              if (conv && nextModel) {
                await harness.commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  if (!doc.fallbackAttemptsByRun) doc.fallbackAttemptsByRun = {};
                  const keys = Object.keys(doc.fallbackAttemptsByRun);
                  if (keys.length >= 100) {
                    for (const oldKey of keys.slice(0, keys.length - 50)) {
                      delete doc.fallbackAttemptsByRun[oldKey];
                    }
                  }
                  doc.fallbackAttemptsByRun[runKey] = true;
                  doc.activeModel = nextModel;
                }, BACKGROUND_CONTEXT);

                await conv.configure({ model: nextModel }, BACKGROUND_CONTEXT);

                // Best-effort refresh of open /config cards in this chat.
                if (options.workspaceDir && options.messenger.sendBotConfigUpdate) {
                  const latestState = await harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
                  const openCfgs = Object.values(latestState?.configCardsByMsgId ?? {}).filter(
                    (c) => c.chatId === chatId && c.snapshot.state === "open",
                  );
                  for (const cfgCard of openCfgs) {
                    const updatedSnap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
                      seq: cfgCard.snapshot.seq + 1,
                      title: cfgCard.snapshot.title,
                      notice: `Switched model to ${formatModelLabel(nextModel)}`,
                      settings: buildModelConfigSettings(nextModel),
                      commands: buildSlashCommands(),
                    });
                    await options.messenger
                      .sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap)
                      .catch(() => {});
                    await harness.commit(async (tx) => {
                      const doc = await tx.doc(BotStateDoc);
                      if (doc.configCardsByMsgId?.[String(cfgCard.msgId)]) {
                        doc.configCardsByMsgId[String(cfgCard.msgId)] = {
                          chatId,
                          msgId: cfgCard.msgId,
                          snapshot: updatedSnap,
                        };
                      }
                    }, BACKGROUND_CONTEXT);
                  }
                }

                const reasonNote =
                  classified.category === "quota"
                    ? "usage limit reached"
                    : classified.category === "auth"
                      ? "authentication failed"
                      : classified.category === "rate_limit"
                        ? "rate limit reached"
                        : "model unavailable";
                await options.messenger.sendText(
                  chatId,
                  `Switched to ${formatModelLabel(nextModel)} because ${formatModelLabel(currentModel)} failed (${reasonNote}). Retrying… (Use /model ${formatModelLabel(currentModel)} to switch back.)`,
                );
                await options.messenger.sendPresence?.(chatId, "thinking", "Retrying…", 10000);
                try {
                  await conv.submit({ type: "continue" }, BACKGROUND_CONTEXT);
                } catch {
                  // Conversation may already be busy with a newer message; activeModel is already switched.
                }
                return;
              }
            }

            const switchHint =
              modelPresets.length > 1 ? "\nUse /model to switch models." : "";
            await options.messenger.sendText(chatId, `${classified.userMessage}${switchHint}`);
            await options.messenger.sendPresence?.(chatId, "error", classified.presenceLabel, 6000);
          },
        }),
      ],
    });

    // Policy gate installed LAST so no later hook can mutate approved arguments.
    const policyGateExtension = defineExtension({
      name: "askbot.policy-gate",
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call, api, ctx) => {
            if (call.name === "ask_user") return undefined;

            const activeChatId = await resolveChatIdForConversation(api.conversationId, ctx);

            const argsObj = (call.arguments ?? {}) as Record<string, unknown>;
            const signalKey = `approval:${api.taskId}:${digestArgs(argsObj)}`;

            // Enforce global daily spend cap BEFORE the read-tool early return so
            // read-only tool loops and background routines cannot bypass MAX_DAILY_COST_USD.
            const globalUsage = await getHarness().usage(ctx);
            const globalCost = totalUsageCost(globalUsage);
            const day = utcDay(api.now());
            const docSnapForCost = await getHarness().snapshot(BotStateDoc, ctx);
            let globalBaseline = docSnapForCost?.globalDailySpendBaseline?.[day];
            if (globalBaseline === undefined) {
              await getHarness().commit(async (tx) => {
                const doc = await tx.doc(BotStateDoc);
                if (!doc.globalDailySpendBaseline) doc.globalDailySpendBaseline = {};
                if (doc.globalDailySpendBaseline[day] === undefined) {
                  doc.globalDailySpendBaseline[day] = globalCost;
                }
              }, ctx);
              globalBaseline = globalCost;
            }
            if (globalCost - globalBaseline >= maxDailyCostUsd) {
              return { block: "Daily spend limit reached" };
            }
            const isInteractiveConv =
              activeChatId !== undefined && docSnapForCost?.chats[String(activeChatId)] === api.conversationId;
            if (!isInteractiveConv && (docSnapForCost?.backgroundSpendByDay?.[day] ?? 0) >= maxBackgroundCostUsd) {
              return { block: "Daily background spend limit reached" };
            }

            // Default-deny: any tool without an explicit "read" risk requires approval.
            // Memoize the first resolved risk for this task+args so a pending or denied
            // approval can never be bypassed if dynamic risk metadata flips on resume.
            const policy = policyByTool.get(call.name);
            const resolveApprovalScope = (): { key: string; label: string } | null => {
              if (!isInteractiveConv) return null;
              if (policy?.allowAlways === false) return null;
              if (policy?.approvalScope) {
                try {
                  return policy.approvalScope(argsObj);
                } catch {
                  return null;
                }
              }
              return { key: `tool:${call.name}`, label: call.name };
            };
            const approvalScope = resolveApprovalScope();
            const computeRisk = (): "read" | "confirm" => {
              let resolved = policy?.risk ?? "confirm";
              if (policy?.resolveRisk) {
                try {
                  resolved = policy.resolveRisk(argsObj);
                } catch {
                  resolved = "confirm";
                }
              }
              if (resolved === "read") return "read";
              if (isInteractiveConv && approvalScope && approvals.has(approvalScope.key)) return "read";
              return "confirm";
            };
            const risk = await api.memo<"read" | "confirm">(
              `askbot.risk.${signalKey}`,
              computeRisk(),
              ctx,
            );
            if (risk === "read") {
              if (activeChatId !== undefined) {
                const kind = call.name.includes("search") ? "searching" : "working";
                await options.messenger.sendPresence?.(
                  activeChatId,
                  kind,
                  kind === "searching" ? "Searching…" : "Working…",
                  10000,
                );
              }
              return undefined;
            }

            const state = await api.readSignal(ApprovalSignal, signalKey, ctx);
            const until = await api.memo(`askbot.a.until.${signalKey}`, api.now() + askTimeoutMs, ctx);

            if (state === undefined) {
              const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
              if (chatId === undefined) {
                return { block: "No Delta Chat room bound to conversation" };
              }

              const docState = await getHarness().snapshot(BotStateDoc, ctx);
              if (!docState?.cards[signalKey]) {
                const formatted = policy?.formatApproval
                  ? policy.formatApproval(argsObj)
                  : {
                      prompt: `Run tool "${call.name}"?`,
                      details: JSON.stringify(argsObj, null, 2),
                    };

                const safePrompt = escapeControlAndBidi(formatted.prompt);
                const safeDetails = escapeControlAndBidi(formatted.details);

                if (codePointLength(safePrompt.trim()) > 500) {
                  return { block: "Approval prompt exceeds 500 code points" };
                }

                const rawCardTitle = escapeControlAndBidi(
                  formatted.title ?? policy?.approvalTitle ?? call.name,
                ).trim();
                const cardTitle =
                  Array.from(rawCardTitle || call.name)
                    .slice(0, 80)
                    .join("") || call.name;
                let detailsText = safeDetails;
                if (codePointLength(detailsText.trim()) > 500) {
                  // Never silently truncate approval arguments: send full details first.
                  await options.messenger.sendText(
                    chatId,
                    `Full details for "${cardTitle}":\n\n${detailsText}`,
                  );
                  detailsText = "Full details sent in the message above.";
                }

                const built = buildOpenApprovalSnapshot({
                  title: cardTitle,
                  prompt: safePrompt,
                  details: detailsText,
                  ...(approvalScope ? { allowAlwaysLabel: "Always allow" } : {}),
                });
                if (!built.ok) {
                  return { block: `Cannot build valid approval card: ${built.error}` };
                }

                const msgId = await options.messenger.sendAskCard(chatId, signalKey, built.snapshot);
                await getHarness().commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  doc.cards[signalKey] = {
                    cardId: signalKey,
                    kind: "approval",
                    chatId,
                    conversationId: api.conversationId,
                    msgId,
                    taskId: api.taskId,
                    signalKey,
                    snapshot: built.snapshot,
                    expiresAt: until,
                    closed: false,
                  };
                  doc.cardByMsgId[String(msgId)] = signalKey;
                }, ctx);
                void options.messenger.sendPresence?.(
                  chatId,
                  "waiting_for_user",
                  "Waiting for approval",
                  15000,
                );
              }

              return {
                sleep: {
                  signals: [ApprovalSignal.key(signalKey)],
                  until,
                },
              };
            }

            if (state.kind === "expired") {
              await closeCardAndEcho(signalKey, { state: "expired" }, ctx);
              return { block: "Approval expired" };
            }

            if (state.value.decision === "approve" || state.value.decision === "approve_always") {
              const docBeforeClose = await getHarness().snapshot(BotStateDoc, ctx);
              const wasOpen = Boolean(
                docBeforeClose?.cards[signalKey] && !docBeforeClose.cards[signalKey].closed,
              );
              const isAlways = state.value.decision === "approve_always" && approvalScope !== null;
              if (isAlways && approvalScope && wasOpen) {
                try {
                  approvals.grant(approvalScope.key, approvalScope.label);
                  if (options.workspaceDir && options.messenger.sendBotConfigUpdate) {
                    const cfgDoc = await getHarness().snapshot(BotStateDoc, ctx);
                    const activeModel = cfgDoc?.activeModel ?? options.model;
                    const openCfgs = Object.values(cfgDoc?.configCardsByMsgId ?? {}).filter(
                      (c) => c.snapshot.state === "open",
                    );
                    for (const cfgCard of openCfgs) {
                      const updatedSnap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
                        seq: cfgCard.snapshot.seq + 1,
                        title: cfgCard.snapshot.title,
                        notice: `Always allow enabled: ${approvalScope.label}`,
                        settings: buildModelConfigSettings(activeModel),
                        commands: buildSlashCommands(),
                      });
                      await options.messenger.sendBotConfigUpdate(cfgCard.chatId, cfgCard.msgId, updatedSnap);
                      await getHarness().commit(async (tx) => {
                        const doc = await tx.doc(BotStateDoc);
                        const existing = doc.configCardsByMsgId?.[String(cfgCard.msgId)];
                        if (existing && existing.snapshot.seq === cfgCard.snapshot.seq) {
                          doc.configCardsByMsgId![String(cfgCard.msgId)] = {
                            chatId: cfgCard.chatId,
                            msgId: cfgCard.msgId,
                            snapshot: updatedSnap,
                          };
                        }
                      }, ctx);
                    }
                  }
                } catch (err) {
                  console.error("[askbot.approvals] failed to persist always-allow grant:", err);
                }
              }
              await closeCardAndEcho(
                signalKey,
                { state: "answered", options: [isAlways ? "approve_always" : "approve"] },
                ctx,
              );
              if (activeChatId !== undefined) {
                await options.messenger.sendPresence?.(
                  activeChatId,
                  "working",
                  "Working…",
                  10000,
                );
              }
              return undefined;
            }

            if (state.value.decision === "cancelled") {
              await closeCardAndEcho(signalKey, { state: "cancelled" }, ctx);
              return { block: "Approval cancelled" };
            }

            await closeCardAndEcho(
              signalKey,
              { state: "answered", options: ["deny"] },
              ctx,
            );
            return { block: "Action denied by user" };
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(coreExtension);
    for (const mod of modules) {
      registry.install(mod.extension);
    }
    // Policy gate MUST be installed last so no module hook can mutate approved arguments.
    registry.install(policyGateExtension);

    const storage =
      options.storage ??
      (await openNodeSqliteStorage(options.sqlitePath ?? "./data/bot.sqlite"));

    const harness = await Harness.open(
      storage,
      {
        models: options.models,
        registry,
        now: options.now,
        onReport: options.onReport ?? ((report) => {
          console.error("[askbot.report]", report);
        }),
        settings: {
          toolExecution: "sequential",
        },
        identity: { attribution: null },
      },
      context,
    );
    harnessRef = harness;

    const allRegisteredTools: ToolRegistration[] = [
      ...builtInTools,
      ...options.tools.map((t) => t.tool),
      ...modules.flatMap((m) => m.extension.tools ?? []),
    ];
    const blockedToolsForAutomation = allRegisteredTools.filter((t) =>
      AUTOMATED_BLOCKED_TOOL_NAMES.has(t.name),
    );

    return new AskBotAgent(
      harness,
      options.models,
      options.messenger,
      options.model,
      modelPresets,
      fallbackModels,
      maxTurns,
      maxDailyCostUsd,
      maxBackgroundCostUsd,
      timeZone,
      nowFn,
      modules,
      policyByTool,
      toolExecutors,
      blockedToolsForAutomation,
      approvals,
      options.primaryChatId,
      options.workspaceDir,
      options.botName ?? "Minai",
      options.slashCommands ?? [],
    );
  }

  get harness(): Harness {
    return this.#harness;
  }

  resume(): void {
    this.#harness.resume();
  }

  #resolveToolRisk(toolName: string, args: Record<string, unknown>): "read" | "confirm" {
    const policy = this.#policyByTool.get(toolName);
    if (!policy) return "confirm";
    if (policy.resolveRisk) {
      try {
        return policy.resolveRisk(args) === "read" ? "read" : "confirm";
      } catch {
        return "confirm";
      }
    }
    return policy.risk === "read" ? "read" : "confirm";
  }

  async #invokeReadTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<{ ok: boolean; text: string; isError?: boolean }> {
    if (AUTOMATED_BLOCKED_TOOL_NAMES.has(toolName) || toolName === "memory_log" || toolName === "ask_user" || toolName === "set_model") {
      return { ok: false, text: `Tool "${toolName}" is not allowed as a probe`, isError: true };
    }
    if (this.#resolveToolRisk(toolName, args) !== "read") {
      return { ok: false, text: `Tool "${toolName}" is not read-only`, isError: true };
    }
    const executor = this.#toolExecutors.get(toolName);
    if (!executor) {
      return { ok: false, text: `Unknown tool "${toolName}"`, isError: true };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        executor(args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Tool probe "${toolName}" timed out`)), timeoutMs);
        }),
      ]);
      const text = (result.output ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
      return { ok: !result.isError, text, isError: Boolean(result.isError) };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #sendDirectMessage(
    chatId: number,
    text: string,
    source: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const finalText = trimVisibly(text, 900);
    await this.#messenger.sendText(chatId, finalText);
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
      const key = String(chatId);
      const list = doc.recentNotificationsByChat[key] ?? [];
      list.push({ at: this.#now(), source, text: finalText.slice(0, 300) });
      if (list.length > 5) list.splice(0, list.length - 5);
      doc.recentNotificationsByChat[key] = list;
    }, context);
    return true;
  }

  async #checkDailyBudget(
    kind: "interactive" | "background",
    context: Context,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const usage = await this.#harness.usage(context);
    const totalCost = totalUsageCost(usage);
    const day = utcDay(this.#now());
    const state = await this.#harness.snapshot(BotStateDoc, context);
    let baseline = state?.globalDailySpendBaseline?.[day];
    if (baseline === undefined) {
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        if (!doc.globalDailySpendBaseline) doc.globalDailySpendBaseline = {};
        if (doc.globalDailySpendBaseline[day] === undefined) {
          doc.globalDailySpendBaseline[day] = totalCost;
        }
      }, context);
      baseline = totalCost;
    }
    if (totalCost - baseline >= this.#maxDailyCostUsd) {
      return { allowed: false, reason: "global_cap" };
    }
    if (kind === "background" && (state?.backgroundSpendByDay?.[day] ?? 0) >= this.#maxBackgroundCostUsd) {
      return { allowed: false, reason: "background_cap" };
    }
    return { allowed: true };
  }

  async startModules(): Promise<void> {
    const runtime: BotModuleRuntime = {
      runRoutine: (params) => this.runRoutine(params),
      cleanupRoutineConversation: (routineId) => this.#cleanupRoutineConversation(routineId, BACKGROUND_CONTEXT),
      refreshOpenConfigCards: (notice) => this.#refreshAllOpenConfigCards(BACKGROUND_CONTEXT, { notice }),
      sendDirectMessage: (chatId, text, source) => this.#sendDirectMessage(chatId, text, source),
      getDefaultChatId: async () => {
        if (this.#primaryChatId !== undefined) return this.#primaryChatId;
        const state = await this.#harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        const first = state ? Number(Object.keys(state.chats)[0] ?? NaN) : NaN;
        return Number.isFinite(first) ? first : undefined;
      },
      resolveChatIdForConversation: async (conversationId) => {
        const state = await this.#harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        return state?.chatByConversation[conversationId];
      },
      resolveToolRisk: (toolName, args) => this.#resolveToolRisk(toolName, args),
      invokeReadTool: (toolName, args, timeoutMs) => this.#invokeReadTool(toolName, args, timeoutMs),
      getSchedulesState: async <T>() =>
        (await this.#harness.snapshot(SchedulesDoc, BACKGROUND_CONTEXT)) as unknown as T | undefined,
      updateSchedulesState: async <T>(mutator: (draft: T) => void) => {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(SchedulesDoc);
          mutator(doc as unknown as T);
        }, BACKGROUND_CONTEXT);
      },
      timeZone: this.#timeZone,
      maxTurns: this.#maxTurns,
    };
    for (const mod of this.#modules) {
      if (mod.start) {
        const stop = await mod.start(runtime);
        this.#stopCallbacks.push(stop);
      }
    }
    await this.syncSlashCommands().catch(() => {});
  }

  #buildSlashCommands(): BotConfigCommand[] {
    return buildAgentSlashCommands(
      this.#models,
      this.#modelPresets,
      Boolean(this.#workspaceDir && this.#messenger.sendBotConfigCard),
      Boolean(this.#messenger.republishAnchors),
      this.#extraSlashCommands,
    );
  }

  /**
   * Keeps Delta Chat `selfstatus` and any open `bot-config` cards synced with the bot's
   * current slash commands and dynamic options without sending visible chat messages.
   */
  async syncSlashCommands(
    opts?: { chatId?: number; context?: Context },
  ): Promise<void> {
    const context = opts?.context ?? BACKGROUND_CONTEXT;
    const commands = this.#buildSlashCommands();

    if (opts?.chatId === undefined && this.#messenger.setStatus) {
      const statusText = formatCommandsForStatus(commands);
      await this.#messenger.setStatus(statusText).catch(() => {});
    }

    if (!this.#workspaceDir || !this.#messenger.sendBotConfigUpdate) return;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const activeModel = state?.activeModel ?? this.#model;
    const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
      (c) =>
        c.snapshot.state === "open" &&
        (opts?.chatId === undefined || c.chatId === opts.chatId),
    );
    if (openCfgs.length === 0) return;

    const desiredCommandsJson = JSON.stringify(sanitizeBotConfigCommands(commands));

    for (const cfgCard of openCfgs) {
      const existingCommandsJson = JSON.stringify(cfgCard.snapshot.commands ?? []);
      if (existingCommandsJson === desiredCommandsJson) continue;
      const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
        seq: cfgCard.snapshot.seq + 1,
        title: cfgCard.snapshot.title,
        settings: this.#buildConfigSettings(activeModel),
        commands,
      });
      try {
        await this.#messenger.sendBotConfigUpdate(cfgCard.chatId, cfgCard.msgId, updatedSnap);
      } catch {
        // Leave stored snapshot unchanged so a later sync retries.
        continue;
      }
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const current = doc.configCardsByMsgId?.[String(cfgCard.msgId)];
        if (current && current.snapshot.seq === cfgCard.snapshot.seq) {
          doc.configCardsByMsgId[String(cfgCard.msgId)] = {
            chatId: cfgCard.chatId,
            msgId: cfgCard.msgId,
            snapshot: updatedSnap,
          };
        }
      }, context);
    }
  }

  async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    for (const stop of this.#stopCallbacks.splice(0)) {
      try {
        await stop();
      } catch {
        // Ignore module shutdown errors.
      }
    }
    await this.#harness.close(context);
  }

  async #cleanupRoutineConversation(
    routineId: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      const convId = doc.routineConversations?.[routineId];
      if (doc.routineConversations) {
        delete doc.routineConversations[routineId];
      }
      if (convId !== undefined) {
        delete doc.chatByConversation[convId];
      }
    }, context);
  }

  async runRoutine(
    params: {
      routineId: string;
      slotKey: string;
      prompt: string;
      maxTurns: number;
      chatId?: number;
      model?: ModelRef;
    },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ delivered: boolean; text: string; skippedReason?: string; failed?: boolean; error?: string }> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const chatId =
      params.chatId ??
      this.#primaryChatId ??
      (state ? Number(Object.keys(state.chats)[0] ?? NaN) : NaN);
    if (!Number.isFinite(chatId)) {
      return { delivered: false, text: "", skippedReason: "no_chat" };
    }

    const budget = await this.#checkDailyBudget("background", context);
    if (!budget.allowed) {
      return { delivered: false, text: "", skippedReason: "budget" };
    }

    if (this.#activeBackgroundRuns >= MAX_CONCURRENT_BACKGROUND_RUNS) {
      return { delivered: false, text: "", skippedReason: "concurrency" };
    }

    this.#activeBackgroundRuns += 1;
    try {
      const desiredModel = params.model ?? state?.activeModel ?? this.#model;
      const effectiveMaxTurns = Math.max(1, Math.min(params.maxTurns, this.#maxTurns));

      // Reuse a single persistent conversation per routineId to prevent SQLite leaks
      // and give routines continuity across runs. Strip schedule-mutating tools to prevent recursion.
      let convId = state?.routineConversations?.[params.routineId] as ConversationId | undefined;
      let conv = convId !== undefined ? await this.#harness.conversation(convId, context) : undefined;
      if (!conv) {
        conv = await this.#harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: desiredModel,
              maxTurns: effectiveMaxTurns,
              tools: { remove: this.#blockedToolsForAutomation },
            },
          },
          context,
        );
        convId = conv.id;
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (!doc.routineConversations) doc.routineConversations = {};
          doc.routineConversations[params.routineId] = conv!.id;
          doc.chatByConversation[conv!.id] = chatId;
        }, context);
      } else {
        await conv.configure(
          {
            model: desiredModel,
            maxTurns: effectiveMaxTurns,
            tools: { remove: this.#blockedToolsForAutomation },
          },
          context,
        );
        if (state?.chatByConversation[conv.id] !== chatId) {
          await this.#harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            doc.chatByConversation[conv!.id] = chatId;
          }, context);
        }
      }

      const usageBefore = totalUsageCost(await this.#harness.snapshot(UsageDoc, conv.id, context));
      const clock = formatClockPrefix(this.#now(), this.#timeZone);
      const sub = await conv.submit(
        {
          type: "input",
          content: `${clock} [Routine: ${params.routineId}]\n${params.prompt}`,
          requestId: params.slotKey,
        },
        context,
      );
      const settled = await sub.wait(context);
      const usageAfter = totalUsageCost(await this.#harness.snapshot(UsageDoc, conv.id, context));
      const deltaCost = Math.max(0, usageAfter - usageBefore);
      if (deltaCost > 0) {
        const day = utcDay(this.#now());
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (!doc.backgroundSpendByDay) doc.backgroundSpendByDay = {};
          doc.backgroundSpendByDay[day] = (doc.backgroundSpendByDay[day] ?? 0) + deltaCost;
        }, context);
      }

      if (settled.status !== "done" || settled.type !== "input") {
        const reason = "reason" in settled ? String(settled.reason) : settled.status;
        const detail =
          "detail" in settled && typeof settled.detail === "string" ? settled.detail : undefined;
        const isNonFailure =
          reason === "aborted" ||
          reason === "reset" ||
          reason === "interrupted" ||
          reason === "orphaned";
        return {
          delivered: false,
          text: "",
          ...(isNonFailure
            ? { skippedReason: reason }
            : { failed: true, error: detail ? `${reason}: ${detail}` : reason }),
        };
      }
      const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
      const modelMsg = entry?.model?.[0];
      const text = modelMsg?.role === "assistant" ? extractAssistantText(modelMsg) : "";
      return {
        delivered: text.length > 0 && text.trim() !== "NO_REPLY",
        text,
      };
    } finally {
      this.#activeBackgroundRuns = Math.max(0, this.#activeBackgroundRuns - 1);
    }
  }

  async getOpenCards(
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<Array<{ msgId: number; chatId: number; lastSerial: number }>> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    if (!state) return [];
    const out: Array<{ msgId: number; chatId: number; lastSerial: number }> = [];
    for (const card of Object.values(state.cards)) {
      if (card.closed) continue;
      out.push({
        msgId: card.msgId,
        chatId: card.chatId,
        lastSerial: state.lastSerialByMsgId[String(card.msgId)] ?? 0,
      });
    }
    for (const cfg of Object.values(state.configCardsByMsgId ?? {})) {
      if (cfg.snapshot.state === "closed") continue;
      out.push({
        msgId: cfg.msgId,
        chatId: cfg.chatId,
        lastSerial: state.lastSerialByMsgId[String(cfg.msgId)] ?? 0,
      });
    }
    return out;
  }

  async #getOrCreateConversation(chatId: number, context: Context): Promise<ConversationId> {
    const existing = await this.#harness.snapshot(BotStateDoc, context);
    const key = String(chatId);
    if (existing?.chats[key]) {
      return existing.chats[key] as ConversationId;
    }

    const activeModel = existing?.activeModel ?? this.#model;
    const created = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: activeModel,
          maxTurns: this.#maxTurns,
        },
      },
      context,
    );

    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      if (!doc.chats[key]) {
        doc.chats[key] = created.id;
        doc.chatByConversation[created.id] = chatId;
      }
    }, context);

    const finalState = await this.#harness.snapshot(BotStateDoc, context);
    return (finalState?.chats[key] ?? created.id) as ConversationId;
  }

  /**
   * Cancels open cards belonging to one specific conversation (never cancelling
   * unrelated routine conversations that share the same Delta Chat room).
   */
  async cancelOpenCardsForConversation(
    conversationId: ConversationId,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    if (!state) return;

    const openCards = Object.values(state.cards).filter(
      (c) => c.conversationId === conversationId && !c.closed,
    );
    for (const card of openCards) {
      if (card.kind === "approval") {
        await this.#harness.signal(
          card.taskId as TaskId,
          ApprovalSignal,
          card.signalKey,
          { decision: "cancelled" },
          context,
        );
      } else {
        await this.#harness.signal(
          card.taskId as TaskId,
          QuestionSignal,
          card.signalKey,
          { outcome: "cancelled" },
          context,
        );
      }
    }
  }

  #buildConfigSettings(activeModel: ModelRef): BotConfigSetting[] {
    const settings: BotConfigSetting[] = [];
    if (this.#modelPresets.length >= 2) {
      const optionsList = this.#modelPresets.slice(0, 8).map((p) => p.alias);
      const activePreset = this.#modelPresets.find((p) => sameModel(p, activeModel));
      const activeValue =
        activePreset && optionsList.includes(activePreset.alias)
          ? activePreset.alias
          : optionsList[0]!;
      settings.push({
        id: "model",
        label: "Model",
        kind: "select",
        value: activeValue,
        options: optionsList,
      });
    }
    settings.push(...this.#approvals.toBotConfigSettings(8 - settings.length));
    return settings;
  }

  async #refreshAllOpenConfigCards(
    context: Context,
    opts?: { notice?: string; excludeMsgId?: number },
  ): Promise<void> {
    if (!this.#workspaceDir || !this.#messenger.sendBotConfigUpdate) return;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const activeModel = state?.activeModel ?? this.#model;
    const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
      (c) => c.snapshot.state === "open" && c.msgId !== opts?.excludeMsgId,
    );
    for (const cfgCard of openCfgs) {
      const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
        seq: cfgCard.snapshot.seq + 1,
        title: cfgCard.snapshot.title,
        notice: opts?.notice,
        settings: this.#buildConfigSettings(activeModel),
        commands: this.#buildSlashCommands(),
      });
      await this.#messenger.sendBotConfigUpdate(cfgCard.chatId, cfgCard.msgId, updatedSnap);
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const existing = doc.configCardsByMsgId?.[String(cfgCard.msgId)];
        if (existing && existing.snapshot.seq === cfgCard.snapshot.seq) {
          doc.configCardsByMsgId![String(cfgCard.msgId)] = {
            chatId: cfgCard.chatId,
            msgId: cfgCard.msgId,
            snapshot: updatedSnap,
          };
        }
      }, context);
    }
  }

  #resolveModelSelection(input: string): { ref: ModelRef; label: string } | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    const byAlias = this.#modelPresets.find(
      (p) => p.alias.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byAlias) {
      if (!this.#models.getModel(byAlias.provider, byAlias.modelId)) return null;
      return {
        ref: { provider: byAlias.provider, modelId: byAlias.modelId },
        label: byAlias.alias,
      };
    }

    const parsed = parseProviderModelSpec(trimmed);
    if (parsed && this.#models.getModel(parsed.provider, parsed.modelId)) {
      const preset = this.#modelPresets.find((p) => sameModel(p, parsed));
      return {
        ref: parsed,
        label: preset ? preset.alias : `${parsed.provider}/${parsed.modelId}`,
      };
    }

    return null;
  }

  async #setActiveModel(
    chatId: number,
    nextModel: ModelRef,
    context: Context,
    opts?: { refreshConfigCards?: boolean; notice?: string },
  ): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      doc.activeModel = nextModel;
    }, context);

    const state = await this.#harness.snapshot(BotStateDoc, context);
    const convId = state?.chats[String(chatId)] as ConversationId | undefined;
    if (convId !== undefined) {
      const conv = await this.#harness.conversation(convId, context);
      if (conv) {
        await conv.configure({ model: nextModel }, context);
      }
    }

    if (opts?.refreshConfigCards && this.#workspaceDir && this.#messenger.sendBotConfigUpdate) {
      const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
        (c) => c.chatId === chatId && c.snapshot.state === "open",
      );
      for (const cfgCard of openCfgs) {
        const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
          seq: cfgCard.snapshot.seq + 1,
          title: cfgCard.snapshot.title,
          notice: opts.notice,
          settings: this.#buildConfigSettings(nextModel),
          commands: this.#buildSlashCommands(),
        });
        await this.#messenger
          .sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap)
          .catch(() => {});
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (doc.configCardsByMsgId?.[String(cfgCard.msgId)]) {
            doc.configCardsByMsgId[String(cfgCard.msgId)] = {
              chatId,
              msgId: cfgCard.msgId,
              snapshot: updatedSnap,
            };
          }
        }, context);
      }
    }
  }

  async #publishFreshConfigCard(chatId: number, context: Context): Promise<number | null> {
    if (!this.#workspaceDir || !this.#messenger.sendBotConfigCard) return null;
    const priorSnap = await this.#harness.snapshot(BotStateDoc, context);
    const activeModel = priorSnap?.activeModel ?? this.#model;
    const priorOpen = Object.values(priorSnap?.configCardsByMsgId ?? {}).filter(
      (c) => c.chatId === chatId && c.snapshot.state === "open",
    );
    for (const old of priorOpen) {
      if (this.#messenger.sendBotConfigUpdate) {
        const closed = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
          seq: old.snapshot.seq + 1,
          title: old.snapshot.title,
          state: "closed",
        });
        await this.#messenger.sendBotConfigUpdate(chatId, old.msgId, closed).catch(() => {});
      }
    }
    const snap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
      seq: 1,
      title: `${this.#botName} settings`,
      settings: this.#buildConfigSettings(activeModel),
      commands: this.#buildSlashCommands(),
    });
    const cfgMsgId = await this.#messenger.sendBotConfigCard(chatId, snap);
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      if (!doc.configCardsByMsgId) doc.configCardsByMsgId = {};
      for (const old of priorOpen) {
        delete doc.configCardsByMsgId[String(old.msgId)];
      }
      doc.configCardsByMsgId[String(cfgMsgId)] = { chatId, msgId: cfgMsgId, snapshot: snap };
    }, context);
    return cfgMsgId;
  }

  async handleIncomingText(
    chatId: number,
    msgId: number,
    text: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const trimmedRaw = text.trim();
    const trimmedCmd = trimmedRaw.toLowerCase();

    if (trimmedCmd === "/model" || trimmedCmd.startsWith("/model ")) {
      const arg = trimmedRaw.slice("/model".length).trim();
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const currentModel = state?.activeModel ?? this.#model;
      const currentPreset = this.#modelPresets.find((p) => sameModel(p, currentModel));
      const currentLabel = currentPreset
        ? `${currentPreset.alias} (${currentModel.provider}/${currentModel.modelId})`
        : `${currentModel.provider}/${currentModel.modelId}`;

      if (!arg) {
        const lines = [`Active model: ${currentLabel}`, "", "Available models:"];
        for (const p of this.#modelPresets) {
          const available = this.#models.getModel(p.provider, p.modelId) !== undefined;
          const mark = sameModel(p, currentModel) ? "*" : "-";
          const suffix = available ? "" : " (unavailable)";
          lines.push(`${mark} ${p.alias} -> ${p.provider}/${p.modelId}${suffix}`);
        }
        lines.push("", "Switch with: /model <alias|provider/modelId>");
        await this.#messenger.sendText(chatId, lines.join("\n"));
        return;
      }

      const resolved = this.#resolveModelSelection(arg);
      if (!resolved) {
        const list = this.#modelPresets.map((p) => p.alias).join(", ");
        await this.#messenger.sendText(
          chatId,
          `Unknown or unavailable model "${arg}". Available: ${list}`,
        );
        return;
      }

      await this.#setActiveModel(chatId, resolved.ref, context, {
        refreshConfigCards: true,
        notice: `Model set to ${resolved.label}`,
      });
      await this.#messenger.sendText(
        chatId,
        `Active model set to ${resolved.label} (${resolved.ref.provider}/${resolved.ref.modelId}).`,
      );
      return;
    }

    if (trimmedCmd === "/approvals" || trimmedCmd.startsWith("/approvals ")) {
      const rawArg = text.trim().slice("/approvals".length).trim();
      const lowerArg = rawArg.toLowerCase();
      if (!rawArg) {
        const entries = this.#approvals.list();
        if (entries.length === 0) {
          await this.#messenger.sendText(
            chatId,
            "No permanent always-allow permissions active. Click \"Always allow\" on an approval card to add one.",
          );
          return;
        }
        const lines = ["Always-allow permissions:", ""];
        for (const entry of entries) {
          lines.push(`- ${entry.label} (${entry.key})`);
        }
        lines.push("", "Revoke one: /approvals revoke <tool>", "Revoke all: /approvals clear");
        await this.#messenger.sendText(chatId, lines.join("\n"));
        return;
      }
      if (lowerArg === "clear") {
        try {
          const cleared = this.#approvals.clear();
          if (cleared > 0) {
            await this.#refreshAllOpenConfigCards(context, {
              notice: `Revoked ${cleared} always-allow permission(s)`,
            });
          }
          await this.#messenger.sendText(
            chatId,
            cleared > 0
              ? `Revoked all ${cleared} always-allow permission(s).`
              : "No permanent always-allow permissions to clear.",
          );
        } catch (err) {
          await this.#messenger.sendText(
            chatId,
            `Failed to save approval changes: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      if (lowerArg.startsWith("revoke ")) {
        const target = rawArg.slice("revoke ".length).trim();
        try {
          const res = this.#approvals.revoke(target);
          if (!res.ok) {
            await this.#messenger.sendText(
              chatId,
              res.reason === "ambiguous"
                ? `Multiple permissions match "${target}". Use the exact key from /approvals.`
                : `No always-allow permission matching "${target}".`,
            );
            return;
          }
          await this.#refreshAllOpenConfigCards(context, {
            notice: `Revoked always-allow: ${res.entry.label}`,
          });
          await this.#messenger.sendText(chatId, `Revoked always-allow for ${res.entry.label}.`);
        } catch (err) {
          await this.#messenger.sendText(
            chatId,
            `Failed to save approval revocation: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      await this.#messenger.sendText(
        chatId,
        "Usage: /approvals | /approvals revoke <tool> | /approvals clear",
      );
      return;
    }

    if (trimmedCmd === "/sync" || trimmedCmd === "/start") {
      const ANCHOR_RESYNC_COOLDOWN_MS = 60_000;
      if (this.#syncInFlight.has(chatId)) {
        return;
      }
      const now = this.#now();
      const lastSyncAt = this.#lastSyncAtByChat.get(chatId);
      if (lastSyncAt !== undefined && now - lastSyncAt < ANCHOR_RESYNC_COOLDOWN_MS) {
        const waitSec = Math.max(1, Math.ceil((ANCHOR_RESYNC_COOLDOWN_MS - (now - lastSyncAt)) / 1000));
        await this.#messenger.sendText(chatId, `Already synced recently. Try again in ${waitSec}s.`);
        return;
      }

      this.#syncInFlight.add(chatId);
      try {
        const restored: string[] = [];
        if (this.#messenger.republishAnchors) {
          const { avatarMsgId } = await this.#messenger.republishAnchors(chatId);
          restored.push("presence");
          if (avatarMsgId !== null) restored.push("avatar");
        }
        const cfgMsgId = await this.#publishFreshConfigCard(chatId, context);
        if (cfgMsgId !== null) restored.push("settings");

        if (restored.length === 0) {
          await this.#messenger.sendText(chatId, "No bot anchors configured to restore.");
          return;
        }
        this.#lastSyncAtByChat.set(chatId, this.#now());
        await this.#messenger.sendText(chatId, `Restored bot anchors (${restored.join(", ")}).`);
      } finally {
        this.#syncInFlight.delete(chatId);
      }
      return;
    }

    if (
      (trimmedCmd === "/config" || trimmedCmd === "/settings") &&
      this.#workspaceDir &&
      this.#messenger.sendBotConfigCard
    ) {
      // Close previous open config cards in this chat so BotStateDoc stays bounded.
      await this.#publishFreshConfigCard(chatId, context);
      return;
    }

    const conversationId = await this.#getOrCreateConversation(chatId, context);

    // Transparently ensure a live bot-config card exists once per 1:1 chat so Digues's header gear works without /config.
    if (this.#workspaceDir && this.#messenger.sendBotConfigCard && !this.#configInitInFlight.has(chatId)) {
      this.#configInitInFlight.add(chatId);
      try {
        const snapDoc = await this.#harness.snapshot(BotStateDoc, context);
        const hasOpenConfig = Object.values(snapDoc?.configCardsByMsgId ?? {}).some(
          (c) => c.chatId === chatId && c.snapshot.state === "open",
        );
        if (!hasOpenConfig) {
          const activeModel = snapDoc?.activeModel ?? this.#model;
          const cfgSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
            seq: 1,
            title: `${this.#botName} settings`,
            settings: this.#buildConfigSettings(activeModel),
            commands: this.#buildSlashCommands(),
          });
          const cfgMsgId = await this.#messenger.sendBotConfigCard(chatId, cfgSnap);
          await this.#harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            if (!doc.configCardsByMsgId) doc.configCardsByMsgId = {};
            doc.configCardsByMsgId[String(cfgMsgId)] = { chatId, msgId: cfgMsgId, snapshot: cfgSnap };
          }, context);
        } else {
          await this.syncSlashCommands({ chatId, context });
        }
      } catch {
        // Best-effort auto-publish: never block or drop the user's normal chat turn.
      } finally {
        this.#configInitInFlight.delete(chatId);
      }
    }

    const budget = await this.#checkDailyBudget("interactive", context);
    if (!budget.allowed) {
      await this.#messenger.sendText(chatId, "Daily spend limit reached.");
      return;
    }

    // Never leave the interactive conversation wedged on an unanswered card.
    await this.cancelOpenCardsForConversation(conversationId, context);

    const conv = await this.#harness.conversation(conversationId, context);
    if (!conv) return;

    // Sync persisted activeModel onto existing conversations (covers restarts and env/default changes).
    const latestState = await this.#harness.snapshot(BotStateDoc, context);
    const desiredModel = latestState?.activeModel ?? this.#model;
    const convAgent = await conv.agent(context);
    if (!sameModel(convAgent.model, desiredModel)) {
      await conv.configure({ model: desiredModel }, context);
    }

    await this.#messenger.sendPresence?.(chatId, "thinking", "Thinking…", 10000);

    const clockPrefix = formatClockPrefix(this.#now(), this.#timeZone);
    await conv.submit(
      {
        type: "input",
        content: `${clockPrefix}\n${text}`,
        requestId: `dc:${this.#messenger.accountId}:${msgId}`,
        whenBusy: "followUp",
      },
      context,
    );
  }

  async handleWebxdcUpdate(
    chatId: number,
    msgId: number,
    serial: number,
    payload: unknown,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<"delivered" | "ignored" | "duplicate" | "closed"> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    if (!state) return "ignored";

    const configCard = state.configCardsByMsgId?.[String(msgId)];
    if (configCard && configCard.chatId === chatId && configCard.snapshot.state === "open") {
      const prevSerial = state.lastSerialByMsgId[String(msgId)] ?? 0;
      if (serial <= prevSerial) return "ignored";

      const action = parseIncomingBotConfigAction(payload, configCard.snapshot);
      if (!action || !this.#workspaceDir || !this.#messenger.sendBotConfigUpdate) {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
            doc.lastSerialByMsgId[String(msgId)] = serial;
          }
        }, context);
        return "ignored";
      }

      const workspaceDir = this.#workspaceDir;
      const currentActiveModel = state.activeModel ?? this.#model;
      const nextSnap = await applyBotConfigAction(workspaceDir, configCard.snapshot, action, {
        getSettings: () => this.#buildConfigSettings(currentActiveModel),
        getCommands: () => this.#buildSlashCommands(),
        onToggleRoutine: async (routineId, enabled) => {
          if (!enabled) return;
          await this.#harness.commit(async (tx) => {
            const sched = await tx.doc(SchedulesDoc);
            const cur = sched.routines[routineId];
            if (cur) {
              cur.failStreak = 0;
              cur.lastError = undefined;
            }
          }, context);
        },
        onRunRoutine: async (routineId) => {
          const r = loadRoutines(`${workspaceDir}/routines`).find((item) => item.id === routineId);
          if (!r) return;
          void this.runRoutine({
            routineId: r.id,
            slotKey: `routine:${r.id}:manual:${this.#now()}`,
            prompt: r.prompt,
            maxTurns: r.maxTurns,
          }).catch(() => {});
        },
        onDeleteRoutine: async (routineId) => {
          await this.#harness.commit(async (tx) => {
            const sched = await tx.doc(SchedulesDoc);
            delete sched.routines[routineId];
            const doc = await tx.doc(BotStateDoc);
            const convId = doc.routineConversations?.[routineId];
            if (doc.routineConversations) {
              delete doc.routineConversations[routineId];
            }
            if (convId !== undefined) {
              delete doc.chatByConversation[convId];
            }
          }, context);
          const label = configCard.snapshot.routines.find((r) => r.id === routineId)?.label ?? routineId;
          await this.#refreshAllOpenConfigCards(context, {
            notice: `Deleted ${label}`,
            excludeMsgId: msgId,
          }).catch(() => {});
        },
        onSetSetting: async (id, value) => {
          if (id === "model" && typeof value === "string") {
            const resolved = this.#resolveModelSelection(value);
            if (!resolved) {
              return {
                notice: `Model "${value}" is unavailable.`,
                settings: this.#buildConfigSettings(currentActiveModel),
              };
            }
            await this.#setActiveModel(chatId, resolved.ref, context);
            return {
              notice: `Model set to ${resolved.label}`,
              settings: this.#buildConfigSettings(resolved.ref),
            };
          }
          if (isAlwaysAllowSettingId(id)) {
            if (value === true) {
              return {
                notice: "Permissions can only be granted from an approval card.",
                settings: this.#buildConfigSettings(currentActiveModel),
              };
            }
            if (value === false) {
              try {
                const revoked = this.#approvals.revokeBySettingId(id);
                if (revoked) {
                  await this.#refreshAllOpenConfigCards(context, {
                    notice: `Revoked always-allow: ${revoked.label}`,
                    excludeMsgId: msgId,
                  });
                }
                return {
                  notice: revoked
                    ? `Revoked always-allow: ${revoked.label}`
                    : "Permission already revoked.",
                  settings: this.#buildConfigSettings(currentActiveModel),
                };
              } catch (err) {
                return {
                  notice: `Failed to save revocation: ${err instanceof Error ? err.message : String(err)}`,
                  settings: this.#buildConfigSettings(currentActiveModel),
                };
              }
            }
          }
          return undefined;
        },
      });
      await this.#messenger.sendBotConfigUpdate(chatId, msgId, nextSnap);
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        if (doc.configCardsByMsgId?.[String(msgId)]) {
          doc.configCardsByMsgId[String(msgId)] = { chatId, msgId, snapshot: nextSnap };
        }
        if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
          doc.lastSerialByMsgId[String(msgId)] = serial;
        }
      }, context);
      return "delivered";
    }

    const cardId = state.cardByMsgId[String(msgId)];
    if (!cardId) return "ignored";

    const card = state.cards[cardId];
    if (!card || card.chatId !== chatId || card.closed) return "ignored";

    const prevSerial = state.lastSerialByMsgId[String(msgId)] ?? 0;
    if (serial <= prevSerial) return "ignored";

    const commitSerial = async (): Promise<void> => {
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
          doc.lastSerialByMsgId[String(msgId)] = serial;
        }
      }, context);
    };

    // Strictly validate against the bot's own stored open snapshot (ignores peer-injected snapshots).
    const action = parseIncomingAction(payload, card.snapshot);
    if (!action) {
      await commitSerial();
      return "ignored";
    }

    let signalResult;
    if (card.kind === "approval") {
      const chosen = action.action === "answer" ? action.options?.[0] : undefined;
      const decision: "approve" | "approve_always" | "deny" | "cancelled" =
        action.action === "dismiss"
          ? "cancelled"
          : chosen === "approve_always"
            ? "approve_always"
            : chosen === "approve"
              ? "approve"
              : "deny";

      signalResult = await this.#harness.signal(
        card.taskId as TaskId,
        ApprovalSignal,
        card.signalKey,
        { decision },
        context,
      );
    } else {
      const signalPayload: {
        outcome: "answered" | "cancelled";
        options?: string[];
        text?: string;
        answers?: Array<{ id: string; options?: string[]; text?: string }>;
      } =
        action.action === "dismiss"
          ? { outcome: "cancelled" }
          : { outcome: "answered" };
      if (action.action === "answer") {
        if (Array.isArray(action.answers)) {
          signalPayload.answers = action.answers.map((a) => {
            const entry: { id: string; options?: string[]; text?: string } = { id: a.id };
            if (a.options.length > 0) entry.options = a.options;
            if (a.text !== undefined) entry.text = a.text;
            return entry;
          });
        } else {
          if (action.options && action.options.length > 0) signalPayload.options = action.options;
          if (action.text !== undefined) signalPayload.text = action.text;
        }
      }
      signalResult = await this.#harness.signal(
        card.taskId as TaskId,
        QuestionSignal,
        card.signalKey,
        signalPayload,
        context,
      );
    }

    if (signalResult === "delivered") {
      await commitSerial();
      return "delivered";
    }
    if (signalResult === "duplicate") {
      await commitSerial();
      return "duplicate";
    }

    // Task already closed/expired: echo terminal expired snapshot BEFORE marking closed so a send failure can retry.
    const terminal = buildTerminalSnapshot(card.snapshot, { state: "expired" });
    await this.#messenger.sendAskUpdate(card.chatId, card.msgId, terminal, false);
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      const current = doc.cards[cardId];
      if (current && !current.closed) {
        const cloned = JSON.parse(JSON.stringify(current)) as StoredCard;
        doc.cards[cardId] = { ...cloned, closed: true };
      }
      if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
        doc.lastSerialByMsgId[String(msgId)] = serial;
      }
    }, context);
    return "closed";
  }
}
