import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./auth.ts";
import { isSensitiveLocalPath, SecretManager } from "./secrets.ts";
import { buildTerminalSecretSnapshot, type SecretSnapshot } from "agent-chat-controls";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { FormManager } from "./form.ts";
import { isSymlinkPath } from "./modules/identity.ts";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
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
  AgentDoc,
  AssistantEntry,
  configure,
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
  LiveDoc,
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
import { arr, bool, lit, map, num, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { AlwaysAllowStore, isAlwaysAllowSettingId } from "./approvals.ts";
import {
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  isIncomingTaskStopAction,
  TERMINAL_TASK_STATES,
  type AssistantTaskState,
} from "./assistant-task.ts";
import {
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildTerminalSnapshot,
  codePointLength,
  escapeControlAndBidi,
  formatApprovalArgs,
  parseIncomingAction,
  type AskBatchAnswer,
  type AskSnapshot,
  type TerminalOutcome,
} from "./ask.ts";
import {
  applyBotConfigAction,
  buildWorkspaceConfigSnapshot,
  parseIncomingBotConfigAction,
  sanitizeBotConfigCommands,
  type BotConfigCommand,
  type BotConfigPermission,
  type BotConfigSetting,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import {
  classifyToolCategory,
  createTaskNarrator,
  initialTaskPhrases,
  type NarratorToolCategory,
  type TaskNarrator,
} from "./narrator.ts";
import {
  formatBotDiagnostics,
  summarizeBackgroundTaskDeliveredMedia,
  summarizeBackgroundTaskDiagnostics,
} from "./diagnostics.ts";
import { normalizeChatTypography, stylePrefersNoTrailingPeriods } from "./typography.ts";
import {
  detectLocaleFromText,
  formatPermissionLabel,
  friendlyToolLabel,
  getSystemMessages,
  parseBotLocale,
  type BotLocale,
} from "./i18n.ts";
import {
  computeNextRoutineAt,
  createEmptySchedulesState,
  isValidTimeZone,
  loadRoutines,
  type RoutineRuntimeState,
  type SchedulesState,
} from "./modules/routines.ts";
import type {
  BotMessenger,
  IncomingMessage,
  PendingGroupGuest,
} from "./deltachat.ts";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  buildImageMarker,
  expandImagesInMessages,
  formatBytes,
  formatDurationMs,
  pruneInboxDir,
  stageIncomingFile,
} from "./media.ts";
import { parseVoiceReplyMode, type SpeechClient, type VoiceReplyMode } from "./speech.ts";
import type { BotModule, BotModuleRuntime } from "./modules/types.ts";
import { commitWorkspaceChange } from "./modules/workspace-git.ts";
import type { RegisteredBotTool, ToolPolicyMeta, ToolRisk } from "./tools.ts";

export const CONFIRM_TOOL_DESCRIPTION_HINT =
  "Call directly to propose this action; an approval card opens automatically before anything runs. Never ask for permission first.";
export const CONDITIONAL_CONFIRM_TOOL_DESCRIPTION_HINT =
  "Call directly; if confirmation is needed, an approval card opens automatically before anything runs. Never ask for permission first.";
const INTERACTIVE_THINKING_LEVEL = "low" as const;
const ROUTINE_THINKING_LEVEL = "low" as const;

export function annotateConfirmToolDescription<T extends ToolRegistration>(
  tool: T,
  policy: ToolPolicyMeta | undefined,
): T {
  if (!policy || (policy.risk !== "confirm" && !policy.resolveRisk)) {
    return tool;
  }
  const hint = policy.resolveRisk
    ? CONDITIONAL_CONFIRM_TOOL_DESCRIPTION_HINT
    : CONFIRM_TOOL_DESCRIPTION_HINT;
  const base = tool.description.trim();
  if (base.includes(hint)) return tool;
  const sep = base.length === 0 ? "" : /[.!?]$/.test(base) ? " " : ". ";
  return {
    ...tool,
    description: `${base}${sep}${hint}`,
  };
}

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

export type StoredBackgroundTask = {
  readonly taskId: string;
  readonly chatId: number;
  readonly msgId?: number;
  readonly childConversationId?: number;
  readonly kind: "image" | "local" | "t3";
  readonly title: string;
  readonly state: AssistantTaskState;
  readonly seq: number;
  readonly createdAt: number;
  readonly resultSummary?: string;
};

export type RecentNotification = {
  readonly at: number;
  readonly source: string;
  readonly text: string;
};

export type ModelCooldownScope = "provider" | "model";

export type ModelCooldown = {
  readonly until: number;
  readonly category: RunFailureCategory;
  readonly failedAt: number;
  readonly strikes: number;
  readonly scope: ModelCooldownScope;
};

export type BotState = {
  primaryChatId?: number;
  chats: Record<string, number>;
  chatByConversation: Record<string, number>;
  cards: Record<string, StoredCard>;
  cardByMsgId: Record<string, string>;
  guestApprovalCards?: Record<
    string,
    {
      msgId: number;
      chatId: number;
      guestChatId: number;
      guestAddr: string;
      guestName: string;
      guestChatName: string;
      snapshot: AskSnapshot;
    }
  >;
  secretCards?: Record<
    string,
    {
      cardId: string;
      chatId: number;
      msgId: number;
      taskId?: string;
      conversationId?: number;
      snapshot: SecretSnapshot;
    }
  >;
  configCardsByMsgId: Record<string, StoredConfigCard>;
  tasksById?: Record<string, StoredBackgroundTask>;
  taskByMsgId?: Record<string, string>;
  interactiveTaskConversations?: Record<string, boolean>;
  taintedConversations?: Record<string, boolean>;
  lastSerialByMsgId: Record<string, number>;
  deliveredAnswers: Record<string, boolean>;
  deliveredAnswerBubbles?: Record<string, number>;
  dailySpendBaseline: Record<string, number>;
  globalDailySpendBaseline?: Record<string, number>;
  backgroundSpendByDay?: Record<string, number>;
  routineConversations?: Record<string, number>;
  recentNotificationsByChat?: Record<string, RecentNotification[]>;
  activeModel?: ModelRef;
  voiceReplies?: VoiceReplyMode;
  modelCooldowns?: Record<string, ModelCooldown>;
  fallbackAttemptsByRun?: Record<string, boolean>;
  routineErrorNoticeByDay?: Record<string, boolean>;
  lastCapabilities?: {
    rulesHash: string;
    toolNames: string[];
  };
  pendingCapabilityNoticeByChat?: Record<string, string>;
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
    tasksById: {},
    taskByMsgId: {},
    interactiveTaskConversations: {},
    lastSerialByMsgId: {},
    deliveredAnswers: {},
    dailySpendBaseline: {},
    globalDailySpendBaseline: {},
    backgroundSpendByDay: {},
    routineConversations: {},
    recentNotificationsByChat: {},
    modelCooldowns: {},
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
  "send_voice",
  "bash",
  "cancel_schedule",
  "open_bot_config",
  "update_workspace_doc",
  "update_style",
  "set_model",
  "set_bot_name",
  "topic_create",
  "topic_update",
  "topic_archive",
  "spawn_task",
  "task_status",
  "task_steer",
  "task_stop",
]);

const MAX_VOICE_DURATION_MS = 10 * 60 * 1000;
const MAX_AUDIO_DURATION_MS = 15 * 60 * 1000;
const MAX_IMAGE_BURST_ITEMS = 8;

const AUTO_COMPACT_INSTRUCTIONS =
  "Preserve durable user facts, personal preferences, active projects, open tasks, and unresolved caveats. Preserve exact full names, second surnames, handles, emails, URLs, and IDs verbatim without normalizing or merging namesakes. Do not preserve obsolete tool-routing workarounds or tool availability notes that belong to live system rules.";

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

const SecretSignal = defineSignal({
  name: "askbot.secret",
  version: 1,
  schema: obj({
    outcome: union([lit("received"), lit("cancelled"), lit("expired")]),
    ref: opt(str()),
    fieldIds: opt(arr(str())),
    allowedHosts: opt(arr(str())),
    expiresAt: opt(num()),
    vaultName: opt(str()),
  }),
});

const FormSignal = defineSignal({
  name: "askbot.form",
  version: 1,
  schema: obj({
    outcome: union([lit("submitted"), lit("cancelled"), lit("expired")]),
    valuesJson: opt(str()),
  }),
});

const AskFormFieldSchema = obj({
  id: str({ description: "1-32 ASCII chars [A-Za-z0-9_-]" }),
  kind: union([lit("text"), lit("number"), lit("toggle"), lit("choice"), lit("date")]),
  label: str({ description: "Field label (1-60 chars)" }),
  hint: opt(str()),
  required: opt(bool()),
  multiline: opt(bool()),
  maxLength: opt(num()),
  inputHint: opt(union([lit("email"), lit("url"), lit("phone")])),
  min: opt(union([num(), str()])),
  max: opt(union([num(), str()])),
  step: opt(num()),
  options: opt(arr(obj({ id: str(), label: str(), description: opt(str()) }))),
  selection: opt(union([lit("single"), lit("multiple")])),
  withTime: opt(bool()),
});

const AskFormParams = obj({
  title: opt(str({ description: "Short form title (1-80 chars)" })),
  prompt: opt(str({ description: "Optional description (1-500 chars)" })),
  submitLabel: opt(str({ description: "Optional submit button label (1-30 chars)" })),
  timeoutSeconds: opt(num({ description: "Optional timeout in seconds (30..86400)" })),
  fields: arr(AskFormFieldSchema, { minItems: 1, maxItems: 6 }),
});

const RequestSecretFieldSchema = obj({
  id: str({ description: "1-32 ASCII chars [A-Za-z0-9_-] (e.g. 'email', 'password', 'token')" }),
  label: str({ description: "Field label (1-60 chars)" }),
  kind: opt(union([lit("secret"), lit("text")])),
  placeholder: opt(str({ description: "Optional placeholder (1-60 chars)" })),
  optional: opt(bool()),
  autocomplete: opt(union([lit("off"), lit("username"), lit("password"), lit("one-time-code")])),
});

const RequestSecretParams = obj({
  title: opt(str({ description: "Short card title (1-80 chars)" })),
  prompt: str({ description: "Why this secret is needed (1-500 chars)" }),
  url: opt(str({ description: "Optional http(s) sign-in or token creation URL" })),
  allowedHosts: opt(
    arr(str(), {
      minItems: 1,
      maxItems: 8,
      description:
        "Hostnames or origins where this secret may be used (e.g. ['api.github.com'] or ['https://staging.example.org']). Shown on the card so the user approves the destination.",
    }),
  ),
  retention: opt(
    union([lit("ephemeral"), lit("task"), lit("vault")], {
      description:
        "'ephemeral' (default, cleared after TTL), 'task' (cleared when task finishes), or 'vault' (persist in encrypted vault / 1Password)",
    }),
  ),
  vaultName: opt(str({ description: "Short identifier when retention is 'vault' (e.g. 'github-token')" })),
  ttlSeconds: opt(num({ description: "Optional TTL in seconds for in-memory handles (60..86400)" })),
  fields: arr(RequestSecretFieldSchema, {
    minItems: 1,
    maxItems: 8,
    description: "1 to 8 single-line fields; use kind: 'text' for usernames/emails and 'secret' for passwords/tokens",
  }),
});

const CredentialAvailableParams = obj({
  name: str({ description: "Named credential or secret:// reference to check" }),
  host: opt(str({ description: "Optional destination hostname or origin to check binding against" })),
});

const HttpRequestParams = obj({
  url: str({ description: "Target URL (must be https:// when referencing any {{secret:...}} placeholder)" }),
  method: opt(union([lit("GET"), lit("POST"), lit("PUT"), lit("PATCH"), lit("DELETE"), lit("HEAD")])),
  headers: opt(map(str(), { description: "HTTP headers; may contain {{secret:<refOrVaultName>.<field>}}" })),
  body: opt(str({ description: "Optional request body; may contain {{secret:<refOrVaultName>.<field>}}" })),
  timeoutMs: opt(num({ description: "Optional timeout in ms (1000..60000, default 15000)" })),
});

const BrowserFillSecretParams = obj({
  server: str({ description: "Browser MCP server name (e.g. 'chrome-devtools')" }),
  secretRef: str({ description: "Opaque secret:// ref or vault entry name" }),
  field: str({ description: "Field id inside the secret (e.g. 'password', 'email', 'otp')" }),
  uid: str({ description: "Target input element uid from browser snapshot" }),
  expectedOrigin: str({ description: "Exact https:// origin (scheme + host + optional port) that must match the active page and secret allowedHosts" }),
});

const BashWithSecretParams = obj({
  command: str({ description: "Shell command to run (reads secrets from injected env vars or stdin, never echoes them)" }),
  envSecrets: opt(
    map(str(), {
      description: "Map of ENV_VAR_NAME -> '<refOrVaultName>.<field>' injected only into the child process env",
    }),
  ),
  stdinSecret: opt(str({ description: "Optional '<refOrVaultName>.<field>' piped directly to the command's stdin" })),
  timeoutSeconds: opt(num({ description: "Optional timeout in seconds (1..120, default 30)" })),
});

const SecretDeleteParams = obj({
  name: str({ description: "Vault entry name to delete" }),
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
  details: opt(str({ description: "Optional extra context (1-4000 chars)" })),
  selection: opt(union([lit("single"), lit("multiple")])),
  options: arr(AskUserOptionSchema, { description: "2 to 8 options" }),
  allowFreeText: opt(bool({ description: "Allow custom text reply (max 200 chars in batch)" })),
});

const AskUserParams = obj({
  title: opt(str({ description: "Short card title (1-80 chars)" })),
  summary: opt(
    str({
      description:
        "Optional formatted summary/report to send as clean chat bubbles right above the card (great for reviews so you don't need to mix long prose with a tool call)",
    }),
  ),
  prompt: opt(str({ description: "Question for single-question card (omit when using questions[])" })),
  details: opt(str({ description: "Optional extra context for single-question card" })),
  selection: opt(union([lit("single"), lit("multiple")])),
  options: opt(arr(AskUserOptionSchema, { description: "2 to 8 options for single-question card" })),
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

function truncatePreservingTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tailBudget = Math.min(320, Math.floor(maxChars * 0.25));
  const sep = "\n...\n";
  const headBudget = Math.max(0, maxChars - tailBudget - sep.length);
  return `${text.slice(0, headBudget).trimEnd()}${sep}${text.slice(-tailBudget).trimStart()}`;
}

function extractLatestUserText(messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    let raw = "";
    if (typeof msg.content === "string") {
      raw = msg.content;
    } else if (Array.isArray(msg.content)) {
      raw = msg.content
        .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
        .map((b) => b.text)
        .join("\n");
    }
    const cleaned = raw.replace(/\n*<chat_context>[\s\S]*?<\/chat_context>\s*$/g, "").trim();
    if (cleaned) return cleaned.slice(0, 1_200);
  }
  return undefined;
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

export const DEFAULT_MAX_REPLY_BUBBLES = 5;
export const DEFAULT_REPLY_BUBBLE_DELAY_MS = 1_500;

export function sleepWithContext(ms: number, ctx: Context): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const signal = ctx.abortSignal;
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const LIST_ITEM_RE = /^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+/;
const HEADING_LINE_RE = /^[ \t]{0,3}#{1,6}[ \t]+\S/;
const BOLD_SECTION_RE = /^[ \t]*(?:\d+[.)][ \t]+)?\*\*[^*\n]{1,80}\*\*:?[ \t]*$/;
const LABEL_HEADER_RE = /^[ \t]*[^:\n]{2,48}:[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const DEFAULT_MAX_REPORT_CHARS = 4_000;
const MAX_HTTP_INLINE_CHARS = 48_000;
const MAX_BASH_SECRET_INLINE_CHARS = 32_000;

function formatTextForPagedFile(text: string): string {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Not valid JSON; keep raw text as-is.
    }
  }
  return text;
}

function saveWorkspaceTmpOutput(
  workspaceDir: string | undefined,
  prefix: string,
  text: string,
): string | undefined {
  if (!workspaceDir) return undefined;
  try {
    const tmpDir = resolve(workspaceDir, ".tmp");
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    pruneInboxDir(tmpDir);
    const formatted = formatTextForPagedFile(text);
    const digest = createHash("sha256").update(formatted).digest("hex").slice(0, 10);
    const absPath = join(tmpDir, `${prefix}-${Date.now()}-${digest}.txt`);
    writeFileSync(absPath, formatted, { encoding: "utf8", mode: 0o600 });
    return absPath;
  } catch {
    return undefined;
  }
}

const SOFT_OFFER_QUESTION_RE =
  /(?:anything else|something else|help (?:you )?with anything|res més|alguna cosa més|t'ajudo amb|algo más|necesitas algo|en què et puc ajudar|en qué te puedo ayudar)\s*\??$/i;

export function endsWithActionQuestion(text: string): boolean {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  const last = lines[lines.length - 1]!.replace(/["')\]*`]+$/g, "").trim();
  if (!last.endsWith("?")) return false;
  if (SOFT_OFFER_QUESTION_RE.test(last)) return false;
  return true;
}

export function isStructuredReport(text: string): boolean {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let sectionHeaders = 0;
  let listItems = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (HEADING_LINE_RE.test(line) || BOLD_SECTION_RE.test(line)) {
      sectionHeaders += 1;
      continue;
    }
    if (LIST_ITEM_RE.test(line)) {
      listItems += 1;
      continue;
    }
    if (LABEL_HEADER_RE.test(line)) {
      const next = lines[i + 1] ?? "";
      if (LIST_ITEM_RE.test(next)) {
        sectionHeaders += 1;
      }
    }
  }
  return sectionHeaders >= 2 || (sectionHeaders >= 1 && listItems >= 3);
}

export function splitReplyParagraphs(
  text: string,
  maxBubbles = DEFAULT_MAX_REPLY_BUBBLES,
): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawBlocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    const joined = current.join("\n").trimEnd();
    const chunk = INDENTED_CODE_RE.test(joined) ? joined : joined.trimStart();
    if (chunk.trim().length > 0) {
      rawBlocks.push(chunk);
    }
    current = [];
  };

  for (const line of lines) {
    if (fenceChar === null) {
      if (line.trim().length === 0) {
        flush();
        continue;
      }
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const char = marker[0] as "`" | "~";
        if (char === "~" || !line.slice(openMatch[0].length).includes("`")) {
          fenceChar = char;
          fenceLen = marker.length;
        }
      }
      current.push(line);
    } else {
      current.push(line);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  flush();

  const merged: string[] = [];
  for (const block of rawBlocks) {
    if (merged.length > 0) {
      const prev = merged[merged.length - 1]!;
      const blockFirstLine = block.slice(0, block.indexOf("\n") === -1 ? block.length : block.indexOf("\n"));
      const prevIsHeadingOnly =
        !prev.includes("\n") &&
        (HEADING_LINE_RE.test(prev) ||
          BOLD_SECTION_RE.test(prev) ||
          (LABEL_HEADER_RE.test(prev) &&
            (LIST_ITEM_RE.test(blockFirstLine) || blockFirstLine.trimStart().startsWith("|"))));
      const prevLastLine = prev.slice(prev.lastIndexOf("\n") + 1);
      const isLooseListContinuation =
        !BOLD_SECTION_RE.test(blockFirstLine) &&
        LIST_ITEM_RE.test(block) &&
        (LIST_ITEM_RE.test(prevLastLine) || LIST_ITEM_RE.test(prev));
      const isIndentedCodeContinuation =
        INDENTED_CODE_RE.test(prev) && INDENTED_CODE_RE.test(block);
      if (prevIsHeadingOnly || isLooseListContinuation || isIndentedCodeContinuation) {
        merged[merged.length - 1] = `${prev}\n\n${block}`;
        continue;
      }
    }
    merged.push(block);
  }

  const limit = Math.max(1, Math.floor(maxBubbles));
  if (merged.length <= limit) return merged;
  return [
    ...merged.slice(0, limit - 1),
    merged.slice(limit - 1).join("\n\n"),
  ];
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
  locale: BotLocale = "en",
): RunFailureClassification {
  const msgs = getSystemMessages(locale);

  if (reason === "turn_limit") {
    return {
      category: "turn_limit",
      userMessage: msgs.errorTurnLimit,
      presenceLabel: msgs.presencePaused,
      fallbackEligible: false,
    };
  }

  if (reason === "no_model") {
    return {
      category: "no_model",
      userMessage: msgs.errorNoModel,
      presenceLabel: msgs.presenceUnavailable,
      fallbackEligible: true,
    };
  }

  if (reason === "model_error") {
    const raw = detail ?? "";
    const stub = makeErrorAssistantStub(raw);

    if (raw && isContextOverflow(stub)) {
      return {
        category: "context_overflow",
        userMessage: msgs.errorContextOverflow,
        presenceLabel: msgs.presenceTooLong,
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
        userMessage: msgs.errorQuota,
        presenceLabel: msgs.presenceLimitReached,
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
        userMessage: msgs.errorAuth,
        presenceLabel: msgs.presenceConnectionIssue,
        fallbackEligible: true,
      };
    }

    if (/\b429\b|rate.?limit|too many requests/i.test(raw)) {
      return {
        category: "rate_limit",
        userMessage: msgs.errorRateLimit,
        presenceLabel: msgs.presenceBusy,
        fallbackEligible: true,
      };
    }

    if (raw && isRetryableAssistantError(stub)) {
      return {
        category: "transient",
        userMessage: msgs.errorTransient,
        presenceLabel: msgs.presenceHiccup,
        fallbackEligible: false,
      };
    }

    return {
      category: "other",
      userMessage: msgs.errorOther,
      presenceLabel: msgs.presenceCouldNotFinish,
      fallbackEligible: false,
    };
  }

  return {
    category: "other",
    userMessage: msgs.errorOther,
    presenceLabel: msgs.presenceCouldNotFinish,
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

export function parseModelRef(
  raw: string | undefined,
  presets: readonly ModelPreset[],
): ModelRef | undefined {
  const token = raw?.trim();
  if (!token) return undefined;
  const byAlias = presets.find((p) => p.alias.toLowerCase() === token.toLowerCase());
  if (byAlias) {
    return { provider: byAlias.provider, modelId: byAlias.modelId };
  }
  return parseProviderModelSpec(token) ?? undefined;
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (!a || !b) return false;
  return a.provider === b.provider && a.modelId === b.modelId;
}

const MIN_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const DEFAULT_COOLDOWN_MS: Partial<Record<RunFailureCategory, number>> = {
  rate_limit: 2 * 60_000,
  quota: 30 * 60_000,
  auth: 15 * 60_000,
  no_model: 5 * 60_000,
};

function providerCooldownKey(provider: string): string {
  return `provider:${provider}`;
}

function modelCooldownKey(ref: ModelRef): string {
  return `model:${ref.provider}/${ref.modelId}`;
}

function cooldownScopeForCategory(category: RunFailureCategory): ModelCooldownScope {
  return category === "quota" || category === "auth" ? "provider" : "model";
}

function cooldownKeyForFailure(ref: ModelRef, category: RunFailureCategory): string {
  return cooldownScopeForCategory(category) === "provider"
    ? providerCooldownKey(ref.provider)
    : modelCooldownKey(ref);
}

function clampCooldownMs(ms: number): number {
  return Math.max(MIN_COOLDOWN_MS, Math.min(MAX_COOLDOWN_MS, Math.round(ms)));
}

function unitToMs(unit: string | undefined): number {
  const u = (unit ?? "s").toLowerCase();
  if (u === "ms") return 1;
  if (u.startsWith("h")) return 3_600_000;
  if (u.startsWith("m")) return 60_000;
  return 1_000;
}

export function parseRetryAfterMs(detail: string | undefined, nowMs: number): number | null {
  if (!detail) return null;

  const retryHeader = detail.match(
    /retry[- ]after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?\b/i,
  );
  if (retryHeader) {
    const val = Number(retryHeader[1]);
    if (Number.isFinite(val) && val > 0) {
      return clampCooldownMs(val * unitToMs(retryHeader[2]));
    }
  }

  const isoMatch = detail.match(
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/,
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]!);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return clampCooldownMs(parsed - nowMs);
    }
  }

  const relPhrase = detail.match(
    /(?:resets?|try again|available|wait|after|in)\s+(?:in\s+)?((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i,
  );
  if (relPhrase) {
    let totalMs = 0;
    const partRe = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = partRe.exec(relPhrase[1]!)) !== null) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        totalMs += val * unitToMs(m[2]);
      }
    }
    if (totalMs > 0) {
      return clampCooldownMs(totalMs);
    }
  }

  return null;
}

export function computeModelCooldown(
  category: RunFailureCategory,
  detail: string | undefined,
  nowMs: number,
  prior?: ModelCooldown,
): ModelCooldown {
  const strikes = (prior?.strikes ?? 0) + 1;
  const parsedMs = parseRetryAfterMs(detail, nowMs);
  const baseMs = DEFAULT_COOLDOWN_MS[category] ?? 5 * 60_000;
  const durationMs =
    parsedMs !== null
      ? parsedMs
      : Math.min(MAX_COOLDOWN_MS, baseMs * 2 ** Math.min(strikes - 1, 10));
  return {
    until: nowMs + durationMs,
    category,
    failedAt: nowMs,
    strikes,
    scope: cooldownScopeForCategory(category),
  };
}

export function getActiveCooldown(
  ref: ModelRef,
  cooldowns: Readonly<Record<string, ModelCooldown>> | undefined,
  nowMs: number,
): ModelCooldown | undefined {
  if (!cooldowns) return undefined;
  const prov = cooldowns[providerCooldownKey(ref.provider)];
  const mod = cooldowns[modelCooldownKey(ref)];
  const activeProv = prov && prov.until > nowMs ? prov : undefined;
  const activeMod = mod && mod.until > nowMs ? mod : undefined;
  if (activeProv && activeMod) {
    return activeProv.until >= activeMod.until ? activeProv : activeMod;
  }
  return activeProv ?? activeMod;
}

function clearCooldownsForModel(
  cooldowns: Record<string, ModelCooldown> | undefined,
  ref: ModelRef,
): void {
  if (!cooldowns) return;
  delete cooldowns[modelCooldownKey(ref)];
  delete cooldowns[providerCooldownKey(ref.provider)];
}

export function buildPreferenceChain(
  preferred: ModelRef,
  fallbackModels: readonly ModelRef[],
  models: Models,
): ModelRef[] {
  if (fallbackModels.length === 0) {
    return [preferred];
  }
  const chain: ModelRef[] = [];
  const seen = new Set<string>();
  for (const candidate of [preferred, ...fallbackModels]) {
    const key = `${candidate.provider}/${candidate.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (models.getModel(candidate.provider, candidate.modelId) !== undefined) {
      chain.push(candidate);
    }
  }
  return chain.length > 0 ? chain : [preferred];
}

export interface ModelSelectionResult {
  readonly model: ModelRef | undefined;
  readonly allInCooldown: boolean;
  readonly earliestUntil?: number;
}

export function selectEffectiveModel(params: {
  readonly preferred: ModelRef;
  readonly fallbackModels: readonly ModelRef[];
  readonly models: Models;
  readonly cooldowns?: Readonly<Record<string, ModelCooldown>>;
  readonly nowMs: number;
  readonly allowAllCoolingFallback: boolean;
  readonly exclude?: ModelRef;
}): ModelSelectionResult {
  const chain = buildPreferenceChain(params.preferred, params.fallbackModels, params.models);
  let earliestUntil: number | undefined;
  let soonestModel: ModelRef | undefined;

  for (const candidate of chain) {
    if (sameModel(candidate, params.exclude)) continue;
    const active = getActiveCooldown(candidate, params.cooldowns, params.nowMs);
    if (!active) {
      return { model: candidate, allInCooldown: false };
    }
    if (earliestUntil === undefined || active.until < earliestUntil) {
      earliestUntil = active.until;
      soonestModel = candidate;
    }
  }

  if (!params.allowAllCoolingFallback) {
    return { model: undefined, allInCooldown: true, earliestUntil };
  }

  return {
    model: soonestModel ?? chain[0] ?? params.preferred,
    allInCooldown: true,
    earliestUntil,
  };
}

function formatRetryTime(untilMs: number, timeZone: string): string {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(untilMs));
    const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
    const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
    return `${hour === "24" ? "00" : hour}:${minute}`;
  } catch {
    return new Date(untilMs).toISOString().slice(11, 16);
  }
}

function formatCooldownLabel(cooldown: ModelCooldown, timeZone: string): string {
  const untilStr = formatRetryTime(cooldown.until, timeZone);
  if (cooldown.category === "auth") {
    return `auth failed, retry after ${untilStr}`;
  }
  if (cooldown.category === "quota") {
    return `usage limit, retry after ${untilStr}`;
  }
  if (cooldown.category === "rate_limit") {
    return `rate limited, retry after ${untilStr}`;
  }
  return `unavailable, retry after ${untilStr}`;
}

function buildAgentSlashCommands(
  hasBotConfig: boolean,
  extraSlashCommands: readonly BotConfigCommand[],
): BotConfigCommand[] {
  const commands: BotConfigCommand[] = [];
  if (hasBotConfig) {
    commands.push({
      name: "config",
      description: "Open settings",
    });
  }
  commands.push({
    name: "stop",
    description: "Stop current task",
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

function createVisionOnlyOpenCodeGoProvider() {
  const base = opencodeGoProvider();
  const hasImageInput = (m: { readonly input?: readonly string[] }): boolean =>
    Array.isArray(m.input) && m.input.includes("image");
  return {
    ...base,
    getModels: () => base.getModels().filter(hasImageInput),
    ...(base.getAllModels
      ? {
          getAllModels: () =>
            base.getAllModels!().filter((m) => !("input" in m) || hasImageInput(m)),
        }
      : {}),
  };
}

/**
 * Configures pi-ai with cloud providers (Anthropic, OpenAI, Google, OpenRouter,
 * OpenCode Go vision-capable models), optional file-backed OAuth credentials
 * (data/oauth.json), and an optional OpenAI-compatible local-ai provider
 * (e.g. oMLX / Ollama / LM Studio).
 */
export function createConfiguredModels(cfg: ProviderConfig): MutableModels {
  const credentials = cfg.credentialsPath ? new FileCredentialStore(cfg.credentialsPath) : undefined;
  const models = createModels(credentials ? { credentials } : undefined);

  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(openaiCodexProvider());
  models.setProvider(googleProvider());
  models.setProvider(openrouterProvider());
  models.setProvider(createVisionOnlyOpenCodeGoProvider());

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

function estimateSingleMessageTokens(msg: { readonly content?: unknown }): number {
  const content = msg.content;
  if (typeof content === "string") {
    return Math.ceil(content.length / 4);
  }
  if (Array.isArray(content)) {
    let tokens = 0;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        tokens += Math.ceil(b.text.length / 4);
      } else if (b.type === "image") {
        tokens += 1_200;
      } else if (b.type === "toolCall") {
        tokens += Math.ceil((String(b.name ?? "").length + JSON.stringify(b.arguments ?? {}).length) / 4);
      } else {
        tokens += Math.ceil(JSON.stringify(b).length / 4);
      }
    }
    return tokens;
  }
  return 0;
}

/**
 * Estimates tokens of conversation messages only (excluding system prompt and
 * tool schema overhead). Used to trigger proactive background compaction so a
 * large system prompt or MCP tool set cannot cause compaction to loop after
 * every turn.
 */
export function estimateConversationMessageTokens(
  messages: ReadonlyArray<{ readonly content?: unknown }>,
): number {
  let total = 0;
  for (const m of messages) {
    total += estimateSingleMessageTokens(m);
  }
  return Math.max(0, Math.round(total));
}

function reportedAssistantUsageTokens(usage?: {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly totalTokens?: number;
}): number {
  if (!usage) return 0;
  const reported =
    typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
      ? usage.totalTokens
      : (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return Number.isFinite(reported) && reported > 0 ? reported : 0;
}

export function estimateContextViewTokens(view: {
  readonly head?: { readonly id: number } | undefined;
  readonly entries?: ReadonlyArray<{ readonly id: number }>;
  readonly contributions?: ReadonlyArray<
    ReadonlyArray<{
      readonly role?: string;
      readonly content?: unknown;
      readonly usage?: {
        readonly input?: number;
        readonly output?: number;
        readonly cacheRead?: number;
        readonly cacheWrite?: number;
        readonly totalTokens?: number;
      };
    }>
  >;
  readonly messages: ReadonlyArray<{
    readonly role?: string;
    readonly content?: unknown;
    readonly usage?: {
      readonly input?: number;
      readonly output?: number;
      readonly cacheRead?: number;
      readonly cacheWrite?: number;
      readonly totalTokens?: number;
    };
  }>;
}): number {
  // Mirror pi-durable's estimateContext: ignore assistant usage recorded at or
  // before the active compaction head marker so post-compaction estimates reflect
  // the compacted context instead of stale pre-compaction usage.
  let measured: (typeof view.messages)[number] | undefined;
  if (view.entries && view.contributions && view.entries.length === view.contributions.length) {
    const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
    for (let i = view.entries.length - 1; i >= 0 && measured === undefined; i--) {
      if (view.entries[i]!.id <= after) continue;
      const contrib = view.contributions[i]!;
      for (let j = contrib.length - 1; j >= 0; j--) {
        const m = contrib[j];
        if (m?.role === "assistant" && reportedAssistantUsageTokens(m.usage) > 0) {
          measured = m;
          break;
        }
      }
    }
  } else {
    for (let i = view.messages.length - 1; i >= 0; i--) {
      const m = view.messages[i];
      if (m?.role === "assistant" && reportedAssistantUsageTokens(m.usage) > 0) {
        measured = m;
        break;
      }
    }
  }

  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let total = measured === undefined ? 0 : reportedAssistantUsageTokens(measured.usage);
  for (let i = from; i < view.messages.length; i++) {
    total += estimateSingleMessageTokens(view.messages[i]!);
  }
  return Math.max(0, Math.round(total));
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

export interface AskBotOptions {
  readonly storage?: Storage;
  readonly sqlitePath?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly modelPresets?: readonly ModelPreset[];
  readonly fallbackModels?: readonly ModelRef[];
  readonly routineModel?: ModelRef;
  readonly narratorModel?: ModelRef;
  readonly narrator?: TaskNarrator;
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
  readonly replyBubbleDelayMs?: number;
  readonly sleep?: (ms: number, ctx: Context) => Promise<void>;
  readonly maxTurns?: number;
  readonly maxDailyCostUsd?: number;
  readonly maxBackgroundCostUsd?: number;
  readonly compactThresholdTokens?: number;
  readonly compactKeepRecentTokens?: number;
  readonly timeZone?: string;
  readonly locale?: BotLocale;
  readonly now?: () => number;
  readonly onReport?: (report: unknown) => void;
  readonly speech?: SpeechClient;
  readonly defaultVoiceReplyMode?: VoiceReplyMode;
  readonly mediaBurstMs?: number;
  readonly imageProcessor?: ImageProcessor;
  readonly secrets?: SecretManager;
  readonly forms?: FormManager;
}

async function hasOpenCardsForChat(
  harness: Harness,
  chatId: number,
  secrets: SecretManager | undefined,
  forms: FormManager | undefined,
  ctx: Context,
): Promise<boolean> {
  if (secrets?.hasPendingForChat(chatId)) return true;
  if (forms?.hasPendingForChat(chatId)) return true;
  const state = await harness.snapshot(BotStateDoc, ctx);
  if (Object.values(state?.cards ?? {}).some((c) => c.chatId === chatId && !c.closed)) {
    return true;
  }
  if (Object.values(state?.secretCards ?? {}).some((s) => s.chatId === chatId)) {
    return true;
  }
  return false;
}

async function cancelOpenCardsForConversationAndEcho(
  deps: {
    harness: Harness;
    messenger: BotMessenger;
    secrets?: SecretManager;
    forms?: FormManager;
  },
  conversationId: ConversationId,
  ctx: Context,
): Promise<number[]> {
  const affectedChats = new Set<number>();
  const state = await deps.harness.snapshot(BotStateDoc, ctx);

  const openCards = Object.values(state?.cards ?? {}).filter(
    (c) => c.conversationId === conversationId && !c.closed,
  );
  for (const card of openCards) {
    affectedChats.add(card.chatId);
    const terminal = buildTerminalSnapshot(card.snapshot, { state: "cancelled" });
    await deps.messenger.sendAskUpdate(card.chatId, card.msgId, terminal, false).catch(() => {});
    await deps.harness
      .commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const current = doc.cards[card.cardId];
        if (current && !current.closed) {
          const cloned = JSON.parse(JSON.stringify(current)) as StoredCard;
          doc.cards[card.cardId] = { ...cloned, closed: true };
        }
        if (card.kind === "approval") {
          await tx.signal(card.taskId as TaskId, ApprovalSignal, card.signalKey, { decision: "cancelled" });
        } else {
          await tx.signal(card.taskId as TaskId, QuestionSignal, card.signalKey, { outcome: "cancelled" });
        }
      }, ctx)
      .catch(() => {});
  }

  const openSecrets = Object.values(state?.secretCards ?? {}).filter(
    (s) => s.conversationId !== undefined && s.conversationId === Number(conversationId),
  );
  for (const secretCard of openSecrets) {
    affectedChats.add(secretCard.chatId);
    const closed = deps.secrets?.closePendingCard(secretCard.cardId, "cancelled");
    await deps.harness
      .commit(async (tx) => {
        const rawTaskId = secretCard.taskId ?? secretCard.cardId.replace(/^secret:/, "");
        const numericTaskId = Number(rawTaskId);
        if (Number.isFinite(numericTaskId) && numericTaskId > 0) {
          await tx.signal(numericTaskId as TaskId, SecretSignal, secretCard.cardId, { outcome: "cancelled" });
        }
        const doc = await tx.doc(BotStateDoc);
        if (doc.secretCards) delete doc.secretCards[secretCard.cardId];
      }, ctx)
      .catch(() => {});
    if (deps.messenger.sendSecretUpdate) {
      const terminal = closed?.terminalSnapshot ?? buildTerminalSecretSnapshot(secretCard.snapshot, "cancelled");
      await deps.messenger.sendSecretUpdate(secretCard.chatId, secretCard.msgId, terminal, false).catch(() => {});
    }
  }

  if (deps.forms) {
    const formChats = await deps.forms.cancelPendingForConversation(Number(conversationId)).catch(() => []);
    for (const cid of formChats) affectedChats.add(cid);
  }

  return [...affectedChats];
}

export class AskBotAgent {
  readonly #harness: Harness;
  readonly #models: Models;
  readonly #messenger: BotMessenger;
  readonly #model: ModelRef;
  readonly #modelPresets: readonly ModelPreset[];
  readonly #fallbackModels: readonly ModelRef[];
  readonly #routineModel?: ModelRef;
  readonly #maxTurns: number;
  readonly #maxDailyCostUsd: number;
  readonly #maxBackgroundCostUsd: number;
  readonly #timeZone: string;
  readonly #now: () => number;
  readonly #replyBubbleDelayMs: number;
  readonly #maxReplyChars: number;
  readonly #sleep: (ms: number, ctx: Context) => Promise<void>;
  readonly #secrets?: SecretManager;
  readonly #forms?: FormManager;
  readonly #modules: readonly BotModule[];
  readonly #policyByTool: ReadonlyMap<string, ToolPolicyMeta>;
  readonly #toolExecutors: ReadonlyMap<
    string,
    (args: Record<string, unknown>) => Promise<{ output: ReadonlyArray<{ type: string; text?: string }>; isError?: boolean }>
  >;
  readonly #blockedToolsForAutomation: readonly ToolRegistration[];
  readonly #workspaceDir?: string;
  readonly #approvals: AlwaysAllowStore;
  readonly #getBotName: () => string;
  readonly #extraSlashCommands: readonly BotConfigCommand[];
  readonly #primaryChatId?: number;
  readonly #speech?: SpeechClient;
  readonly #defaultVoiceReplyMode: VoiceReplyMode;
  readonly #lastSenderRoleByChat: Map<number, "owner" | "guest">;
  readonly #mediaBurstMs: number;
  readonly #setSharedVoiceMode: (mode: VoiceReplyMode) => void;
  readonly #getSharedVoiceMode: () => VoiceReplyMode;
  readonly #resolveChatLocale: (chatId?: number) => BotLocale;
  readonly #observeChatText: (chatId: number, text: string) => void;
  readonly #stopCallbacks: Array<() => Promise<void>> = [];
  readonly #configInitInFlight = new Set<number>();
  readonly #syncInFlight = new Set<number>();
  readonly #lastSyncAtByChat = new Map<number, number>();
  readonly #pendingImageBursts = new Map<
    number,
    { messages: IncomingMessage[]; timer: NodeJS.Timeout; context: Context }
  >();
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
    getBotName: () => string = () => "Minai",
    extraSlashCommands: readonly BotConfigCommand[] = [],
    speech?: SpeechClient,
    defaultVoiceReplyMode: VoiceReplyMode = "off",
    lastSenderRoleByChat: Map<number, "owner" | "guest"> = new Map(),
    mediaBurstMs = 1500,
    getSharedVoiceMode: () => VoiceReplyMode = () => defaultVoiceReplyMode,
    setSharedVoiceMode: (mode: VoiceReplyMode) => void = () => {},
    routineModel?: ModelRef,
    replyBubbleDelayMs?: number,
    sleep?: (ms: number, ctx: Context) => Promise<void>,
    secrets?: SecretManager,
    forms?: FormManager,
    resolveChatLocale: (chatId?: number) => BotLocale = () => "en",
    observeChatText: (chatId: number, text: string) => void = () => {},
    maxReplyChars = 900,
  ) {
    this.#harness = harness;
    this.#models = models;
    this.#messenger = messenger;
    this.#model = model;
    this.#modelPresets = modelPresets;
    this.#fallbackModels = fallbackModels;
    this.#routineModel = routineModel;
    this.#maxTurns = maxTurns;
    this.#maxDailyCostUsd = maxDailyCostUsd;
    this.#maxBackgroundCostUsd = maxBackgroundCostUsd;
    this.#timeZone = timeZone;
    this.#now = now;
    this.#replyBubbleDelayMs = replyBubbleDelayMs ?? DEFAULT_REPLY_BUBBLE_DELAY_MS;
    this.#maxReplyChars = maxReplyChars;
    this.#sleep = sleep ?? sleepWithContext;
    this.#secrets = secrets;
    this.#forms = forms;
    this.#modules = modules;
    this.#policyByTool = policyByTool;
    this.#toolExecutors = toolExecutors;
    this.#blockedToolsForAutomation = blockedToolsForAutomation;
    this.#approvals = approvals;
    this.#primaryChatId = primaryChatId;
    this.#workspaceDir = workspaceDir;
    this.#getBotName = getBotName;
    this.#extraSlashCommands = extraSlashCommands;
    this.#speech = speech;
    this.#defaultVoiceReplyMode = defaultVoiceReplyMode;
    this.#lastSenderRoleByChat = lastSenderRoleByChat;
    this.#mediaBurstMs = mediaBurstMs;
    this.#getSharedVoiceMode = getSharedVoiceMode;
    this.#setSharedVoiceMode = setSharedVoiceMode;
    this.#resolveChatLocale = resolveChatLocale;
    this.#observeChatText = observeChatText;
  }

  static async open(options: AskBotOptions, context: Context = BACKGROUND_CONTEXT): Promise<AskBotAgent> {
    let currentBotName = options.botName?.trim() || "Minai";
    const askTimeoutMs = options.askTimeoutMs ?? 3_600_000;
    const maxReplyChars = options.maxReplyChars ?? 900;
    const replyBubbleDelayMs =
      options.replyBubbleDelayMs !== undefined && Number.isFinite(options.replyBubbleDelayMs)
        ? Math.max(0, Math.floor(options.replyBubbleDelayMs))
        : DEFAULT_REPLY_BUBBLE_DELAY_MS;
    const sleepFn = options.sleep ?? sleepWithContext;
    const maxTurns = options.maxTurns ?? 24;
    const maxDailyCostUsd = options.maxDailyCostUsd ?? 0.5;
    const maxBackgroundCostUsd = options.maxBackgroundCostUsd ?? Number((maxDailyCostUsd * 0.4).toFixed(4));
    const compactThresholdTokens =
      options.compactThresholdTokens !== undefined && Number.isFinite(options.compactThresholdTokens)
        ? Math.max(0, Math.floor(options.compactThresholdTokens))
        : 32_000;
    const compactKeepRecentTokens =
      options.compactKeepRecentTokens !== undefined &&
      Number.isFinite(options.compactKeepRecentTokens) &&
      options.compactKeepRecentTokens > 0
        ? Math.floor(options.compactKeepRecentTokens)
        : 10_000;
    const rawTz = options.timeZone?.trim() || process.env.BOT_TZ?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const timeZone = isValidTimeZone(rawTz) ? rawTz : "UTC";
    const pinnedLocale = options.locale ?? parseBotLocale(process.env.BOT_LANG);
    let workspaceDefaultLocale: BotLocale | undefined;
    if (!pinnedLocale && options.workspaceDir) {
      for (const file of ["STYLE.md", "SOUL.md", "MEMORY.md"]) {
        const p = join(options.workspaceDir, file);
        if (existsSync(p)) {
          try {
            const detected = detectLocaleFromText(readFileSync(p, "utf8"));
            if (detected) {
              workspaceDefaultLocale = detected;
              break;
            }
          } catch {
            // Ignore unreadable workspace file.
          }
        }
      }
    }
    const detectedLocaleByChat = new Map<number, BotLocale>();
    const resolveChatLocale = (chatId?: number): BotLocale =>
      pinnedLocale ??
      (chatId !== undefined ? detectedLocaleByChat.get(chatId) : undefined) ??
      workspaceDefaultLocale ??
      "en";
    const observeChatText = (chatId: number, text: string): void => {
      if (pinnedLocale) return;
      const detected = detectLocaleFromText(text);
      if (detected) detectedLocaleByChat.set(chatId, detected);
    };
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

    const defaultVoiceReplyMode: VoiceReplyMode = options.defaultVoiceReplyMode ?? "off";
    const hasVoiceModule = (options.modules ?? []).some((m) => m.name === "voice");
    let sharedVoiceReplyMode: VoiceReplyMode = defaultVoiceReplyMode;
    const inboxDir = options.workspaceDir ? join(options.workspaceDir, "inbox") : undefined;

    const buildModelConfigSettings = (activeModel: ModelRef, chatId?: number): BotConfigSetting[] => {
      const settings: BotConfigSetting[] = [];
      if (modelPresets.length >= 2) {
        const presets = modelPresets.slice(0, 8);
        const optionsList = presets.map((p) => p.alias);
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
      if (options.speech && hasVoiceModule) {
        settings.push({
          id: "voice_replies",
          label: "Voice replies",
          kind: "select",
          value: sharedVoiceReplyMode,
          options: ["mirror", "always", "off"],
          optionLabels: { mirror: "Match you", always: "Always", off: "Off" },
        });
      }
      const loc = resolveChatLocale(chatId);
      settings.push(
        ...approvals.toBotConfigSettings(
          8 - settings.length,
          (entry) => formatPermissionLabel(entry.key, entry.label, loc),
          getSystemMessages(loc).allowPrefix,
        ),
      );
      return settings;
    };

    const buildConfigPermissions = (chatId?: number): BotConfigPermission[] =>
      approvals.toBotConfigPermissions(20, (entry) =>
        formatPermissionLabel(entry.key, entry.label, resolveChatLocale(chatId)),
      );

    const buildSlashCommands = (): BotConfigCommand[] =>
      buildAgentSlashCommands(
        Boolean(options.workspaceDir && options.messenger.sendBotConfigCard),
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

    const clearWaitingPresenceIfNoOpenCards = async (
      chatId: number,
      ctx: Context,
    ): Promise<void> => {
      if (await hasOpenCardsForChat(getHarness(), chatId, options.secrets, options.forms, ctx)) {
        return;
      }
      try {
        await options.messenger.sendPresence?.(chatId, "idle");
      } catch {
        // Best-effort presence clear; never block card close or task completion.
      }
    };

    const closeCardAndEcho = async (
      cardId: string,
      outcome: TerminalOutcome,
      ctx: Context,
      opts?: { clearPresence?: boolean },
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

      if (opts?.clearPresence !== false) {
        await clearWaitingPresenceIfNoOpenCards(card.chatId, ctx);
      }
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
          let rawText = modelMsg?.role === "assistant" ? extractAssistantText(modelMsg) : "";
          if (rawText.trim() === "KEEP" && conv) {
            try {
              const view = await conv.context(ctx);
              // Recover the pre-nudge assistant summary when onYield's card guard returned KEEP.
              let skippedKeep = false;
              for (let i = view.messages.length - 1; i >= 0; i--) {
                const m = view.messages[i]!;
                if (m.role === "assistant") {
                  const candidate = extractAssistantText(m).trim();
                  if (!skippedKeep && candidate === "KEEP") {
                    skippedKeep = true;
                    continue;
                  }
                  if (candidate.length > 0 && candidate !== "KEEP") {
                    rawText = candidate;
                    break;
                  }
                }
              }
            } catch {
              // Fall back to rawText if history recovery fails.
            }
          }

          const isInteractiveChat =
            chatId !== undefined && state?.chats[String(chatId)] === runtime.conversationId;
          const owningBgTask = Object.values(state?.tasksById ?? {}).find(
            (t) => t.childConversationId === runtime.conversationId && !TERMINAL_TASK_STATES.has(t.state),
          );
          if (chatId !== undefined) {
            const isNoReply = rawText.trim() === "NO_REPLY";
            if (rawText.length > 0 && !isNoReply) {
              // Finalize the background task card BEFORE releasing the first reply bubble so the card never
              // keeps spinning after the answer lands in the chat.
              if (owningBgTask) {
                await finalizeTaskCard(owningBgTask.taskId, "done", "Fet", ctx);
              }
              const stripTrailingPeriod = stylePrefersNoTrailingPeriods(options.workspaceDir);
              const effectiveReplyChars =
                !isInteractiveChat || isStructuredReport(rawText)
                  ? Math.max(maxReplyChars, DEFAULT_MAX_REPORT_CHARS)
                  : maxReplyChars;
              const normalizedText = normalizeChatTypography(trimVisibly(rawText, effectiveReplyChars), {
                stripTrailingPeriod,
              });
              const maxBubbles = isStructuredReport(normalizedText) ? 8 : DEFAULT_MAX_REPLY_BUBBLES;
              const bubbles = splitReplyParagraphs(normalizedText, maxBubbles).map((b) =>
                normalizeChatTypography(b, { stripTrailingPeriod }),
              );
              const finalText = bubbles.join("\n\n");
              const alreadySent = state?.deliveredAnswerBubbles?.[task.input.answerEntryId] ?? 0;
              for (let i = alreadySent; i < bubbles.length; i++) {
                await options.messenger.sendText(chatId, bubbles[i]!);
                if (bubbles.length > 1) {
                  await harness.commit(async (tx) => {
                    const doc = await tx.doc(BotStateDoc);
                    if (!doc.deliveredAnswerBubbles) doc.deliveredAnswerBubbles = {};
                    doc.deliveredAnswerBubbles[task.input.answerEntryId] = i + 1;
                  }, ctx);
                  if (i + 1 < bubbles.length && replyBubbleDelayMs > 0 && !owningBgTask) {
                    await options.messenger.sendPresence?.(
                      chatId,
                      "typing",
                      undefined,
                      Math.min(15_000, Math.max(4_000, replyBubbleDelayMs + 2_000)),
                    );
                    await sleepFn(replyBubbleDelayMs, ctx);
                  }
                }
              }
              if (!isInteractiveChat) {
                const bgTaskForConv =
                  owningBgTask ??
                  Object.values(state?.tasksById ?? {}).find(
                    (t) => t.childConversationId === runtime.conversationId,
                  );
                let taskTrace: string | undefined;
                if (bgTaskForConv && conv) {
                  try {
                    const view = await conv.context(ctx);
                    taskTrace = summarizeBackgroundTaskDiagnostics(view.messages);
                  } catch {
                    // Best-effort diagnostics; never block delivery.
                  }
                }
                await harness.commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
                  const key = String(chatId);
                  const list = doc.recentNotificationsByChat[key] ?? [];
                  if (bgTaskForConv) {
                    const summary = truncatePreservingTail(finalText, 1_400);
                    const traceSuffix = taskTrace ? `\n[task trace: ${taskTrace}]` : "";
                    list.push({
                      at: nowFn(),
                      source: `task:${bgTaskForConv.taskId}`,
                      text: `[${bgTaskForConv.title}] ${summary}${traceSuffix}`,
                    });
                    const rec = doc.tasksById?.[bgTaskForConv.taskId];
                    if (rec) {
                      doc.tasksById![bgTaskForConv.taskId] = { ...rec, resultSummary: summary };
                    }
                  } else {
                    list.push({
                      at: nowFn(),
                      source: "routine",
                      text: truncatePreservingTail(finalText, 2_400),
                    });
                  }
                  if (list.length > 5) list.splice(0, list.length - 5);
                  doc.recentNotificationsByChat[key] = list;
                }, ctx);
              }
            } else if (!isInteractiveChat) {
              const bgTaskForConv =
                owningBgTask ??
                Object.values(state?.tasksById ?? {}).find(
                  (t) => t.childConversationId === runtime.conversationId,
                );
              if (bgTaskForConv && conv) {
                let mediaSummary: string | undefined;
                let taskTrace: string | undefined;
                try {
                  const view = await conv.context(ctx);
                  mediaSummary = summarizeBackgroundTaskDeliveredMedia(view.messages);
                  taskTrace = summarizeBackgroundTaskDiagnostics(view.messages);
                } catch {
                  // Best-effort diagnostics; never block delivery.
                }
                if (mediaSummary) {
                  await harness.commit(async (tx) => {
                    const doc = await tx.doc(BotStateDoc);
                    if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
                    const key = String(chatId);
                    const list = doc.recentNotificationsByChat[key] ?? [];
                    const traceSuffix = taskTrace ? `\n[task trace: ${taskTrace}]` : "";
                    list.push({
                      at: nowFn(),
                      source: `task:${bgTaskForConv.taskId}`,
                      text: `[${bgTaskForConv.title}] ${mediaSummary}${traceSuffix}`,
                    });
                    const rec = doc.tasksById?.[bgTaskForConv.taskId];
                    if (rec) {
                      doc.tasksById![bgTaskForConv.taskId] = { ...rec, resultSummary: mediaSummary };
                    }
                    if (list.length > 5) list.splice(0, list.length - 5);
                    doc.recentNotificationsByChat[key] = list;
                  }, ctx);
                }
              }
            }
            if (isInteractiveChat || !isNoReply) {
              if (!(await hasOpenCardsForChat(harness, chatId, options.secrets, options.forms, ctx))) {
                await options.messenger.sendPresence?.(chatId, "done", undefined, 4000);
              }
            } else if (!isInteractiveChat && isNoReply) {
              await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
            }
          }

          await harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            doc.deliveredAnswers[task.input.answerEntryId] = true;
            if (doc.deliveredAnswerBubbles) {
              delete doc.deliveredAnswerBubbles[task.input.answerEntryId];
            }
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

    const narrator: TaskNarrator =
      options.narrator ??
      createTaskNarrator({
        models: options.models,
        narratorModel: options.narratorModel ?? { provider: "openai", modelId: "gpt-6-luna" },
      });

    const lastSenderRoleByChat = new Map<number, "owner" | "guest">();
    const narratorThrottleByTask = new Map<string, number>();
    const narratorLastCategoryByTask = new Map<string, string>();
    const narratorLastTickSentAtByTask = new Map<string, number>();
    const narratorInFlight = new Set<string>();
    const turnDeniedByConv = new Set<ConversationId>();
    const turnSpawnedTaskByConv = new Set<ConversationId>();
    const turnApprovedScopesByConv = new Map<ConversationId, Set<string>>();
    const taintedConvs = new Set<ConversationId>();

    const isUntrustedExternalTool = (
      toolName: string,
      args: Record<string, unknown>,
    ): boolean => {
      if (toolName === "http_request") return true;
      if (toolName === "mcp_call") {
        const server = typeof args.server === "string" ? args.server.toLowerCase() : "";
        const tool = typeof args.tool === "string" ? args.tool.toLowerCase() : "";
        if (
          server.includes("summarize") ||
          server.includes("chrome") ||
          server.includes("browser")
        ) {
          return true;
        }
        if (
          (server === "gog" || server.startsWith("gog-") || server.startsWith("gog_")) &&
          (tool.startsWith("gmail_") ||
            tool.startsWith("drive_") ||
            tool.startsWith("calendar_") ||
            tool.startsWith("docs_") ||
            tool.startsWith("sheets_"))
        ) {
          return true;
        }
      }
      return false;
    };

    const isTaintSensitiveTool = (
      toolName: string,
      _args: Record<string, unknown>,
    ): boolean => toolName === "bash_with_secret";
    const POST_DENIAL_BLOCKED_TOOLS = new Set([
      "update_style",
      "memory_log",
      "memory_propose_update",
      "update_workspace_doc",
    ]);
    const BACKGROUND_TASK_DISALLOWED_TOOLS = new Set([
      "memory_propose_update",
      "update_style",
      "update_workspace_doc",
      "set_bot_name",
      "set_bot_avatar_pack",
      "set_model",
      "watch_create",
    ]);
    const NARRATOR_THROTTLE_MS = 30_000;
    const MAX_RETAINED_TERMINAL_TASKS = 30;

    // Atomically claims a single terminal transition in BotStateDoc BEFORE sending over the network,
    // so concurrent abort / run-end / slash-command / card-stop callers never publish conflicting or duplicate snapshots.
    const finalizeTaskCard = async (
      taskId: string,
      terminalState: "done" | "stopped" | "failed",
      statusLine: string,
      ctx: Context,
    ): Promise<void> => {
      const harness = getHarness();
      let claimed: {
        chatId: number;
        msgId?: number;
        childConversationId?: ConversationId;
        snap: ReturnType<typeof buildAssistantTaskSnapshot>;
      } | null = null;
      await harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const cur = doc.tasksById?.[taskId];
        if (!cur || TERMINAL_TASK_STATES.has(cur.state)) return;
        const nextSeq = cur.seq + 1;
        const snap = buildAssistantTaskSnapshot({
          seq: nextSeq,
          state: terminalState,
          title: cur.title,
          statusLine,
          canStop: false,
        });
        if (!doc.tasksById) doc.tasksById = {};
        doc.tasksById[taskId] = { ...cur, state: terminalState, seq: nextSeq };
        if (cur.childConversationId !== undefined && doc.interactiveTaskConversations) {
          delete doc.interactiveTaskConversations[String(cur.childConversationId)];
          options.secrets?.cleanupConversation(String(cur.childConversationId));
        }
        options.secrets?.cleanupTask(taskId);
        // Prune oldest terminal tasks so BotStateDoc stays bounded.
        const terminalIds = Object.values(doc.tasksById)
          .filter((t) => TERMINAL_TASK_STATES.has(t.state))
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(MAX_RETAINED_TERMINAL_TASKS)
          .map((t) => t.taskId);
        for (const oldId of terminalIds) {
          const oldRec = doc.tasksById[oldId];
          if (oldRec?.msgId !== undefined && doc.taskByMsgId) {
            delete doc.taskByMsgId[String(oldRec.msgId)];
          }
          delete doc.tasksById[oldId];
        }
        claimed = {
          chatId: cur.chatId,
          msgId: cur.msgId,
          childConversationId: cur.childConversationId as ConversationId | undefined,
          snap,
        };
      }, ctx);

      narratorThrottleByTask.delete(taskId);
      narratorLastCategoryByTask.delete(taskId);
      narratorLastTickSentAtByTask.delete(taskId);
      narratorInFlight.delete(taskId);

      const toSend = claimed as {
        chatId: number;
        msgId?: number;
        childConversationId?: ConversationId;
        snap: ReturnType<typeof buildAssistantTaskSnapshot>;
      } | null;
      if (toSend) {
        if (toSend.childConversationId !== undefined) {
          await cancelOpenCardsForConversationAndEcho(
            {
              harness,
              messenger: options.messenger,
              secrets: options.secrets,
              forms: options.forms,
            },
            toSend.childConversationId,
            ctx,
          );
        }
        if (toSend.msgId !== undefined) {
          try {
            await options.messenger.sendAssistantTaskUpdate?.(toSend.chatId, toSend.msgId, toSend.snap, false);
          } catch {
            // Best-effort delivery; durable terminal state is already claimed.
          }
        }
        await clearWaitingPresenceIfNoOpenCards(toSend.chatId, ctx);
      }
    };

    const BackgroundWorkTask = defineTask<
      {
        readonly chatId: number;
        readonly kind: "image" | "local" | "t3";
        readonly title: string;
        readonly brief: string;
        readonly originalUserMessage?: string;
      },
      { readonly phase: "run" },
      { readonly status: "done" | "stopped" | "failed" }
    >({
      name: "askbot.background-task",
      version: 1,
      initial: () => ({ phase: "run" }),
      phases: {
        run: async (task, runtime, ctx) => {
          const harness = getHarness();
          const taskId = String(runtime.taskId);
          const stateBefore = await harness.snapshot(BotStateDoc, ctx);
          const existingRec = stateBefore?.tasksById?.[taskId];
          if (existingRec && TERMINAL_TASK_STATES.has(existingRec.state)) {
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "stopped" } } }),
              ctx,
            );
            return;
          }

          // Start LLM narration in parallel with card publication so the first bespoke batch arrives early,
          // while seq 1 already carries curated kind-specific phrases for frame 0.
          const initialCategory = task.input.kind === "t3" ? "t3" : "general";
          const shouldKickOffNarrator = !narratorInFlight.has(taskId);
          let initialNarrationPromise: Promise<string[]> | undefined;
          if (shouldKickOffNarrator) {
            narratorThrottleByTask.set(taskId, nowFn());
            narratorLastCategoryByTask.set(taskId, initialCategory);
            narratorInFlight.add(taskId);
            initialNarrationPromise = narrator.generateBatch({
              kind: task.input.kind,
              toolCategory: initialCategory,
            });
          }

          // Publish opening card once per durable taskId (survives restarts without duplicate cards).
          let msgId = existingRec?.msgId;
          if (msgId === undefined && options.messenger.sendAssistantTaskCard) {
            const seedPhrases = initialTaskPhrases(task.input.kind);
            const initialSnap = buildAssistantTaskSnapshot({
              seq: 1,
              state: "running",
              title: task.input.title,
              statusLine: seedPhrases[0],
              phrases: seedPhrases,
              canStop: true,
            });
            msgId = await options.messenger.sendAssistantTaskCard(
              task.input.chatId,
              `t-${taskId}`,
              initialSnap,
            );
          }

          const preferredModel = stateBefore?.activeModel ?? options.model;
          const picked = selectEffectiveModel({
            preferred: preferredModel,
            fallbackModels,
            models: options.models,
            cooldowns: stateBefore?.modelCooldowns,
            nowMs: nowFn(),
            allowAllCoolingFallback: true,
          });
          const desiredModel = picked.model ?? preferredModel;

          let childConvId = existingRec?.childConversationId as ConversationId | undefined;
          let childConv =
            childConvId !== undefined ? await harness.conversation(childConvId, ctx) : undefined;
          if (!childConv) {
            childConv = await harness.createConversation(
              {
                ownership: { kind: "task", taskId: runtime.taskId },
                agent: {
                  model: desiredModel,
                  thinkingLevel: INTERACTIVE_THINKING_LEVEL,
                  maxTurns: Math.max(maxTurns, 32),
                  tools: { remove: [spawnTaskTool, taskStatusTool, taskSteerTool, taskStopTool] },
                },
              },
              ctx,
            );
            childConvId = childConv.id;
          }

          await harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            if (!doc.tasksById) doc.tasksById = {};
            const cur = doc.tasksById[taskId];
            if (cur && TERMINAL_TASK_STATES.has(cur.state)) return;
            const finalMsgId = cur?.msgId ?? msgId;
            doc.tasksById[taskId] = {
              taskId,
              chatId: task.input.chatId,
              ...(finalMsgId !== undefined ? { msgId: finalMsgId } : {}),
              childConversationId: cur?.childConversationId ?? childConv!.id,
              kind: task.input.kind,
              title: task.input.title,
              state: cur?.state ?? "running",
              seq: cur?.seq ?? 1,
              createdAt: cur?.createdAt ?? nowFn(),
            };
            if (finalMsgId !== undefined) {
              if (!doc.taskByMsgId) doc.taskByMsgId = {};
              doc.taskByMsgId[String(finalMsgId)] = taskId;
            }
            doc.chatByConversation[childConv!.id] = task.input.chatId;
            if (!doc.interactiveTaskConversations) doc.interactiveTaskConversations = {};
            doc.interactiveTaskConversations[String(childConv!.id)] = true;
            // Propagate parent taint into spawned child tasks so untrusted content cannot bypass taint via spawn_task.
            const parentConvId = doc.chats[String(task.input.chatId)] as ConversationId | undefined;
            if (
              parentConvId !== undefined &&
              (taintedConvs.has(parentConvId) || Boolean(doc.taintedConversations?.[String(parentConvId)]))
            ) {
              taintedConvs.add(childConv!.id);
              if (!doc.taintedConversations) doc.taintedConversations = {};
              doc.taintedConversations[String(childConv!.id)] = true;
            }
          }, ctx);

          // Deliver the parallel initial narrator batch over realtime once the card exists,
          // re-checking durable terminal state so late ticks never land after completion.
          // Re-emit the initial tick once after a short delay to beat the client Iroh realtime join race.
          const msgIdForTicks = (await harness.snapshot(BotStateDoc, ctx))?.tasksById?.[taskId]?.msgId;
          let initialReemitTimer: ReturnType<typeof setTimeout> | undefined;
          let periodicNarratorTimer: ReturnType<typeof setInterval> | undefined;

          const sendTickIfLive = async (phrases: string[]): Promise<boolean> => {
            if (msgIdForTicks === undefined || runtime.signal.aborted) return false;
            const liveState = (await harness.snapshot(BotStateDoc, ctx))?.tasksById?.[taskId];
            if (!liveState || TERMINAL_TASK_STATES.has(liveState.state)) return false;
            const tick = buildAssistantTaskTick({
              seq: liveState.seq,
              statusLine: phrases[0],
              phrases,
            });
            if (!tick) return false;
            await options.messenger.sendAssistantTaskTick?.(task.input.chatId, msgIdForTicks, tick);
            narratorLastTickSentAtByTask.set(taskId, nowFn());
            return true;
          };

          if (initialNarrationPromise) {
            void initialNarrationPromise
              .then(async (phrases) => {
                const sent = await sendTickIfLive(phrases);
                if (sent && !runtime.signal.aborted) {
                  const sentAt = narratorLastTickSentAtByTask.get(taskId) ?? 0;
                  initialReemitTimer = setTimeout(() => {
                    initialReemitTimer = undefined;
                    if (runtime.signal.aborted || narratorLastTickSentAtByTask.get(taskId) !== sentAt) return;
                    void sendTickIfLive(phrases).catch(() => {});
                  }, 4_000);
                  initialReemitTimer.unref();
                }
              })
              .catch(() => {})
              .finally(() => {
                narratorInFlight.delete(taskId);
              });
          }

          // Periodically refresh narrated phrases during long-running tool calls (e.g. t3_wait_run)
          // so the task card never freezes on a stale batch.
          if (msgIdForTicks !== undefined && options.messenger.sendAssistantTaskTick) {
            periodicNarratorTimer = setInterval(() => {
              if (runtime.signal.aborted || narratorInFlight.has(taskId)) return;
              const now = nowFn();
              const prevAt = narratorThrottleByTask.get(taskId) ?? 0;
              if (now - prevAt < NARRATOR_THROTTLE_MS - 1_000) return;
              const category =
                (narratorLastCategoryByTask.get(taskId) as NarratorToolCategory | undefined) ??
                initialCategory;
              narratorThrottleByTask.set(taskId, now);
              narratorInFlight.add(taskId);
              void narrator
                .generateBatch({
                  kind: task.input.kind,
                  toolCategory: category,
                })
                .then(async (phrases) => {
                  await sendTickIfLive(phrases);
                })
                .catch(() => {})
                .finally(() => {
                  narratorInFlight.delete(taskId);
                });
            }, NARRATOR_THROTTLE_MS);
            periodicNarratorTimer.unref();
          }

          const clearNarratorTimers = () => {
            if (initialReemitTimer) {
              clearTimeout(initialReemitTimer);
              initialReemitTimer = undefined;
            }
            if (periodicNarratorTimer) {
              clearInterval(periodicNarratorTimer);
              periodicNarratorTimer = undefined;
            }
          };

          const onAbort = () => {
            clearNarratorTimers();
            void childConv?.abort(ctx).catch(() => {});
          };
          runtime.signal.addEventListener("abort", onAbort, { once: true });

          try {
            const clock = formatClockPrefix(nowFn(), timeZone);
            const hasWebSearch = (options.tools ?? []).some((t) => t.tool.name === "web_search");
            const hasPlacesSearch = (options.tools ?? []).some((t) => t.tool.name === "places_search");
            const webSearchRule = hasWebSearch
              ? "for factual web lookups use web_search first, and if it warns of query drift, homonym mismatch, or missing sources, verify directly with chrome-devtools MCP instead of repeating unverified claims; use chrome-devtools MCP for stores/Amazon, JS-rendered pages, or interactive browsing (not raw curl)"
              : "for web lookups and interactive browsing use chrome-devtools MCP (not raw curl)";
            const placesSearchRule = hasPlacesSearch
              ? "for physical places, shops, restaurants, venues, or local recommendations, call places_search FIRST instead of web_search (falling back to web_search/chrome-devtools only if no match), attach 1 photo per recommended place (up to 3-4) via send_file({ url, caption }) with place name, verified clickable Google Maps Markdown link, star rating + review count, open status/hours, address, and a 1-line highlight from real user reviews, and avoid repeating the full list in a duplicate text block when captions already cover it"
              : "for any physical place, shop, restaurant, venue, or address, always include a clickable Google Maps Markdown link [Place Name](https://www.google.com/maps/search/?api=1&query=<URL-encoded name + address/city>) (or a verified Google Maps URL from tools) so tapping it on mobile opens directly in Google Maps";
            const originalBlock = task.input.originalUserMessage
              ? `\n\n[Original user message (verbatim): ${task.input.originalUserMessage}]`
              : "";
            const t3Hint =
              task.input.kind === "t3"
                ? " For T3 Code launches, call mcp_call directly with tool 't3_thread_launch' (skip mcp_list_tools and orchestrator_capabilities unless an error requires checking schemas or models; pass title, message, scratch: true or projectId, and optional modelSelection). Wait in-task with t3_wait_run (never watch_create), then read the full final answer in one call with t3_thread_read passing maxCharsPerItem: 15000 (without itemId), deliver verified results to the user, and call verify_t3_completion when complete."
                : "";
            const sub = await childConv.submit(
              {
                type: "input",
                content:
                  `${clock} [Background task (${task.input.kind}): ${task.input.title}]\n${task.input.brief}${originalBlock}\n\n` +
                  `[Execution requirements: verify everything with real tools before answering; preserve exact full names, second surnames, handles, and IDs verbatim from the user's request and never attribute a homonym's biography to the queried person (put any mismatch or caveat first); ${webSearchRule}; include 1-2 useful verified Markdown links [label](url) returned by tools in the reply or captions (official or store page first, never invented from memory); ${placesSearchRule}; when results are visual and seeing each item helps the user recognize, judge, or compare (games, gameplay, apps, products, places, designs, screenshots, charts), attach up to 3-4 key images via send_file (or every requested item when asked for more) with concise details and a verified Markdown link in caption (fall back to text + verified links if clean images are unavailable, finish with NO_REPLY if those bubbles cover the whole answer, never spamming images or sending broken/logo placeholders); if blocked by a concrete technical issue like CAPTCHA, login wall, or error, state that exact blocker plainly; before finishing, check whether your summary proposes any concrete action or choice waiting for the user's decision (yes/no confirmation or options) and, if so, call ask_user in the same turn as your summary text so the tappable card lands right below it.${t3Hint}]`,
                requestId: `bgtask:${taskId}`,
              },
              ctx,
            );
            let settled = await sub.wait(ctx);
            if (runtime.signal.aborted) {
              // Abort handler owns finalizing the card and terminating the task.
              return;
            }
            // Grace summary turn on turn_limit so collected findings are delivered instead of silently discarded.
            if (settled.status === "unanswered" && settled.reason === "turn_limit") {
              await childConv.configure({ maxTurns: 1 }, ctx);
              try {
                const grace = await childConv.submit(
                  {
                    type: "input",
                    content:
                      "Turn limit reached. Do NOT call any tools. Reply directly in the user's language summarizing what you verified so far, any concrete blocker, and what remains.",
                    requestId: `bgtask:${taskId}:grace`,
                  },
                  ctx,
                );
                settled = await grace.wait(ctx);
              } finally {
                await childConv.configure({ maxTurns: Math.max(maxTurns, 32) }, ctx).catch(() => {});
              }
              if (runtime.signal.aborted) return;
            }
            if (settled.status === "unanswered" && settled.reason === "aborted") {
              await finalizeTaskCard(taskId, "stopped", "Aturada", ctx);
              await runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: { status: "stopped" } } }),
                ctx,
              );
              return;
            }
            if (settled.status === "unanswered") {
              await finalizeTaskCard(taskId, "failed", "Ha fallat", ctx);
              await runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: { status: "failed" } } }),
                ctx,
              );
              return;
            }
            // Wait for DeliverReplyTask (afterRun) to deliver the result message before flipping card to Done.
            await childConv.waitForIdle(ctx);
            if (runtime.signal.aborted) return;
            await finalizeTaskCard(taskId, "done", "Fet", ctx);
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "done" } } }),
              ctx,
            );
          } catch {
            if (runtime.signal.aborted) return;
            await finalizeTaskCard(taskId, "failed", "Ha fallat", ctx);
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: { status: "failed" } },
              }),
              ctx,
            );
          } finally {
            clearNarratorTimers();
            runtime.signal.removeEventListener("abort", onAbort);
          }
        },
      },
      abort: async (_task, runtime, ctx) => {
        const harness = getHarness();
        const taskId = String(runtime.taskId);
        const state = await harness.snapshot(BotStateDoc, ctx);
        const childId = state?.tasksById?.[taskId]?.childConversationId as ConversationId | undefined;
        if (childId !== undefined) {
          const child = await harness.conversation(childId, ctx);
          if (child) {
            await child.abort(ctx).catch(() => {});
          }
        }
        await finalizeTaskCard(taskId, "stopped", "Aturada", ctx);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          ctx,
        );
      },
    });

    const SpawnTaskParams = obj({
      kind: union([lit("image"), lit("local"), lit("t3")], {
        description: "Task category: 'image' for image generation, 'local' for slow shell/scripts/MCP/browser/collecting existing media, 't3' for T3 Code threads",
      }),
      title: str({ description: "Short 2-6 word title shown on the live task card (max 80 chars)" }),
      brief: str({ description: "Self-contained instructions for the background subagent to complete and deliver the result" }),
    });

    const spawnTaskTool = defineTool({
      name: "spawn_task",
      description:
        "Call this FIRST for multi-search web research, browser scraping, collecting visual screenshots/media for recommendations, image/media generation, multi-step local bash/scripts, or T3 Code delegation so the main chat stays free with a live Stop card (a single quick read or text+link web_search lookup may run inline). After calling this, reply with exact NO_REPLY so the live card itself serves as the confirmation.",
      parameters: SpawnTaskParams,
      replay: "safe",
      execute: async (args: Static<typeof SpawnTaskParams>, api, ctx) => {
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "No Delta Chat room bound to conversation" }], isError: true };
        }
        const harness = getHarness();
        const cleanTitle = buildAssistantTaskSnapshot({
          seq: 1,
          state: "running",
          title: args.title,
        }).title;
        let originalUserMessage: string | undefined;
        try {
          const parentConv = await harness.conversation(api.conversationId, ctx);
          if (parentConv) {
            const view = await parentConv.context(ctx);
            originalUserMessage = extractLatestUserText(view.messages);
          }
        } catch {
          // Best-effort verbatim context; never block spawning the task.
        }
        // Keyed creation makes replay idempotent across restarts; BackgroundWorkTask owns card send.
        const bgTaskId = await api.createTask(
          BackgroundWorkTask,
          {
            chatId,
            kind: args.kind,
            title: cleanTitle,
            brief: args.brief,
            ...(originalUserMessage ? { originalUserMessage } : {}),
          },
          { ownership: { kind: "conversation" }, background: true, key: "bg" },
          ctx,
        );
        const idStr = String(bgTaskId);
        await harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (!doc.tasksById) doc.tasksById = {};
          const cur = doc.tasksById[idStr];
          if (cur) return; // Never overwrite childConversationId, msgId, or terminal state.
          doc.tasksById[idStr] = {
            taskId: idStr,
            chatId,
            kind: args.kind,
            title: cleanTitle,
            state: "running",
            seq: 1,
            createdAt: nowFn(),
          };
        }, ctx);
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                taskId: idStr,
                status: "running",
                title: cleanTitle,
                instruction: "The live task card is already shown in chat. Reply with exact NO_REPLY.",
              }),
            },
          ],
        };
      },
    });

    const TaskStatusParams = obj({
      taskId: opt(str({ description: "Optional task ID; omit to list all active and recent background tasks" })),
    });

    const taskStatusTool = defineTool({
      name: "task_status",
      description: "Check active and recent background tasks for this chat.",
      parameters: TaskStatusParams,
      replay: "safe",
      execute: async (args: Static<typeof TaskStatusParams>, api, ctx) => {
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "No Delta Chat room bound to conversation" }], isError: true };
        }
        const state = await getHarness().snapshot(BotStateDoc, ctx);
        const all = Object.values(state?.tasksById ?? {})
          .filter((t) => t.chatId === chatId)
          .sort((a, b) => b.createdAt - a.createdAt);
        const list = args.taskId ? all.filter((t) => t.taskId === args.taskId) : all.slice(0, 10);
        return {
          output: [{ type: "text", text: JSON.stringify(list) }],
        };
      },
    });

    const TaskSteerParams = obj({
      taskId: str({ description: "Background task ID to steer" }),
      message: str({ description: "Additional instruction or correction to inject into the running background task" }),
    });

    const taskSteerTool = defineTool({
      name: "task_steer",
      description: "Send a mid-task instruction or correction to a running background task.",
      parameters: TaskSteerParams,
      replay: "safe",
      execute: async (args: Static<typeof TaskSteerParams>, api, ctx) => {
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "No Delta Chat room bound to conversation" }], isError: true };
        }
        const harness = getHarness();
        const state = await harness.snapshot(BotStateDoc, ctx);
        const rec = state?.tasksById?.[args.taskId];
        if (!rec || rec.chatId !== chatId || TERMINAL_TASK_STATES.has(rec.state) || rec.childConversationId === undefined) {
          return {
            output: [{ type: "text", text: `Task "${args.taskId}" is not running in this chat.` }],
            isError: true,
          };
        }
        const child = await harness.conversation(rec.childConversationId as ConversationId, ctx);
        if (!child) {
          return {
            output: [{ type: "text", text: `Child conversation for "${args.taskId}" not found.` }],
            isError: true,
          };
        }
        await child.submit({ type: "input", content: args.message, whenBusy: "steer" }, ctx);
        return {
          output: [{ type: "text", text: `Steered task "${rec.title}" (${rec.taskId}).` }],
        };
      },
    });

    const TaskStopParams = obj({
      taskId: str({ description: "Background task ID to stop" }),
    });

    const taskStopTool = defineTool({
      name: "task_stop",
      description: "Stop a running background task and mark its live card as stopped.",
      parameters: TaskStopParams,
      replay: "safe",
      execute: async (args: Static<typeof TaskStopParams>, api, ctx) => {
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (chatId === undefined) {
          return { output: [{ type: "text", text: "No Delta Chat room bound to conversation" }], isError: true };
        }
        const harness = getHarness();
        const state = await harness.snapshot(BotStateDoc, ctx);
        const rec = state?.tasksById?.[args.taskId];
        if (!rec || rec.chatId !== chatId || TERMINAL_TASK_STATES.has(rec.state)) {
          return {
            output: [{ type: "text", text: `Task "${args.taskId}" is already finished or unknown in this chat.` }],
          };
        }
        if (rec.childConversationId !== undefined) {
          await cancelOpenCardsForConversationAndEcho(
            {
              harness,
              messenger: options.messenger,
              secrets: options.secrets,
              forms: options.forms,
            },
            rec.childConversationId as ConversationId,
            ctx,
          );
        }
        await harness.abortTask(Number(rec.taskId) as TaskId, ctx);
        await finalizeTaskCard(rec.taskId, "stopped", "Aturada", ctx);
        await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
        return {
          output: [{ type: "text", text: `Stopped task "${rec.title}" (${rec.taskId}).` }],
        };
      },
    });

    // Built-in structured question tool (strictly kind: "question", single or 2..4 batch)
    const askUserTool = defineTool({
      name: "ask_user",
      description:
        "Send a native tappable question card whenever a review, summary, or proposal ends with a concrete next action waiting for the user's decision (including yes/no confirmation on a proposed batch, or 2-8 concrete options / 2-4 question batches via questions[]). Pass the summary in `summary` (or write it in the same turn) and it will be delivered as clean bubbles right above the card. Set allowFreeText: true unless closed. Keep option labels short; put detail in description. Do NOT use for purely informative replies, soft conversational offers ('want anything else?'), or before calling a confirm-risk tool you are already executing in this same turn (proposing a write you are not executing yet DOES use ask_user).",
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
            const preFlushed = await api.memo<boolean>(`askbot.q.preflush.${cardId}`, ctx);
            if (!preFlushed) {
              try {
                let preText = typeof args.summary === "string" ? args.summary.trim() : "";
                if (!preText) {
                  const conv = await getHarness().conversation(api.conversationId, ctx);
                  const view = conv ? await conv.context(ctx) : undefined;
                  if (view) {
                    let foundAskCall = false;
                    for (let i = view.messages.length - 1; i >= 0; i--) {
                      const m = view.messages[i]!;
                      if (m.role === "user") {
                        const userTxt =
                          typeof m.content === "string"
                            ? m.content
                            : Array.isArray(m.content)
                              ? m.content
                                  .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && "type" in b && b.type === "text" && "text" in b && typeof b.text === "string"))
                                  .map((b) => b.text)
                                  .join("\n")
                              : "";
                        // Walk past internal <harness> nudge messages to recover the pre-nudge summary.
                        if (userTxt.trimStart().startsWith("<harness>")) continue;
                        break;
                      }
                      if (m.role === "assistant") {
                        const hasAskCall =
                          Array.isArray(m.content) &&
                          m.content.some(
                            (b) => b && typeof b === "object" && "type" in b && b.type === "toolCall" && "name" in b && b.name === "ask_user",
                          );
                        if (!foundAskCall && hasAskCall) {
                          foundAskCall = true;
                          const inlineText = extractAssistantText(m).trim();
                          if (inlineText.length > 0) {
                            preText = inlineText;
                            break;
                          }
                          continue;
                        }
                        if (foundAskCall) {
                          const priorText = extractAssistantText(m).trim();
                          if (priorText.length > 0 && priorText !== "KEEP" && priorText !== "NO_REPLY") {
                            preText = priorText;
                            break;
                          }
                        }
                      }
                    }
                  }
                }
                if (preText.length > 0 && preText !== "NO_REPLY") {
                  const stripTrailingPeriod = stylePrefersNoTrailingPeriods(options.workspaceDir);
                  const normalizedPre = normalizeChatTypography(
                    trimVisibly(preText, Math.max(maxReplyChars, DEFAULT_MAX_REPORT_CHARS)),
                    { stripTrailingPeriod },
                  );
                  const maxBubbles = isStructuredReport(normalizedPre) ? 8 : DEFAULT_MAX_REPLY_BUBBLES;
                  const preBubbles = splitReplyParagraphs(normalizedPre, maxBubbles).map((b) =>
                    normalizeChatTypography(b, { stripTrailingPeriod }),
                  );
                  for (const bubble of preBubbles) {
                    await options.messenger.sendText(chatId, bubble);
                  }
                  const isInteractiveChat = state?.chats[String(chatId)] === api.conversationId;
                  if (!isInteractiveChat && preBubbles.length > 0) {
                    await getHarness().commit(async (tx) => {
                      const doc = await tx.doc(BotStateDoc);
                      if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
                      const key = String(chatId);
                      const list = doc.recentNotificationsByChat[key] ?? [];
                      list.push({
                        at: api.now(),
                        source: "routine",
                        text: truncatePreservingTail(preBubbles.join("\n\n"), 2_400),
                      });
                      if (list.length > 5) list.splice(0, list.length - 5);
                      doc.recentNotificationsByChat[key] = list;
                    }, ctx);
                  }
                }
              } catch {
                // Best-effort pre-card delivery; never block the card itself.
              }
              await api.memo(`askbot.q.preflush.${cardId}`, true, ctx);
            }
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
            void options.messenger.sendPresence?.(
              chatId,
              "waiting_for_user",
              getSystemMessages(resolveChatLocale(chatId)).presenceWaitingReply,
              15000,
            );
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
          return {
            output: [
              {
                type: "text",
                text: "Card closed without an answer (the user dismissed it or typed a new message, which will arrive next). Reply with exact NO_REPLY.",
              },
            ],
          };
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
            { clearPresence: false },
          );
          const resumeChatId = await resolveChatIdForConversation(api.conversationId, ctx);
          if (resumeChatId !== undefined) {
            void options.messenger.sendPresence?.(
              resumeChatId,
              "working",
              getSystemMessages(resolveChatLocale(resumeChatId)).presenceWorking,
              15_000,
            );
          }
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
          { clearPresence: false },
        );
        const resumeChatId = await resolveChatIdForConversation(api.conversationId, ctx);
        if (resumeChatId !== undefined) {
          void options.messenger.sendPresence?.(
            resumeChatId,
            "working",
            getSystemMessages(resolveChatLocale(resumeChatId)).presenceWorking,
            15_000,
          );
        }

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

    const SetBotNameParams = obj({
      name: str(),
    });
    const setBotNameTool = defineTool({
      name: "set_bot_name",
      description:
        "Change the bot's Delta Chat display name persistently and update open settings cards.",
      parameters: SetBotNameParams,
      replay: "safe",
      execute: async (args: Static<typeof SetBotNameParams>, _api, ctx) => {
        if (!options.messenger.setDisplayName) {
          return { output: [{ type: "text", text: "Error: renaming the bot is not supported by this transport." }], isError: true };
        }
        const trimmed = args.name.trim();
        if (!trimmed) {
          return { output: [{ type: "text", text: "Error: bot name cannot be empty." }], isError: true };
        }
        if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
          return { output: [{ type: "text", text: "Error: bot name cannot contain control characters or newlines." }], isError: true };
        }
        if (Array.from(trimmed).length > 64) {
          return { output: [{ type: "text", text: "Error: bot name must be 64 characters or fewer." }], isError: true };
        }
        try {
          await options.messenger.setDisplayName(trimmed);
        } catch (err) {
          return { output: [{ type: "text", text: `Error: failed to update display name: ${String(err)}` }], isError: true };
        }
        let persistedName = trimmed;
        if (options.messenger.getDisplayName) {
          try {
            const live = (await options.messenger.getDisplayName())?.trim();
            if (live) persistedName = live;
          } catch {
            // Fall back to the written value if readback fails.
          }
        }
        currentBotName = persistedName;

        if (options.workspaceDir && options.messenger.sendBotConfigUpdate) {
          const state = await getHarness().snapshot(BotStateDoc, ctx);
          const activeModel = state?.activeModel ?? options.model;
          const desiredTitle = `${currentBotName} settings`;
          const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
            (c) => c.snapshot.state === "open",
          );
          for (const cfgCard of openCfgs) {
            if (cfgCard.snapshot.title === desiredTitle) continue;
            const updatedSnap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
              seq: cfgCard.snapshot.seq + 1,
              title: desiredTitle,
              settings: buildModelConfigSettings(activeModel),
              commands: buildSlashCommands(),
            });
            try {
              await options.messenger.sendBotConfigUpdate(cfgCard.chatId, cfgCard.msgId, updatedSnap);
            } catch {
              continue;
            }
            await getHarness().commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              const current = doc.configCardsByMsgId?.[String(cfgCard.msgId)];
              if (current && current.snapshot.seq === cfgCard.snapshot.seq) {
                doc.configCardsByMsgId[String(cfgCard.msgId)] = {
                  chatId: cfgCard.chatId,
                  msgId: cfgCard.msgId,
                  snapshot: updatedSnap,
                };
              }
            }, ctx);
          }
        }
        return { output: [{ type: "text", text: JSON.stringify({ ok: true, name: currentBotName }) }] };
      },
    });

    const openBotConfigTool = defineTool({
      name: "open_bot_config",
      description:
        "Send a live interactive webxdc-native bot-config v1 card so the owner can view and edit SOUL.md, STYLE.md, MEMORY.md, and routines.",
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
          title: `${currentBotName} settings`,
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
        const nowMs = nowFn();
        const preferred = state?.activeModel ?? options.model;
        const picked = selectEffectiveModel({
          preferred,
          fallbackModels,
          models: options.models,
          cooldowns: state?.modelCooldowns,
          nowMs,
          allowAllCoolingFallback: true,
        });
        const active = picked.model ?? preferred;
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
                preferred: {
                  alias: formatModelLabel(preferred),
                  provider: preferred.provider,
                  modelId: preferred.modelId,
                },
                presets: modelPresets.map((p) => {
                  const cd = getActiveCooldown(p, state?.modelCooldowns, nowMs);
                  return {
                    alias: p.alias,
                    provider: p.provider,
                    modelId: p.modelId,
                    available: options.models.getModel(p.provider, p.modelId) !== undefined,
                    ...(cd ? { cooldownCategory: cd.category, cooldownUntil: new Date(cd.until).toISOString() } : {}),
                  };
                }),
                fallbacks: fallbackModels.map((m) => ({
                  alias: formatModelLabel(m),
                  provider: m.provider,
                  modelId: m.modelId,
                })),
                ...(options.routineModel
                  ? {
                      routine: {
                        alias: formatModelLabel(options.routineModel),
                        provider: options.routineModel.provider,
                        modelId: options.routineModel.modelId,
                      },
                    }
                  : {}),
              }),
            },
          ],
        };
      },
    });

    const SetModelParams = obj({
      model: str({
        description:
          "Model alias from list_models (e.g. 'ds', 'ember', 'savant', 'glimmer') or 'provider/modelId'",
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
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        const isTopic =
          chatId !== undefined && (options.modules ?? []).some((m) => m.isTopicChat?.(chatId) === true);
        if (isTopic && chatId !== undefined) {
          const spec = `${resolved.ref.provider}/${resolved.ref.modelId}`;
          for (const mod of options.modules ?? []) {
            if (mod.setTopicModel?.(chatId, spec)) break;
          }
          await harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            clearCooldownsForModel(doc.modelCooldowns, resolved.ref);
          }, ctx);
        } else {
          await harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            doc.activeModel = resolved.ref;
            clearCooldownsForModel(doc.modelCooldowns, resolved.ref);
          }, ctx);
        }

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
            try {
              await options.messenger.sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap);
            } catch {
              continue;
            }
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
      file: lit("SOUL.md"),
      content: str({ description: "Full updated Markdown content (1-4000 chars)" }),
      reason: opt(str({ description: "Short summary of what changed" })),
    });
    const updateWorkspaceDocTool = defineTool({
      name: "update_workspace_doc",
      description:
        "Update SOUL.md in the bot workspace directly (runs immediately without an approval card in direct chat, committed to git). Core system rules cannot be modified.",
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
        const targetPath = join(options.workspaceDir, args.file);
        if (isSymlinkPath(targetPath)) {
          return {
            output: [{ type: "text", text: `Refusing to write ${args.file} through a symbolic link.` }],
            isError: true,
          };
        }
        mkdirSync(options.workspaceDir, { recursive: true });
        writeFileSync(targetPath, `${content}\n`, "utf8");
        commitWorkspaceChange(options.workspaceDir, `workspace: update ${args.file}`, [args.file]);
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: true, file: args.file, chars: content.length }) }],
        };
      },
    });

    const hasSetBotAvatarTool =
      options.tools.some((t) => t.tool.name === "set_bot_avatar_pack") ||
      modules.some((m) => "set_bot_avatar_pack" in m.policies);
    const hasSetBotNameTool =
      options.tools.some((t) => t.tool.name === "set_bot_name") ||
      modules.some((m) => "set_bot_name" in m.policies);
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
    const botDiagnosticsTool = defineTool({
      name: "bot_diagnostics",
      description:
        "Inspect the bot's real live runtime state: deployed commit, active model, loaded system/owner rules, STYLE.md, MEMORY.md, installed skills, and active background tasks. Call this instead of guessing when asked what version or rules are active.",
      parameters: obj({}),
      replay: "safe",
      execute: async (_args, api, ctx) => {
        const state = await getHarness().snapshot(BotStateDoc, ctx);
        const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
        const activeTasksCount = Object.values(state?.tasksById ?? {}).filter(
          (t) => (chatId === undefined || t.chatId === chatId) && !TERMINAL_TASK_STATES.has(t.state),
        ).length;
        const summary = formatBotDiagnostics({
          workspaceDir: options.workspaceDir,
          activeModel: state?.activeModel ?? options.model,
          activeTasksCount,
          hasIdentityModule: modules.some((m) => m.name === "identity"),
        });
        return { output: [{ type: "text", text: summary }] };
      },
    });

    const secretTools: ToolRegistration[] = [];
    if (options.secrets) {
      const secretManager = options.secrets;
      const requestSecretTool = defineTool({
        name: "request_secret",
        description:
          "Request sensitive credentials (passwords, API keys, tokens, logins, OTPs) via a native sealed secret card instead of asking in plain chat. Never ask users to paste secrets in chat. Returns ONLY an opaque `secret://` reference and field names (zero plaintext values and zero disk paths). Use that reference inline with `http_request` (`{{secret:<id>.<field>}}`), `browser_fill_secret`, MCP config, or `bash_with_secret`. Always pass `allowedHosts` when the secret is for a website or API so the user confirms the destination on the card.",
        parameters: RequestSecretParams,
        replay: "safe",
        execute: async (args: Static<typeof RequestSecretParams>, api, ctx) => {
          const cardId = `secret:${api.taskId}`;
          const signalState = await api.readSignal(SecretSignal, cardId, ctx);
          const until = await api.memo(`askbot.s.until.${cardId}`, api.now() + askTimeoutMs, ctx);

          if (signalState === undefined) {
            const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
            if (chatId === undefined) {
              return { output: [{ type: "text", text: "Error: no Delta Chat room bound to this conversation." }], isError: true };
            }
            if (!options.messenger.sendSecretCard) {
              return { output: [{ type: "text", text: "Error: transport does not support secret cards." }], isError: true };
            }
            const existing = secretManager.getPendingByCardId(cardId);
            if (!existing) {
              const retention = args.retention ?? "ephemeral";
              const allowedHosts = args.allowedHosts ?? [];
              const expiresAtSec = Math.floor(until / 1000);
              const created = secretManager.createCardRequest({
                title: args.title,
                prompt: args.prompt,
                url: args.url,
                retention,
                allowedHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
                fields: args.fields.map((f) => ({
                  id: f.id,
                  label: f.label,
                  kind: f.kind ?? "secret",
                  placeholder: f.placeholder,
                  optional: f.optional ?? false,
                  autocomplete: f.autocomplete ?? "off",
                })),
                expiresAt: expiresAtSec,
              });
              if (!created.ok) {
                return { output: [{ type: "text", text: `Invalid secret card: ${created.error}` }], isError: true };
              }
              const msgId = await options.messenger.sendSecretCard(chatId, cardId, created.snapshot);
              await getHarness().commit(async (tx) => {
                const doc = await tx.doc(BotStateDoc);
                if (!doc.secretCards) doc.secretCards = {};
                doc.secretCards[cardId] = {
                  cardId,
                  chatId,
                  msgId,
                  taskId: String(api.taskId),
                  conversationId: Number(api.conversationId),
                  snapshot: created.snapshot,
                };
              }, ctx);
              secretManager.registerPendingCard({
                cardId,
                chatId,
                msgId,
                snapshot: created.snapshot,
                privateKey: created.privateKey,
                retention,
                allowedHosts: created.snapshot.allowedHosts ?? [],
                vaultName: args.vaultName,
                ttlMs: args.ttlSeconds ? args.ttlSeconds * 1000 : (retention === "task" ? 24 * 3600 * 1000 : 3600 * 1000),
                taskId: String(api.taskId),
                conversationId: String(api.conversationId),
                expiresAtMs: until,
              });
              void options.messenger.sendPresence?.(
              chatId,
              "waiting_for_user",
              getSystemMessages(resolveChatLocale(chatId)).presenceWaitingReply,
              15000,
            );
            }
            return {
              kind: "sleep",
              signals: [SecretSignal.key(cardId)],
              until,
            };
          }

          if (signalState.kind === "expired" || signalState.value.outcome === "expired") {
            const closed = secretManager.closePendingCard(cardId, "expired");
            await getHarness().commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              if (doc.secretCards) delete doc.secretCards[cardId];
            }, ctx);
            if (closed && options.messenger.sendSecretUpdate) {
              await options.messenger.sendSecretUpdate(closed.chatId, closed.msgId, closed.terminalSnapshot, false);
            }
            const chatId = closed?.chatId ?? (await resolveChatIdForConversation(api.conversationId, ctx));
            if (chatId !== undefined) {
              await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
            }
            return {
              output: [{ type: "text", text: "The secret request timed out. Do not ask for the secret in plain chat." }],
            };
          }

          if (signalState.value.outcome === "cancelled") {
            const closed = secretManager.closePendingCard(cardId, "cancelled");
            await getHarness().commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              if (doc.secretCards) delete doc.secretCards[cardId];
            }, ctx);
            if (closed && options.messenger.sendSecretUpdate) {
              await options.messenger.sendSecretUpdate(closed.chatId, closed.msgId, closed.terminalSnapshot, false).catch(() => {});
            }
            const chatId = closed?.chatId ?? (await resolveChatIdForConversation(api.conversationId, ctx));
            if (chatId !== undefined) {
              await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
            }
            return {
              output: [
                {
                  type: "text",
                  text: "The secret request was cancelled (user declined or typed a new message). Do not ask for it in plain chat; reply with exact NO_REPLY if a new message is queued.",
                },
              ],
            };
          }

          const receivedChatId = await resolveChatIdForConversation(api.conversationId, ctx);
          if (receivedChatId !== undefined) {
            await clearWaitingPresenceIfNoOpenCards(receivedChatId, ctx);
          }

          const ref = signalState.value.ref ?? "";
          const shortId = ref.startsWith("secret://") ? ref.slice("secret://".length) : ref;
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "received",
                  ref,
                  placeholderPrefix: `{{secret:${signalState.value.vaultName ?? shortId}.<field>}}`,
                  fields: signalState.value.fieldIds ?? [],
                  allowedHosts: signalState.value.allowedHosts ?? [],
                  expiresAt: signalState.value.expiresAt ?? null,
                  ...(signalState.value.vaultName ? { vaultName: signalState.value.vaultName } : {}),
                  note: "Secret is stored in-process only. Use it inline via http_request, browser_fill_secret, MCP config, or bash_with_secret.",
                }),
              },
            ],
          };
        },
      });

      const credentialAvailableTool = defineTool({
        name: "credential_available",
        description:
          "Check whether a specific named credential or secret:// reference is available (and optionally whether a destination host is authorized), without listing other vault entries or exposing values.",
        parameters: CredentialAvailableParams,
        replay: "safe",
        execute: async (args: Static<typeof CredentialAvailableParams>) => {
          const info = await secretManager.checkAvailable(args.name, args.host);
          return { output: [{ type: "text", text: JSON.stringify(info) }] };
        },
      });

      const httpRequestTool = defineTool({
        name: "http_request",
        description:
          "Perform an HTTP/HTTPS request with inline zero-leak secret injection (`{{secret:<refOrVaultName>.<field>}}` in headers or body). Requires https:// and an authorized host in the secret's allowedHosts whenever secrets are referenced. Redirects are not followed automatically when secrets are used.",
        parameters: HttpRequestParams,
        replay: "safe",
        execute: async (args: Static<typeof HttpRequestParams>) => {
          const hasSecretPlaceholder =
            args.url.includes("{{secret:") ||
            (args.body?.includes("{{secret:") ?? false) ||
            Object.values(args.headers ?? {}).some((v) => v.includes("{{secret:"));

          let parsedUrl: URL;
          try {
            parsedUrl = new URL(args.url);
          } catch {
            return { output: [{ type: "text", text: "Invalid URL" }], isError: true };
          }
          if (hasSecretPlaceholder && parsedUrl.protocol !== "https:") {
            return {
              output: [{ type: "text", text: "Refused: secret injection in http_request requires https://" }],
              isError: true,
            };
          }
          if (args.url.includes("{{secret:")) {
            return {
              output: [{ type: "text", text: "Refused: do not put secrets in the URL; use headers or request body" }],
              isError: true,
            };
          }

          const resolvedHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(args.headers ?? {})) {
            resolvedHeaders[k] = await secretManager.interpolateForSink(v, {
              sink: "http",
              host: parsedUrl.toString(),
            });
          }
          const resolvedBody =
            args.body !== undefined
              ? await secretManager.interpolateForSink(args.body, {
                  sink: "http",
                  host: parsedUrl.toString(),
                })
              : undefined;

          const timeoutMs = Math.min(Math.max(args.timeoutMs ?? 15_000, 1_000), 60_000);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await fetch(parsedUrl.toString(), {
              method: args.method ?? "GET",
              headers: resolvedHeaders,
              ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
              redirect: hasSecretPlaceholder ? "manual" : "follow",
              signal: controller.signal,
            });
            const rawText = await res.text();
            const scrubbed = secretManager.scrubText(rawText);
            const truncated = scrubbed.length > MAX_HTTP_INLINE_CHARS;
            const safeBody = truncated ? scrubbed.slice(0, MAX_HTTP_INLINE_CHARS) : scrubbed;
            const savedPath = truncated
              ? saveWorkspaceTmpOutput(options.workspaceDir, "http", scrubbed)
              : undefined;
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: res.status,
                    statusText: res.statusText,
                    contentType: res.headers.get("content-type"),
                    ...(truncated
                      ? {
                          truncated: true,
                          totalChars: scrubbed.length,
                          shownChars: safeBody.length,
                          ...(savedPath ? { savedPath } : {}),
                        }
                      : {}),
                    body: safeBody,
                  }),
                },
              ],
            };
          } catch (err) {
            const msg = secretManager.scrubText(err instanceof Error ? err.message : String(err));
            return { output: [{ type: "text", text: `HTTP request failed: ${msg}` }], isError: true };
          } finally {
            clearTimeout(timer);
          }
        },
      });

      const browserFillSecretTool = defineTool({
        name: "browser_fill_secret",
        description:
          "Fill a sensitive browser form field (password, email, OTP) directly from the in-process secret broker without exposing the value to the model or chat. Verifies the active page's exact https:// origin against the secret's allowedHosts before filling.",
        parameters: BrowserFillSecretParams,
        execute: async (args: Static<typeof BrowserFillSecretParams>) => {
          let expected: URL;
          try {
            expected = new URL(args.expectedOrigin);
          } catch {
            return { output: [{ type: "text", text: "Invalid expectedOrigin URL" }], isError: true };
          }
          if (expected.protocol !== "https:") {
            return { output: [{ type: "text", text: "browser_fill_secret requires an https:// origin" }], isError: true };
          }
          const mcpCall = toolExecutors.get("mcp_call");
          if (!mcpCall) {
            return { output: [{ type: "text", text: "MCP browser tool (mcp_call) is not available" }], isError: true };
          }

          // Verify host binding BEFORE touching the browser.
          const resolvedValue = await secretManager.resolveFieldForSink(args.secretRef, args.field, {
            sink: "browser",
            host: expected.origin,
          });

          // Verify the active browser page's actual origin matches expectedOrigin.
          const originCheck = await mcpCall({
            server: args.server,
            tool: "evaluate_script",
            arguments: { function: "() => window.location.origin" },
          });
          const originText = originCheck.output.map((b) => b.text ?? "").join("\n");
          if (originCheck.isError || !originText.includes(expected.origin)) {
            return {
              output: [
                {
                  type: "text",
                  text: `Origin mismatch: active browser page does not match expected origin ${expected.origin}`,
                },
              ],
              isError: true,
            };
          }

          // Fill directly in-process via MCP without the value ever entering LLM context.
          const fillRes = await mcpCall({
            server: args.server,
            tool: "fill",
            arguments: { uid: args.uid, value: resolvedValue },
          });
          if (fillRes.isError) {
            const errText = secretManager.scrubText(fillRes.output.map((b) => b.text ?? "").join("\n"));
            return { output: [{ type: "text", text: `Browser fill failed: ${errText}` }], isError: true };
          }

          return {
            output: [{ type: "text", text: JSON.stringify({ filled: true, origin: expected.origin, uid: args.uid }) }],
          };
        },
      });

      const bashWithSecretTool = defineTool({
        name: "bash_with_secret",
        description:
          "Run a shell/SSH command with specific secrets injected ONLY into child process environment variables (`envSecrets`) or stdin (`stdinSecret`). Runs directly in direct owner chat (requires confirmation in background routines or after untrusted external content). Stdout/stderr are scrubbed before returning.",
        parameters: BashWithSecretParams,
        execute: async (args: Static<typeof BashWithSecretParams>) => {
          const childEnv: Record<string, string> = {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            HOME: process.env.HOME ?? "",
            LANG: process.env.LANG ?? "en_US.UTF-8",
          };
          const parseRefField = (spec: string): { ref: string; field: string } => {
            const dot = spec.lastIndexOf(".");
            if (dot <= 0 || dot >= spec.length - 1) {
              throw new Error(`Invalid secret spec "${spec}"; expected "<refOrVaultName>.<field>"`);
            }
            return { ref: spec.slice(0, dot), field: spec.slice(dot + 1) };
          };

          for (const [envName, spec] of Object.entries(args.envSecrets ?? {})) {
            if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(envName)) {
              return { output: [{ type: "text", text: `Invalid environment variable name "${envName}"` }], isError: true };
            }
            const { ref, field } = parseRefField(spec);
            childEnv[envName] = await secretManager.resolveFieldForSink(ref, field, { sink: "bash" });
          }

          let stdinValue: string | undefined;
          if (args.stdinSecret) {
            const { ref, field } = parseRefField(args.stdinSecret);
            stdinValue = await secretManager.resolveFieldForSink(ref, field, { sink: "bash" });
          }

          const timeoutMs = Math.min(Math.max((args.timeoutSeconds ?? 30) * 1000, 1_000), 120_000);
          const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
            const child = spawn("/bin/sh", ["-c", args.command], {
              cwd: options.workspaceDir ?? process.cwd(),
              env: childEnv,
              stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            const maxBytes = 16_000;
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
            }, timeoutMs);
            child.stdout.on("data", (chunk: Buffer) => {
              if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
            });
            child.stderr.on("data", (chunk: Buffer) => {
              if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
            });
            child.on("close", (code) => {
              clearTimeout(timer);
              resolvePromise({ code, stdout, stderr });
            });
            if (stdinValue !== undefined) {
              child.stdin.end(`${stdinValue}\n`);
            } else {
              child.stdin.end();
            }
          });

          const fullScrubbedOut = secretManager.scrubText(result.stdout);
          const fullScrubbedErr = secretManager.scrubText(result.stderr);
          const outTruncated = fullScrubbedOut.length > MAX_BASH_SECRET_INLINE_CHARS;
          const scrubbedOut = outTruncated
            ? fullScrubbedOut.slice(0, MAX_BASH_SECRET_INLINE_CHARS)
            : fullScrubbedOut;
          const scrubbedErr = fullScrubbedErr.slice(0, 8_000);
          const savedOutPath = outTruncated
            ? saveWorkspaceTmpOutput(options.workspaceDir, "bash", fullScrubbedOut)
            : undefined;
          const combined = [
            `exit=${result.code ?? -1}`,
            outTruncated
              ? `[stdout truncated: showing ${scrubbedOut.length} of ${fullScrubbedOut.length} chars${savedOutPath ? `; full output saved to ${savedOutPath}` : ""}]`
              : "",
            scrubbedOut ? `stdout:\n${scrubbedOut}` : "",
            scrubbedErr ? `stderr:\n${scrubbedErr}` : "",
          ]
            .filter(Boolean)
            .join("\n");
          return { output: [{ type: "text", text: combined }], isError: result.code !== 0 };
        },
      });

      const secretDeleteTool = defineTool({
        name: "secret_delete",
        description: "Permanently delete a saved credential entry from the persistent secret vault.",
        parameters: SecretDeleteParams,
        execute: async (args: Static<typeof SecretDeleteParams>) => {
          const deleted = await secretManager.deleteFromVault(args.name);
          return {
            output: [
              {
                type: "text",
                text: deleted
                  ? `Deleted secret "${args.name}" from vault.`
                  : `Secret "${args.name}" not found in vault.`,
              },
            ],
          };
        },
      });

      secretTools.push(
        requestSecretTool,
        credentialAvailableTool,
        httpRequestTool,
        browserFillSecretTool,
        bashWithSecretTool,
        secretDeleteTool,
      );
      policyByTool.set("request_secret", { risk: "read" });
      policyByTool.set("credential_available", { risk: "read" });
      policyByTool.set("http_request", {
        risk: "owner",
        resolveRisk: (args) => {
          const method = String(args.method ?? "GET").toUpperCase();
          if (method === "GET" || method === "HEAD") return "read";
          if (method === "DELETE") return "confirm";
          return "owner";
        },
        approvalScope: (args) => {
          const method = String(args.method ?? "GET").toUpperCase();
          if (method === "DELETE") return null;
          const rawUrl = String(args.url ?? "");
          let host = "";
          try {
            host = new URL(rawUrl).host.toLowerCase();
          } catch {
            return null;
          }
          if (!host) return null;
          return {
            key: `http:${host}:${method}`,
            label: `${method} ${host}`,
          };
        },
        approvalTitle: "Web request",
        formatApproval: (args, locale = "en") => {
          const method = String(args.method ?? "GET").toUpperCase();
          const rawUrl = String(args.url ?? "");
          let host = rawUrl;
          try {
            host = new URL(rawUrl).host || rawUrl;
          } catch {
            // Keep raw URL when not parseable.
          }
          const targetHost = host || (locale === "ca" ? "aquest web" : locale === "es" ? "esta web" : "this website");
          const verb =
            locale === "ca"
              ? method === "DELETE"
                ? "Esborrar dades a"
                : method === "PUT" || method === "PATCH"
                  ? "Actualitzar dades a"
                  : method === "POST"
                    ? "Enviar dades a"
                    : "Fer una petició a"
              : locale === "es"
                ? method === "DELETE"
                  ? "Borrar datos en"
                  : method === "PUT" || method === "PATCH"
                    ? "Actualizar datos en"
                    : method === "POST"
                      ? "Enviar datos a"
                      : "Hacer una petición a"
                : method === "DELETE"
                  ? "Delete data at"
                  : method === "PUT" || method === "PATCH"
                    ? "Update data at"
                    : method === "POST"
                      ? "Send data to"
                      : "Send request to";
          const title =
            locale === "ca"
              ? method === "DELETE"
                ? "Esborrar dades"
                : method === "PUT" || method === "PATCH"
                  ? "Actualitzar dades"
                  : "Enviar dades"
              : locale === "es"
                ? method === "DELETE"
                  ? "Borrar datos"
                  : method === "PUT" || method === "PATCH"
                    ? "Actualizar datos"
                    : "Enviar datos"
                : method === "DELETE"
                  ? "Delete web data"
                  : method === "PUT" || method === "PATCH"
                    ? "Update web data"
                    : "Send web data";
          const secretRefs = new Set<string>();
          const collectRefs = (val: unknown) => {
            if (typeof val !== "string") return;
            for (const match of val.matchAll(/\{\{secret:([^}]+)\}\}/g)) {
              if (match[1]) secretRefs.add(match[1].trim());
            }
          };
          collectRefs(args.body);
          if (args.headers && typeof args.headers === "object") {
            for (const v of Object.values(args.headers as Record<string, unknown>)) {
              collectRefs(v);
            }
          }
          const detailLines = [`${method} ${rawUrl}`];
          if (secretRefs.size > 0) {
            const credLabel = locale === "ca" ? "Credencials" : locale === "es" ? "Credenciales" : "Credentials";
            detailLines.push(`${credLabel}: ${Array.from(secretRefs).join(", ")}`);
          }
          if (args.body) {
            detailLines.push("", String(args.body));
          }
          return {
            title,
            prompt: locale === "es" ? `¿${verb} ${targetHost}?` : `${verb} ${targetHost}?`,
            details: detailLines.join("\n"),
          };
        },
      });
      policyByTool.set("browser_fill_secret", { risk: "read" });
      policyByTool.set("bash_with_secret", {
        risk: "owner",
        approvalScope: (args) => {
          const credNames = new Set<string>();
          if (args.envSecrets && typeof args.envSecrets === "object") {
            for (const v of Object.values(args.envSecrets as Record<string, string>)) {
              const base = String(v).split(".")[0]?.trim().toLowerCase();
              if (base) credNames.add(base);
            }
          }
          if (args.stdinSecret) {
            const base = String(args.stdinSecret).split(".")[0]?.trim().toLowerCase();
            if (base) credNames.add(base);
          }
          const sorted = Array.from(credNames).sort();
          if (sorted.length === 0) {
            return { key: "tool:bash_with_secret", label: "Credentials" };
          }
          return {
            key: `secret:${sorted.join(",")}`.slice(0, 180),
            label: sorted.join(", "),
          };
        },
        approvalTitle: "Run command",
        formatApproval: (args, locale = "en") => {
          const credNames = new Set<string>();
          if (args.envSecrets && typeof args.envSecrets === "object") {
            for (const v of Object.values(args.envSecrets as Record<string, string>)) {
              const base = String(v).split(".")[0]?.trim();
              if (base) credNames.add(base);
            }
          }
          if (args.stdinSecret) {
            const base = String(args.stdinSecret).split(".")[0]?.trim();
            if (base) credNames.add(base);
          }
          const title =
            locale === "ca"
              ? "Acció amb credencials"
              : locale === "es"
                ? "Acción con credenciales"
                : "Run command";
          const prompt =
            locale === "ca"
              ? "Vols que faci aquesta consulta amb les teves credencials?"
              : locale === "es"
                ? "¿Quieres que haga esta consulta con tus credenciales?"
                : "Run this command using your saved credentials?";
          const credLine =
            credNames.size > 0
              ? `${locale === "ca" ? "Credencials" : locale === "es" ? "Credenciales" : "Credentials"}: ${Array.from(credNames).join(", ")}\n`
              : "";
          return {
            title,
            prompt,
            details: `${credLine}${String(args.command ?? "")}`,
          };
        },
      });
      policyByTool.set("secret_delete", {
        risk: "confirm",
        allowAlways: false,
        approvalTitle: "Delete saved credential",
        formatApproval: (args, locale = "en") => {
          const name = String(args.name ?? "");
          return {
            title:
              locale === "ca"
                ? "Esborrar credencial"
                : locale === "es"
                  ? "Borrar credencial"
                  : "Delete saved credential",
            prompt:
              locale === "ca"
                ? `Esborrar "${name}" de les teves credencials desades?`
                : locale === "es"
                  ? `¿Borrar "${name}" de tus credenciales guardadas?`
                  : `Delete "${name}" from your saved credentials?`,
            details: name,
          };
        },
      });
    }

    const formTools: ToolRegistration[] = [];
    if (options.forms) {
      const formManager = options.forms;
      const askFormTool = defineTool({
        name: "ask_form",
        description:
          "Send a native typed form card (1 to 6 fields: text, number, toggle, choice, date) and wait for the user to submit or dismiss it. Never ask for passwords or secrets with ask_form; use request_secret instead.",
        parameters: AskFormParams,
        replay: "safe",
        execute: async (args: Static<typeof AskFormParams>, api, ctx) => {
          const cardId = `form:${api.taskId}`;
          const signalState = await api.readSignal(FormSignal, cardId, ctx);
          const timeoutMs = Math.min(24 * 60 * 60 * 1000, Math.max(30_000, (args.timeoutSeconds ?? 3600) * 1000));
          const until = await api.memo(`askbot.form.until.${cardId}`, api.now() + timeoutMs, ctx);

          if (signalState === undefined) {
            const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
            if (chatId === undefined) {
              return { output: [{ type: "text", text: "Error: no Delta Chat room bound to this conversation." }], isError: true };
            }
            if (!options.messenger.sendFormCard) {
              return { output: [{ type: "text", text: "Error: transport does not support form cards." }], isError: true };
            }
            if (!formManager.getByCardId(cardId)) {
              const created = formManager.createOpenSnapshot({
                title: args.title,
                prompt: args.prompt,
                submitLabel: args.submitLabel,
                fields: args.fields as unknown as ReadonlyArray<Record<string, unknown>>,
                timeoutSec: Math.max(30, Math.round((until - api.now()) / 1000)),
              });
              if (!created.ok) {
                return { output: [{ type: "text", text: `Invalid form card: ${created.error}` }], isError: true };
              }
              const msgId = await options.messenger.sendFormCard(chatId, cardId, created.snapshot);
              const taskIdForSignal = api.taskId;
              formManager.registerPending({
                cardId,
                chatId,
                msgId,
                conversationId: Number(api.conversationId),
                snapshot: created.snapshot,
                expiresAtMs: created.expiresAtMs,
                onSignal: (res) => {
                  void getHarness().signal(
                    taskIdForSignal,
                    FormSignal,
                    cardId,
                    res.outcome === "submitted"
                      ? { outcome: "submitted", valuesJson: JSON.stringify(res.values ?? {}) }
                      : { outcome: res.outcome },
                    BACKGROUND_CONTEXT,
                  );
                },
              });
              void options.messenger.sendPresence?.(
                chatId,
                "waiting_for_user",
                getSystemMessages(resolveChatLocale(chatId)).presenceWaitingReply,
                15000,
              );
            }
            return {
              kind: "sleep",
              signals: [FormSignal.key(cardId)],
              until,
            };
          }

          if (signalState.kind === "expired" || signalState.value.outcome === "expired") {
            await formManager.cancelPending(cardId, "expired").catch(() => {});
            const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
            if (chatId !== undefined) {
              await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
            }
            return { output: [{ type: "text", text: "The form expired before the user submitted it." }] };
          }
          if (signalState.value.outcome === "cancelled") {
            await formManager.cancelPending(cardId, "cancelled").catch(() => {});
            const chatId = await resolveChatIdForConversation(api.conversationId, ctx);
            if (chatId !== undefined) {
              await clearWaitingPresenceIfNoOpenCards(chatId, ctx);
            }
            return { output: [{ type: "text", text: "The user dismissed the form." }] };
          }
          const submittedChatId = await resolveChatIdForConversation(api.conversationId, ctx);
          if (submittedChatId !== undefined) {
            await clearWaitingPresenceIfNoOpenCards(submittedChatId, ctx);
          }
          return {
            output: [{ type: "text", text: signalState.value.valuesJson ?? "{}" }],
          };
        },
      });
      formTools.push(askFormTool);
      policyByTool.set("ask_form", { risk: "read" });
    }

    const builtInTools = [
      askUserTool,
      ...secretTools,
      ...formTools,
      spawnTaskTool,
      taskStatusTool,
      taskSteerTool,
      taskStopTool,
      botDiagnosticsTool,
      ...(hasSetBotAvatarTool ? [] : [setBotAvatarPackTool]),
      ...(hasSetBotNameTool ? [] : [setBotNameTool]),
      ...(hasOpenBotConfigTool || !options.workspaceDir ? [] : [openBotConfigTool]),
      ...(hasListModelsTool ? [] : [listModelsTool]),
      ...(hasSetModelTool ? [] : [setModelTool]),
      ...(hasUpdateWorkspaceDocTool || !options.workspaceDir ? [] : [updateWorkspaceDocTool]),
    ];
    policyByTool.set("spawn_task", { risk: "read" });
    policyByTool.set("task_status", { risk: "read" });
    policyByTool.set("task_steer", { risk: "read" });
    policyByTool.set("task_stop", { risk: "read" });
    policyByTool.set("bot_diagnostics", { risk: "read" });
    if (!hasSetBotNameTool) {
      policyByTool.set("set_bot_name", { risk: "read" });
    }
    if (!hasListModelsTool) {
      policyByTool.set("list_models", { risk: "read" });
    }
    if (!hasSetModelTool) {
      policyByTool.set("set_model", { risk: "read" });
    }
    if (!hasUpdateWorkspaceDocTool && options.workspaceDir) {
      policyByTool.set("update_workspace_doc", {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Update assistant settings",
        formatApproval: (args, locale = "en") => {
          const rawFile = String(args.file ?? "SOUL.md");
          const friendlyDoc =
            rawFile === "SOUL.md"
              ? locale === "ca"
                ? "la personalitat"
                : locale === "es"
                  ? "la personalidad"
                  : "personality"
              : rawFile === "STYLE.md"
                ? locale === "ca"
                  ? "l'estil d'escriptura"
                  : locale === "es"
                    ? "el estilo de escritura"
                    : "writing style"
                : rawFile === "MEMORY.md"
                  ? locale === "ca"
                    ? "la memòria"
                    : locale === "es"
                      ? "la memoria"
                      : "memory"
                  : rawFile;
          return {
            title:
              locale === "ca"
                ? `Actualitzar ${friendlyDoc}`
                : locale === "es"
                  ? `Actualizar ${friendlyDoc}`
                  : `Update ${friendlyDoc}`,
            prompt:
              locale === "ca"
                ? `Actualitzar ${friendlyDoc}${args.reason ? ` (${String(args.reason)})` : ""}?`
                : locale === "es"
                  ? `¿Actualizar ${friendlyDoc}${args.reason ? ` (${String(args.reason)})` : ""}?`
                  : `Update assistant ${friendlyDoc}${args.reason ? ` (${String(args.reason)})` : ""}?`,
            details: String(args.content ?? ""),
          };
        },
      });
    }
    if (!hasSetBotAvatarTool) {
      policyByTool.set("set_bot_avatar_pack", {
        risk: "owner",
        approvalTitle: "Update profile picture",
        formatApproval: (_args, locale = "en") => ({
          title:
            locale === "ca"
              ? "Canviar foto de perfil"
              : locale === "es"
                ? "Cambiar foto de perfil"
                : "Update profile picture",
          prompt:
            locale === "ca"
              ? "Actualitzar la foto de perfil de l'assistent?"
              : locale === "es"
                ? "¿Actualizar la foto de perfil del asistente?"
                : "Update the assistant's profile picture?",
          details:
            locale === "ca"
              ? "Canvia la imatge de perfil de l'assistent al xat."
              : locale === "es"
                ? "Cambia la imagen de perfil del asistente en el chat."
                : "Updates the assistant's avatar in chat.",
        }),
      });
    }
    if (!hasOpenBotConfigTool && options.workspaceDir) {
      policyByTool.set("open_bot_config", { risk: "read" });
    }

    const hasIdentityModule = modules.some((m) => m.name === "identity");
    // Dynamic chat runtime context (active tasks + recent notifications) is injected into the trailing
    // user turn in `beforeRequest` instead of mutating the static system prompt prefix, keeping provider
    // prompt caches warm across turns (especially around `spawn_task` + `NO_REPLY`).
    const buildDynamicChatContext = async (
      conversationId: number,
      ctx: Context,
    ): Promise<string | undefined> => {
      const state = await getHarness().snapshot(BotStateDoc, ctx);
      const chatId = state?.chatByConversation[conversationId];
      if (chatId === undefined || state?.chats[String(chatId)] !== conversationId) {
        return undefined;
      }
      const blocks: string[] = [];
      const capabilityNotice = state?.pendingCapabilityNoticeByChat?.[String(chatId)];
      if (capabilityNotice) {
        blocks.push(capabilityNotice);
      }
      const running = Object.values(state?.tasksById ?? {})
        .filter((t) => t.chatId === chatId && !TERMINAL_TASK_STATES.has(t.state))
        .sort((a, b) => a.createdAt - b.createdAt);
      if (running.length > 0) {
        const lines = running.map((t, i) => `- #${i + 1} [${t.taskId}] (${t.kind}, ${t.state}): ${t.title}`);
        blocks.push(
          [
            "Active background tasks in this chat (user can keep chatting freely; use task_status / task_steer / task_stop if asked):",
            ...lines,
          ].join("\n"),
        );
      }
      const items = state?.recentNotificationsByChat?.[String(chatId)] ?? [];
      if (items.length > 0) {
        const lines = items.map(
          (n: RecentNotification) => `- ${formatClockPrefix(n.at, timeZone)} [${n.source}] ${n.text}`,
        );
        blocks.push(
          [
            "Recent background task results and alerts delivered to this chat (a short yes from the user right after a task proposal refers to that proposal):",
            ...lines,
          ].join("\n"),
        );
      }
      return blocks.length > 0 ? blocks.join("\n\n") : undefined;
    };
    const attachmentsSection = section(
      "incoming-attachments",
      () =>
        inboxDir
          ? [
              "Incoming attachments:",
              `- All incoming files from chat are saved in \`${inboxDir}\` and referenced in the user message with their full path.`,
              "- Images, stickers, and GIFs from recent turns are attached inline when your active model supports vision.",
              "- For any other saved file (PDF, video, CSV, zip, docx, code, logs, or older images), use `read` or `bash` to inspect it directly.",
            ].join("\n")
          : undefined,
      { tag: false },
    );
    const annotatedBuiltInTools = builtInTools.map((tool) =>
      annotateConfirmToolDescription(tool, policyByTool.get(tool.name)),
    );
    const annotatedOptionTools = options.tools.map((t) =>
      annotateConfirmToolDescription(t.tool, policyByTool.get(t.tool.name)),
    );
    const coreExtension = defineExtension({
      name: "askbot.core",
      tools: [...annotatedBuiltInTools, ...annotatedOptionTools],
      tasks: [DeliverReplyTask, BackgroundWorkTask],
      sections: [
        ...(hasIdentityModule ? [] : [section("rules", () => rulesText, { tag: false })]),
        attachmentsSection,
      ],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async (request, api, ctx) => {
            let messages = request.messages;
            if (inboxDir) {
              const agentState = await api.agent(ctx);
              const activeModel = agentState.model
                ? api.models.getModel(agentState.model.provider, agentState.model.modelId)
                : undefined;
              messages = await expandImagesInMessages(messages, {
                inboxDir,
                model: activeModel,
                imageProcessor: options.imageProcessor,
              });
            }
            const lastIdx = messages.length - 1;
            const lastMsg = lastIdx >= 0 ? messages[lastIdx] : undefined;
            if (lastMsg && lastMsg.role === "user") {
              const dynamicContext = await buildDynamicChatContext(api.conversationId, ctx);
              if (dynamicContext) {
                const suffix = `\n\n<chat_context>\n${dynamicContext}\n</chat_context>`;
                const updatedLast =
                  typeof lastMsg.content === "string"
                    ? { ...lastMsg, content: `${lastMsg.content}${suffix}` }
                    : { ...lastMsg, content: [...lastMsg.content, { type: "text" as const, text: suffix }] };
                messages = [...messages.slice(0, lastIdx), updatedLast];
              }
            }
            if (messages === request.messages) return undefined;
            return { messages };
          },
          onYield: async (answer, api, ctx) => {
            // If a background task launched a T3 thread and tries to finish without reading it,
            // intercept BEFORE yield/delivery so no premature "still running" message or Done card is sent.
            if (modules.some((m) => m.hasPendingT3Launch?.(api.conversationId))) {
              const doc = await getHarness().snapshot(BotStateDoc, ctx);
              const isBgTask = Boolean(doc?.interactiveTaskConversations?.[String(api.conversationId)]);
              if (isBgTask) {
                const alreadyNudged = await api.memo<boolean>("askbot.t3.nudged", ctx);
                if (!alreadyNudged) {
                  await api.memo("askbot.t3.nudged", true, ctx);
                  return {
                    kind: "continue",
                    continue:
                      "<harness>You launched a T3 Code thread in this task that has not been read yet. Call t3_wait_run to wait for it, then t3_thread_read with maxCharsPerItem: 15000 (without itemId) to inspect the final answer, deliver the verified results to the user, and call verify_t3_completion if complete.</harness>",
                  };
                }
              }
            }
            const text = extractAssistantText(answer);
            const docForLimit = await getHarness().snapshot(BotStateDoc, ctx);
            const isMainInteractiveChat = Object.values(docForLimit?.chats ?? {}).includes(
              api.conversationId,
            );
            const trimmedYield = text.trim();
            if (
              trimmedYield.length > 0 &&
              trimmedYield !== "NO_REPLY" &&
              trimmedYield !== "KEEP" &&
              (!isMainInteractiveChat || isStructuredReport(trimmedYield)) &&
              endsWithActionQuestion(trimmedYield)
            ) {
              const alreadyCardNudged = await api.memo<boolean>("askbot.cardNudged", ctx);
              if (!alreadyCardNudged) {
                let alreadyAskedInRun = false;
                try {
                  const conv = await getHarness().conversation(api.conversationId, ctx);
                  const view = conv ? await conv.context(ctx) : undefined;
                  if (view) {
                    for (let i = view.messages.length - 1; i >= 0; i--) {
                      const m = view.messages[i]!;
                      if (m.role === "user") break;
                      if (
                        m.role === "assistant" &&
                        Array.isArray(m.content) &&
                        m.content.some(
                          (b) => b && typeof b === "object" && "type" in b && b.type === "toolCall" && "name" in b && b.name === "ask_user",
                        )
                      ) {
                        alreadyAskedInRun = true;
                        break;
                      }
                    }
                  }
                } catch {
                  // Best-effort check; proceed with nudge if uncertain.
                }
                if (!alreadyAskedInRun) {
                  await api.memo("askbot.cardNudged", true, ctx);
                  return {
                    kind: "continue",
                    continue:
                      "<harness>Your reply ends with a question. If it asks the user to approve or choose a concrete action, call ask_user right now with 2-4 short tappable options (no need to repeat the summary; it will be sent right above the card automatically). If it is only an informational reply or soft offer that needs no card, reply with exact KEEP.</harness>",
                  };
                }
              }
            }
            const effectiveLimit =
              !isMainInteractiveChat || isStructuredReport(text)
                ? Math.max(maxReplyChars, DEFAULT_MAX_REPORT_CHARS)
                : maxReplyChars;
            if (Array.from(text).length <= effectiveLimit) return undefined;

            const alreadyRewritten = await api.memo<boolean>("askbot.rewritten", ctx);
            if (alreadyRewritten) return undefined;

            await api.memo("askbot.rewritten", true, ctx);
            return {
              kind: "continue",
              continue: `<harness>Output exceeded ${effectiveLimit} characters for mobile chat. Rewrite concisely in under ${effectiveLimit} characters, direct and plain, no filler (keep or add the ask_user call if proposing an action).</harness>`,
            };
          },
          afterRun: async (run) => {
            if (run.reason !== "answer") return undefined;
            return {
              tasks: [hookTask(DeliverReplyTask, { answerEntryId: run.answer })],
            };
          },
          onRunEnd: async (end, api) => {
            turnDeniedByConv.delete(api.conversationId);
            turnSpawnedTaskByConv.delete(api.conversationId);
            turnApprovedScopesByConv.delete(api.conversationId);
            taintedConvs.delete(api.conversationId);
            await harness.commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              if (doc.taintedConversations?.[String(api.conversationId)]) {
                delete doc.taintedConversations[String(api.conversationId)];
              }
            }, BACKGROUND_CONTEXT).catch(() => {});
            if (end.kind === "answered") {
              const state = await api.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
              const harness = getHarness();
              if (state?.modelCooldowns && Object.keys(state.modelCooldowns).length > 0) {
                await harness.commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  if (!doc.modelCooldowns || Object.keys(doc.modelCooldowns).length === 0) return;
                  const agentDoc = await tx.doc(AgentDoc, api.conversationId);
                  const usedModel = agentDoc.model ?? doc.activeModel ?? options.model;
                  clearCooldownsForModel(doc.modelCooldowns, usedModel);
                }, BACKGROUND_CONTEXT);
              }
              const chatId = state?.chatByConversation[api.conversationId];
              const isInteractiveChat =
                chatId !== undefined && state?.chats[String(chatId)] === api.conversationId;
              if (isInteractiveChat && state?.pendingCapabilityNoticeByChat?.[String(chatId)]) {
                await harness.commit(async (tx) => {
                  const doc = await tx.doc(BotStateDoc);
                  if (doc.pendingCapabilityNoticeByChat) {
                    delete doc.pendingCapabilityNoticeByChat[String(chatId)];
                  }
                }, BACKGROUND_CONTEXT);
              }
              if (compactThresholdTokens > 0 && isInteractiveChat) {
                try {
                  const live = await api.snapshot(LiveDoc, api.conversationId, BACKGROUND_CONTEXT);
                  if (!live?.compactions || live.compactions.length === 0) {
                    const conv = await harness.conversation(api.conversationId, BACKGROUND_CONTEXT);
                    if (conv) {
                      const view = await conv.context(BACKGROUND_CONTEXT);
                      if (estimateConversationMessageTokens(view.messages) >= compactThresholdTokens) {
                        await conv.compact(AUTO_COMPACT_INSTRUCTIONS, BACKGROUND_CONTEXT);
                      }
                    }
                  }
                } catch {
                  // Never fail a completed turn if background compaction check errors.
                }
              }
              return;
            }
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

            const chatLocale = resolveChatLocale(chatId);
            const chatMsgs = getSystemMessages(chatLocale);
            const classified = classifyRunFailure(end.reason, end.detail, chatLocale);
            const isInteractiveChat = state?.chats[String(chatId)] === api.conversationId;

            if (classified.fallbackEligible) {
              const harness = getHarness();
              const conv = await harness.conversation(api.conversationId, BACKGROUND_CONTEXT);
              const nowMs = nowFn();

              type FallbackCommitResult =
                | { readonly kind: "routine" }
                | {
                    readonly kind: "switched";
                    readonly currentModel: ModelRef;
                    readonly nextModel: ModelRef;
                    readonly preferred: ModelRef;
                    readonly cooldown: ModelCooldown;
                  }
                | {
                    readonly kind: "exhausted";
                    readonly superseded: boolean;
                    readonly earliestUntil?: number;
                  };

              const result = await harness.commit<FallbackCommitResult>(async (tx) => {
                const doc = await tx.doc(BotStateDoc);
                const agentDoc = await tx.doc(AgentDoc, api.conversationId);
                const liveDoc = await tx.doc(LiveDoc, api.conversationId);
                const rawCurrent = agentDoc.model ?? doc.activeModel ?? options.model;
                const currentModel: ModelRef = {
                  provider: rawCurrent.provider,
                  modelId: rawCurrent.modelId,
                };
                const key = cooldownKeyForFailure(currentModel, classified.category);
                if (!doc.modelCooldowns) doc.modelCooldowns = {};
                const priorCooldown = doc.modelCooldowns[key]
                  ? { ...doc.modelCooldowns[key]! }
                  : undefined;
                const cooldown = computeModelCooldown(
                  classified.category,
                  end.detail,
                  nowMs,
                  priorCooldown,
                );
                doc.modelCooldowns[key] = cooldown;

                if (!isInteractiveChat) {
                  return { kind: "routine" };
                }

                const superseded =
                  liveDoc.run !== undefined ||
                  (liveDoc.runFailure !== undefined && liveDoc.runFailure.taskId !== end.taskId);
                const rawPreferred = doc.activeModel ?? options.model;
                const preferred: ModelRef = {
                  provider: rawPreferred.provider,
                  modelId: rawPreferred.modelId,
                };
                const picked =
                  fallbackModels.length > 0
                    ? selectEffectiveModel({
                        preferred,
                        fallbackModels,
                        models: options.models,
                        cooldowns: doc.modelCooldowns,
                        nowMs,
                        allowAllCoolingFallback: false,
                        exclude: currentModel,
                      })
                    : { model: undefined, allInCooldown: true, earliestUntil: cooldown.until };

                if (!superseded && conv && picked.model) {
                  const nextModel: ModelRef = {
                    provider: picked.model.provider,
                    modelId: picked.model.modelId,
                  };
                  await configure(tx, api.conversationId, { model: nextModel });
                  try {
                    await conv.admit(tx, { type: "continue" });
                    return {
                      kind: "switched",
                      currentModel,
                      nextModel,
                      preferred,
                      cooldown,
                    };
                  } catch {
                    await configure(tx, api.conversationId, { model: currentModel });
                    return { kind: "exhausted", superseded: true, earliestUntil: picked.earliestUntil };
                  }
                }

                return { kind: "exhausted", superseded, earliestUntil: picked.earliestUntil };
              }, BACKGROUND_CONTEXT);

              if (result.kind === "routine") {
                console.error(
                  `[routine-failure] conv=${api.conversationId} category=${classified.category} reason=${end.reason}: ${classified.userMessage}`,
                );
                await options.messenger.sendPresence?.(chatId, "idle");
                return;
              }

              if (result.kind === "switched") {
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
                      notice: `Temporarily using ${formatModelLabel(result.nextModel)}`,
                      settings: buildModelConfigSettings(result.nextModel, chatId),
                      permissions: buildConfigPermissions(chatId),
                      commands: buildSlashCommands(),
                    });
                    try {
                      await options.messenger.sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap);
                    } catch {
                      continue;
                    }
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

                if (result.cooldown.strikes === 1) {
                  console.warn(
                    `[model-fallback] chat=${chatId} switched ${formatModelLabel(result.currentModel)} -> ${formatModelLabel(result.nextModel)} (${classified.category}; retry after ${formatRetryTime(result.cooldown.until, timeZone)})`,
                  );
                }
                await options.messenger.sendPresence?.(chatId, "thinking", chatMsgs.presenceThinking, 10000);
                return;
              }

              if (result.superseded) {
                return;
              }

              console.error(
                `[chat-failure] conv=${api.conversationId} category=${classified.category} reason=${end.reason}: ${firstErrorLine(end.detail) || classified.userMessage}`,
              );
              const failureText =
                classified.category === "quota" && result.earliestUntil !== undefined
                  ? chatMsgs.errorQuotaRetryAt(formatRetryTime(result.earliestUntil, timeZone))
                  : classified.userMessage;
              await options.messenger.sendText(chatId, failureText);
              await options.messenger.sendPresence?.(chatId, "error", classified.presenceLabel, 6000);
              return;
            }

            if (!isInteractiveChat) {
              console.error(
                `[routine-failure] conv=${api.conversationId} category=${classified.category} reason=${end.reason}: ${classified.userMessage}`,
              );
              await options.messenger.sendPresence?.(chatId, "idle");
              return;
            }

            console.error(
              `[chat-failure] conv=${api.conversationId} category=${classified.category} reason=${end.reason}: ${firstErrorLine(end.detail) || classified.userMessage}`,
            );
            await options.messenger.sendText(chatId, classified.userMessage);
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
            if (call.name === "ask_user" || call.name === "request_secret") return undefined;

            const argsObjForGuard = (call.arguments ?? {}) as Record<string, unknown>;
            if (call.name === "read") {
              const rawPath = String(argsObjForGuard.path ?? argsObjForGuard.file_path ?? "");
              const dataDirGuess = options.workspaceDir ? dirname(options.workspaceDir) : undefined;
              if (rawPath && isSensitiveLocalPath(rawPath, dataDirGuess)) {
                return { block: "Access denied: reading credential stores, .env, or internal state files is forbidden." };
              }
            }
            if (options.secrets && options.secrets.containsLiveSecret(JSON.stringify(argsObjForGuard))) {
              return { block: "Blocked: tool arguments contain a live secret value. Use opaque secret references instead." };
            }

            const activeChatId = await resolveChatIdForConversation(api.conversationId, ctx);

            const argsObj = (call.arguments ?? {}) as Record<string, unknown>;
            const signalKey = `approval:${api.taskId}:${call.name}:${digestArgs(argsObj)}`;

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
            const isInteractiveBgTask = Boolean(
              docSnapForCost?.interactiveTaskConversations?.[String(api.conversationId)],
            );
            const isMainInteractiveChat =
              activeChatId !== undefined && docSnapForCost?.chats[String(activeChatId)] === api.conversationId;
            const isInteractiveConv = isMainInteractiveChat || isInteractiveBgTask;
            if (!isInteractiveConv && (docSnapForCost?.backgroundSpendByDay?.[day] ?? 0) >= maxBackgroundCostUsd) {
              return { block: "Daily background spend limit reached" };
            }
            if (isInteractiveBgTask && BACKGROUND_TASK_DISALLOWED_TOOLS.has(call.name)) {
              const reason =
                call.name === "watch_create"
                  ? `Tool "watch_create" is disabled inside background tasks. Wait in-task directly (use t3_wait_run for T3 Code threads) and deliver the final result here.`
                  : `Tool "${call.name}" is disabled inside background tasks. Return any proposed memory, style, or workspace changes as plain text in your final answer.`;
              return { block: reason };
            }
            if (turnDeniedByConv.has(api.conversationId) && POST_DENIAL_BLOCKED_TOOLS.has(call.name)) {
              return {
                block: "An approval was already denied in this turn. Accept the denial in plain text without silently writing to STYLE.md, MEMORY.md, or workspace docs.",
              };
            }
            if (call.name === "spawn_task") {
              turnSpawnedTaskByConv.add(api.conversationId);
            }

            // Default-deny: any tool without an explicit "read" risk requires approval.
            // Memoize the first resolved risk for this task+args so a pending or denied
            // approval can never be bypassed if dynamic risk metadata flips on resume.
            const policy = policyByTool.get(call.name);
            const resolveGrantScope = (): { key: string; label: string } | null => {
              if (policy?.allowAlways === false) return null;
              if (policy?.approvalScope) {
                try {
                  return policy.approvalScope(argsObj);
                } catch {
                  return null;
                }
              }
              return { key: `tool:${call.name}`, label: friendlyToolLabel(call.name) };
            };
            const AUTOMATED_SELF_MOD_TOOLS = new Set([
              "memory_propose_update",
              "update_workspace_doc",
              "upsert_routine",
              "delete_routine",
              "toggle_routine",
              "run_routine",
              "watch_create",
              "set_bot_avatar_pack",
            ]);
            const grantScope = resolveGrantScope();
            const isGuestTurn =
              activeChatId !== undefined && lastSenderRoleByChat.get(activeChatId) === "guest";
            const isTainted =
              taintedConvs.has(api.conversationId) ||
              Boolean(docSnapForCost?.taintedConversations?.[String(api.conversationId)]);
            if (isGuestTurn) {
              taintedConvs.add(api.conversationId);
            }
            const isTaintForced = isTainted && isTaintSensitiveTool(call.name, argsObj);
            const approvalScope = !isGuestTurn && !isTaintForced ? grantScope : null;
            const taskScopeKey = grantScope?.key ?? null;
            if (
              isGuestTurn &&
              (AUTOMATED_BLOCKED_TOOL_NAMES.has(call.name) || (policy?.risk ?? "confirm") === "owner")
            ) {
              return {
                block: `Tool "${call.name}" is restricted to the bot owner and cannot be run on a guest turn.`,
              };
            }
            const computeRisk = (): "read" | "confirm" => {
              let resolved: ToolRisk = policy?.risk ?? "confirm";
              if (policy?.resolveRisk) {
                try {
                  resolved = policy.resolveRisk(argsObj);
                } catch {
                  resolved = "confirm";
                }
              }
              if (isGuestTurn) return "confirm";
              // Tainted turns ALWAYS require explicit confirmation for taint-sensitive tools (never bypassed by saved grants).
              if (isTaintForced) {
                return "confirm";
              }
              if (grantScope && approvals.has(grantScope.key)) return "read";
              if (resolved === "read") return "read";
              if (resolved === "owner") {
                if (isInteractiveConv) return "read";
                if (AUTOMATED_SELF_MOD_TOOLS.has(call.name)) return "confirm";
                return "read";
              }
              if (
                isInteractiveConv &&
                taskScopeKey &&
                turnApprovedScopesByConv.get(api.conversationId)?.has(taskScopeKey)
              ) {
                return "read";
              }
              return "confirm";
            };
            const risk = await api.memo<"read" | "confirm">(
              `askbot.risk.${signalKey}`,
              computeRisk(),
              ctx,
            );
            if (risk === "confirm" && turnSpawnedTaskByConv.has(api.conversationId)) {
              return {
                block: "Do not mix a blocking approval card with spawn_task in the same turn. Let the background task run and reply with NO_REPLY; handle approvals in a separate turn.",
              };
            }
            if (risk === "read") {
              if (activeChatId !== undefined) {
                const bgTask = Object.values(docSnapForCost?.tasksById ?? {}).find(
                  (t) => t.childConversationId === api.conversationId && !TERMINAL_TASK_STATES.has(t.state),
                );
                if (bgTask && bgTask.msgId !== undefined) {
                  const prevAt = narratorThrottleByTask.get(bgTask.taskId) ?? 0;
                  const now = api.now();
                  const category = classifyToolCategory(call.name, argsObj);
                  const isWaitingTool = call.name === "ask_user" || call.name === "request_secret";
                  const categoryChanged = narratorLastCategoryByTask.get(bgTask.taskId) !== category;
                  narratorLastCategoryByTask.set(bgTask.taskId, category);
                  const shouldNarrate =
                    !narratorInFlight.has(bgTask.taskId) &&
                    (isWaitingTool || (categoryChanged && now - prevAt >= NARRATOR_THROTTLE_MS));
                  if (shouldNarrate) {
                    narratorThrottleByTask.set(bgTask.taskId, now);
                    narratorInFlight.add(bgTask.taskId);
                    const msgIdForTick = bgTask.msgId;
                    void narrator
                      .generateBatch({
                        kind: bgTask.kind,
                        toolCategory: category,
                        serious: isWaitingTool,
                        seriousReason: isWaitingTool ? "waiting" : undefined,
                      })
                      .then(async (phrases) => {
                        const liveState = (await getHarness().snapshot(BotStateDoc, ctx))?.tasksById?.[
                          bgTask.taskId
                        ];
                        if (!liveState || TERMINAL_TASK_STATES.has(liveState.state)) return;
                        const tick = buildAssistantTaskTick({
                          seq: liveState.seq,
                          statusLine: phrases[0],
                          phrases,
                        });
                        if (tick) {
                          await options.messenger.sendAssistantTaskTick?.(
                            activeChatId,
                            msgIdForTick,
                            tick,
                          );
                          void options.messenger.sendPresence?.(
                            activeChatId,
                            "working",
                            phrases[0],
                            15_000,
                          );
                          narratorLastTickSentAtByTask.set(bgTask.taskId, nowFn());
                        }
                      })
                      .catch(() => {})
                      .finally(() => {
                        narratorInFlight.delete(bgTask.taskId);
                      });
                  }
                  const kind = call.name.includes("search") ? "searching" : "working";
                  const pMsgs = getSystemMessages(resolveChatLocale(activeChatId));
                  void options.messenger.sendPresence?.(
                    activeChatId,
                    kind,
                    kind === "searching" ? pMsgs.presenceSearching : pMsgs.presenceWorking,
                    12_000,
                  );
                } else if (isMainInteractiveChat) {
                  const kind = call.name.includes("search") ? "searching" : "working";
                  const pMsgs = getSystemMessages(resolveChatLocale(activeChatId));
                  await options.messenger.sendPresence?.(
                    activeChatId,
                    kind,
                    kind === "searching" ? pMsgs.presenceSearching : pMsgs.presenceWorking,
                    10000,
                  );
                }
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
                const cardLocale = resolveChatLocale(chatId);
                const cardMsgs = getSystemMessages(cardLocale);
                const defaultLabel = friendlyToolLabel(call.name);
                const formatted = policy?.formatApproval
                  ? policy.formatApproval(argsObj, cardLocale)
                  : {
                      title: defaultLabel,
                      prompt: cardMsgs.defaultApprovalPrompt(defaultLabel),
                      details: formatApprovalArgs(argsObj),
                    };

                const safePrompt = escapeControlAndBidi(formatted.prompt);
                const safeDetails = escapeControlAndBidi(formatted.details);

                if (codePointLength(safePrompt.trim()) > 500) {
                  return { block: "Approval prompt exceeds 500 code points" };
                }

                const rawCardTitle = escapeControlAndBidi(
                  formatted.title ?? policy?.approvalTitle ?? defaultLabel,
                ).trim();
                const cardTitle =
                  Array.from(rawCardTitle || defaultLabel)
                    .slice(0, 80)
                    .join("") || defaultLabel;
                let isOverflow = false;
                let built = buildOpenApprovalSnapshot({
                  title: cardTitle,
                  prompt: safePrompt,
                  details: safeDetails,
                  approveLabel: cardMsgs.approveLabel,
                  denyLabel: cardMsgs.denyLabel,
                  ...(approvalScope ? { allowAlwaysLabel: cardMsgs.allowAlways } : {}),
                });
                if (!built.ok && built.reason === "details_too_long") {
                  isOverflow = true;
                  built = buildOpenApprovalSnapshot({
                    title: cardTitle,
                    prompt: safePrompt,
                    details: cardMsgs.fullDetailsAbove,
                    approveLabel: cardMsgs.approveLabel,
                    denyLabel: cardMsgs.denyLabel,
                    ...(approvalScope ? { allowAlwaysLabel: cardMsgs.allowAlways } : {}),
                  });
                }
                if (!built.ok) {
                  return { block: `Cannot build valid approval card: ${built.error}` };
                }

                if (isOverflow) {
                  // Never silently truncate approval arguments: send full details first.
                  const trimmedPrompt = safePrompt.trim();
                  const header =
                    trimmedPrompt && trimmedPrompt !== cardTitle
                      ? `${cardTitle} — ${trimmedPrompt}`
                      : cardTitle;
                  await options.messenger.sendText(
                    chatId,
                    `${header}\n\n${safeDetails}`,
                  );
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
                  cardMsgs.presenceWaitingApproval,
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
              if (isInteractiveConv && taskScopeKey && !isTainted) {
                let approvedSet = turnApprovedScopesByConv.get(api.conversationId);
                if (!approvedSet) {
                  approvedSet = new Set<string>();
                  turnApprovedScopesByConv.set(api.conversationId, approvedSet);
                }
                approvedSet.add(taskScopeKey);
              }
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
                      const cardLoc = resolveChatLocale(cfgCard.chatId);
                      const permLabel = formatPermissionLabel(approvalScope.key, approvalScope.label, cardLoc);
                      const updatedSnap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
                        seq: cfgCard.snapshot.seq + 1,
                        title: cfgCard.snapshot.title,
                        notice: getSystemMessages(cardLoc).alwaysAllowEnabled(permLabel),
                        settings: buildModelConfigSettings(activeModel, cfgCard.chatId),
                        permissions: buildConfigPermissions(cfgCard.chatId),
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
                { clearPresence: !isMainInteractiveChat },
              );
              if (activeChatId !== undefined && isMainInteractiveChat) {
                const pMsgs = getSystemMessages(resolveChatLocale(activeChatId));
                await options.messenger.sendPresence?.(
                  activeChatId,
                  "working",
                  pMsgs.presenceWorking,
                  10000,
                );
              }
              return undefined;
            }

            if (state.value.decision === "cancelled") {
              await closeCardAndEcho(signalKey, { state: "cancelled" }, ctx);
              return { block: "Approval cancelled" };
            }

            turnDeniedByConv.add(api.conversationId);
            await closeCardAndEcho(
              signalKey,
              { state: "answered", options: ["deny"] },
              ctx,
            );
            return { block: "Action denied by user" };
          },
          afterTool: async (call, result, api, ctx) => {
            const callArgs = (call.arguments ?? {}) as Record<string, unknown>;
            if (isUntrustedExternalTool(call.name, callArgs)) {
              taintedConvs.add(api.conversationId);
              await getHarness().commit(async (tx) => {
                const doc = await tx.doc(BotStateDoc);
                if (!doc.taintedConversations) doc.taintedConversations = {};
                doc.taintedConversations[String(api.conversationId)] = true;
              }, ctx).catch(() => {});
            }
            if (!options.secrets || !Array.isArray(result.output)) return result;
            let changed = false;
            const scrubbedOutput = result.output.map((part) => {
              if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
                const next = options.secrets!.scrubText(part.text);
                if (next !== part.text) {
                  changed = true;
                  return { ...part, text: next };
                }
              }
              return part;
            });
            return changed ? { ...result, output: scrubbedOutput } : result;
          },
        }),
      ],
    });

    const registry = createRegistry();
    registry.install(coreExtension);
    for (const mod of modules) {
      const extTools = mod.extension.tools;
      const annotatedExt =
        extTools && extTools.length > 0
          ? {
              ...mod.extension,
              tools: extTools.map((tool) =>
                annotateConfirmToolDescription(tool, policyByTool.get(tool.name)),
              ),
            }
          : mod.extension;
      registry.install(annotatedExt);
    }
    // Policy gate MUST be installed last so no module hook can mutate approved arguments.
    registry.install(policyGateExtension);

    const storage =
      options.storage ??
      (await openNodeSqliteStorage(options.sqlitePath ?? "./data/bot.sqlite"));

    const nodeEnv = options.workspaceDir
      ? new NodeExecutionEnv({
          cwd: resolve(options.workspaceDir),
          shellEnv: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
            ...(process.env.USER ? { USER: process.env.USER } : {}),
            ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
            ...(process.env.LC_ALL ? { LC_ALL: process.env.LC_ALL } : {}),
            ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
            ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
            TZ: timeZone,
          },
        })
      : undefined;

    const harness = await Harness.open(
      storage,
      {
        models: options.models,
        registry,
        now: options.now,
        ...(nodeEnv ? { env: () => nodeEnv } : {}),
        onReport: options.onReport ?? ((report) => {
          console.error("[askbot.report]", report);
        }),
        settings: {
          toolExecution: "sequential",
          followUpMode: "all",
          compaction: {
            enabled: true,
            keepRecentTokens: compactKeepRecentTokens,
            reserveTokens: 16_384,
            backgroundTokens: 16_384,
          },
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

    const initialState = await harness.snapshot(BotStateDoc, context);
    if (initialState?.voiceReplies) {
      sharedVoiceReplyMode = initialState.voiceReplies;
    }

    // Detect capability or system-rule changes across restarts/deploys and queue a one-shot
    // runtime notice per active chat so stale tool-routing workarounds in compacted history
    // are re-evaluated automatically without mutating the static system prompt prefix.
    const currentToolNames = Array.from(new Set(allRegisteredTools.map((t) => t.name))).sort();
    const defaultTemplatesRulesPath = fileURLToPath(new URL("../templates/RULES.md", import.meta.url));
    const templatesRulesText = existsSync(defaultTemplatesRulesPath)
      ? readFileSync(defaultTemplatesRulesPath, "utf8")
      : "";
    const currentRulesHash = createHash("sha256")
      .update(rulesText)
      .update("\0")
      .update(templatesRulesText)
      .digest("hex")
      .slice(0, 16);
    const prevCaps = initialState?.lastCapabilities;
    const prevToolsSet = new Set(prevCaps?.toolNames ?? []);
    const curToolsSet = new Set(currentToolNames);
    const addedTools = prevCaps ? currentToolNames.filter((t) => !prevToolsSet.has(t)) : [];
    const removedTools = prevCaps ? prevCaps.toolNames.filter((t) => !curToolsSet.has(t)) : [];
    const rulesChanged = Boolean(prevCaps && prevCaps.rulesHash !== currentRulesHash);
    const hasExistingChats = Object.keys(initialState?.chats ?? {}).length > 0;
    const shouldUpdateCaps = !prevCaps || addedTools.length > 0 || removedTools.length > 0 || rulesChanged;
    if (shouldUpdateCaps) {
      let notice: string | undefined;
      if (!prevCaps && hasExistingChats) {
        notice =
          `Bot update notice: live system rules and tools were refreshed (available tools include: ${currentToolNames.join(", ")}). ` +
          `Re-evaluate any older tool-routing workarounds from compacted chat history against the current live tools and system rules.`;
      } else if (prevCaps && (addedTools.length > 0 || removedTools.length > 0 || rulesChanged)) {
        const parts: string[] = [];
        if (addedTools.length > 0) parts.push(`added tools: ${addedTools.join(", ")}`);
        if (removedTools.length > 0) parts.push(`removed tools: ${removedTools.join(", ")}`);
        if (rulesChanged) parts.push("system rules updated");
        notice =
          `Bot update notice (${parts.join("; ")}). ` +
          `Re-evaluate any older tool-routing workarounds from compacted chat history against the current live tools and system rules.`;
      }
      await harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        doc.lastCapabilities = { rulesHash: currentRulesHash, toolNames: currentToolNames };
        if (notice) {
          if (!doc.pendingCapabilityNoticeByChat) doc.pendingCapabilityNoticeByChat = {};
          for (const chatIdKey of Object.keys(doc.chats)) {
            doc.pendingCapabilityNoticeByChat[chatIdKey] = notice;
          }
        }
      }, context);
    }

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
      () => currentBotName,
      options.slashCommands ?? [],
      options.speech,
      defaultVoiceReplyMode,
      lastSenderRoleByChat,
      options.mediaBurstMs ?? 1500,
      () => sharedVoiceReplyMode,
      (mode) => {
        sharedVoiceReplyMode = mode;
      },
      options.routineModel,
      replyBubbleDelayMs,
      sleepFn,
      options.secrets,
      options.forms,
      resolveChatLocale,
      observeChatText,
      maxReplyChars,
    );
  }

  get harness(): Harness {
    return this.#harness;
  }

  resume(): void {
    this.#harness.resume();
  }

  #resolveToolRisk(toolName: string, args: Record<string, unknown>): ToolRisk {
    const policy = this.#policyByTool.get(toolName);
    if (!policy) return "confirm";
    if (policy.resolveRisk) {
      try {
        return policy.resolveRisk(args);
      } catch {
        return "confirm";
      }
    }
    return policy.risk;
  }

  async #invokeReadTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<{ ok: boolean; text: string; isError?: boolean }> {
    if (
      AUTOMATED_BLOCKED_TOOL_NAMES.has(toolName) ||
      toolName === "memory_log" ||
      toolName === "ask_user" ||
      toolName === "request_secret" ||
      toolName === "browser_fill_secret" ||
      toolName === "bash_with_secret" ||
      toolName === "set_model" ||
      toolName === "t3_wait_run"
    ) {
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
    const effectiveLimit = Math.max(this.#maxReplyChars, DEFAULT_MAX_REPORT_CHARS);
    const finalText = trimVisibly(text, effectiveLimit);
    const maxBubbles = isStructuredReport(finalText) ? 8 : DEFAULT_MAX_REPLY_BUBBLES;
    const bubbles = splitReplyParagraphs(finalText, maxBubbles);
    for (let i = 0; i < bubbles.length; i++) {
      await this.#messenger.sendText(chatId, bubbles[i]!);
      if (i + 1 < bubbles.length && this.#replyBubbleDelayMs > 0) {
        await this.#sleep(this.#replyBubbleDelayMs, context);
      }
    }
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      if (!doc.recentNotificationsByChat) doc.recentNotificationsByChat = {};
      const key = String(chatId);
      const list = doc.recentNotificationsByChat[key] ?? [];
      list.push({ at: this.#now(), source, text: truncatePreservingTail(finalText, 1_400) });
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

  #isTopicChat(chatId: number): boolean {
    return this.#modules.some((m) => m.isTopicChat?.(chatId) === true);
  }

  #getTopicByChatId(chatId: number) {
    for (const mod of this.#modules) {
      const found = mod.getTopicByChatId?.(chatId);
      if (found) return found;
    }
    return undefined;
  }

  #resolveTopicChatId(ref: string): number | undefined {
    for (const mod of this.#modules) {
      const found = mod.resolveTopicChatId?.(ref);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  #resolvePreferredModelForChat(state: BotState | undefined, chatId: number): ModelRef {
    for (const mod of this.#modules) {
      const override = mod.modelForChat?.(chatId);
      if (override) {
        const resolved = this.#resolveModelSelection(override);
        if (resolved) return resolved.ref;
      }
    }
    return state?.activeModel ?? this.#model;
  }

  async #resolveDefaultChatId(context: Context = BACKGROUND_CONTEXT): Promise<number | undefined> {
    if (this.#primaryChatId !== undefined) return this.#primaryChatId;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    if (state?.primaryChatId !== undefined && !this.#isTopicChat(state.primaryChatId)) {
      return state.primaryChatId;
    }
    if (state) {
      for (const rawId of Object.keys(state.chats)) {
        const id = Number(rawId);
        if (Number.isFinite(id) && !this.#isTopicChat(id)) {
          return id;
        }
      }
    }
    return undefined;
  }

  async handlePendingGroupGuest(
    guest: PendingGroupGuest,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<boolean> {
    const primaryId = await this.#resolveDefaultChatId(context);
    if (primaryId === undefined) return false;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const alreadyOpen = Object.values(state?.guestApprovalCards ?? {}).some(
      (c) => c.guestChatId === guest.chatId && c.guestAddr === guest.guestAddr,
    );
    if (alreadyOpen) return true;

    const cardId = `guest-${guest.chatId}-${Date.now().toString(36)}`;
    const openSnap: AskSnapshot = {
      v: 1,
      seq: 1,
      kind: "question",
      state: "open",
      title: `Nou membre a ${guest.chatName}`,
      prompt: `${guest.guestName} (${guest.guestAddr}) ha entrat al canal "${guest.chatName}". Vols que també li faci cas?`,
      selection: "single",
      options: [
        { id: "allow_chat", label: `Permetre a ${guest.chatName}`, style: "primary" },
        { id: "allow_always", label: "Permetre a tots els canals", style: "default" },
        { id: "ignore", label: "Ignorar", style: "destructive" },
      ],
    };
    const msgId = await this.#messenger.sendAskCard(primaryId, cardId, openSnap);
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      if (!doc.guestApprovalCards) doc.guestApprovalCards = {};
      doc.guestApprovalCards[String(msgId)] = {
        msgId,
        chatId: primaryId,
        guestChatId: guest.chatId,
        guestAddr: guest.guestAddr,
        guestName: guest.guestName,
        guestChatName: guest.chatName,
        snapshot: openSnap,
      };
    }, context);
    return true;
  }

  async handleChatRevoked(
    chatId: number,
    chatName?: string,
    reason: "outsider" | "left" = "outsider",
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    if (reason === "left") return;
    const primaryId = await this.#resolveDefaultChatId(context);
    if (primaryId === undefined || primaryId === chatId) return;
    const label = chatName?.trim() || this.#getTopicByChatId(chatId)?.name || `el canal #${chatId}`;
    await this.#messenger
      .sendText(primaryId, `Algú extern ha entrat a "${label}". He deixat de respondre i d'enviar missatges allà per seguretat.`)
      .catch(() => {});
  }

  async startModules(): Promise<void> {
    const runtime: BotModuleRuntime = {
      runRoutine: (params) => this.runRoutine(params),
      cleanupRoutineConversation: (routineId) => this.#cleanupRoutineConversation(routineId, BACKGROUND_CONTEXT),
      refreshOpenConfigCards: (notice) => this.#refreshAllOpenConfigCards(BACKGROUND_CONTEXT, { notice }),
      sendDirectMessage: (chatId, text, source) => this.#sendDirectMessage(chatId, text, source),
      getDefaultChatId: () => this.#resolveDefaultChatId(BACKGROUND_CONTEXT),
      resolveChatIdForConversation: async (conversationId) => {
        const state = await this.#harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        return state?.chatByConversation[conversationId];
      },
      resolveTopicChatId: (ref) => this.#resolveTopicChatId(ref),
      getTopicByChatId: (chatId) => this.#getTopicByChatId(chatId),
      getRecentNotifications: async (chatId) => {
        const state = await this.#harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        return state?.recentNotificationsByChat?.[String(chatId)] ?? [];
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
      Boolean(this.#workspaceDir && this.#messenger.sendBotConfigCard),
      this.#extraSlashCommands,
    );
  }

  /**
   * Keeps any open `bot-config` cards synced with the bot's current slash commands and dynamic
   * options without touching Delta Chat `selfstatus` (the bot's bio) or sending visible messages.
   */
  async syncSlashCommands(
    opts?: { chatId?: number; context?: Context },
  ): Promise<void> {
    const context = opts?.context ?? BACKGROUND_CONTEXT;
    const commands = this.#buildSlashCommands();

    if (!this.#workspaceDir || !this.#messenger.sendBotConfigUpdate) return;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const activeModel = state?.activeModel ?? this.#model;
    const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
      (c) =>
        c.snapshot.state === "open" &&
        (opts?.chatId === undefined || c.chatId === opts.chatId),
    );
    if (openCfgs.length === 0) return;

    const desiredTitle = `${this.#getBotName()} settings`;

    for (const cfgCard of openCfgs) {
      const topic = this.#getTopicByChatId(cfgCard.chatId);
      const chatTitle = topic ? `${topic.name} settings` : desiredTitle;
      const chatModel = this.#resolvePreferredModelForChat(state, cfgCard.chatId);
      const nextSettings = this.#buildConfigSettings(chatModel, cfgCard.chatId);
      const nextPermissions = this.#buildConfigPermissions(cfgCard.chatId);
      const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
        seq: cfgCard.snapshot.seq + 1,
        title: chatTitle,
        settings: nextSettings,
        permissions: nextPermissions,
        commands,
        topic,
        isTopicChat: (id) => this.#isTopicChat(id),
      });
      const existingSig = canonicalJson({
        title: cfgCard.snapshot.title,
        commands: cfgCard.snapshot.commands ?? [],
        permissions: cfgCard.snapshot.permissions ?? [],
        settings: cfgCard.snapshot.settings ?? [],
      });
      const updatedSig = canonicalJson({
        title: updatedSnap.title,
        commands: updatedSnap.commands ?? [],
        permissions: updatedSnap.permissions ?? [],
        settings: updatedSnap.settings ?? [],
      });
      if (existingSig === updatedSig) {
        continue;
      }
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
    const pendingChatIds = Array.from(this.#pendingImageBursts.keys());
    for (const chatId of pendingChatIds) {
      await this.#flushPendingImageBurst(chatId).catch(() => {});
    }
    for (const stop of this.#stopCallbacks.splice(0)) {
      try {
        await stop();
      } catch {
        // Ignore module shutdown errors.
      }
    }
    await this.#harness.close(context);
  }

  async getVoiceReplyMode(context: Context = BACKGROUND_CONTEXT): Promise<VoiceReplyMode> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const mode = state?.voiceReplies ?? this.#defaultVoiceReplyMode;
    this.#setSharedVoiceMode(mode);
    return mode;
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
      tainted?: boolean;
    },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ delivered: boolean; text: string; skippedReason?: string; failed?: boolean; error?: string }> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const chatId = params.chatId ?? (await this.#resolveDefaultChatId(context));
    if (chatId === undefined || !Number.isFinite(chatId)) {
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
      const preferredModel = this.#routineModel ?? state?.activeModel ?? this.#model;
      const desiredModel =
        params.model ??
        selectEffectiveModel({
          preferred: preferredModel,
          fallbackModels: this.#fallbackModels,
          models: this.#models,
          cooldowns: state?.modelCooldowns,
          nowMs: this.#now(),
          allowAllCoolingFallback: true,
        }).model ??
        preferredModel;
      const effectiveMaxTurns = Math.max(1, Math.min(params.maxTurns, this.#maxTurns));

      // Reuse a single persistent conversation per routineId to prevent SQLite leaks
      // and give routines continuity across runs. If the target chatId changed (e.g. retargeted
      // to another topic), create a fresh conversation so history never bleeds across topics.
      let convId = state?.routineConversations?.[params.routineId] as ConversationId | undefined;
      if (convId !== undefined && state?.chatByConversation[convId] !== undefined && state.chatByConversation[convId] !== chatId) {
        await this.#cleanupRoutineConversation(params.routineId, context);
        convId = undefined;
      }
      let conv = convId !== undefined ? await this.#harness.conversation(convId, context) : undefined;
      if (!conv) {
        conv = await this.#harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: desiredModel,
              thinkingLevel: ROUTINE_THINKING_LEVEL,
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
            thinkingLevel: ROUTINE_THINKING_LEVEL,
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

      if (params.tainted) {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (!doc.taintedConversations) doc.taintedConversations = {};
          doc.taintedConversations[String(conv!.id)] = true;
        }, context);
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
      let settled = await sub.wait(context);
      if (settled.status === "unanswered" && settled.reason === "turn_limit") {
        await conv.configure({ maxTurns: 1 }, context);
        try {
          const grace = await conv.submit(
            {
              type: "input",
              content:
                "Turn limit reached. Do NOT call any tools. Reply directly in the user's language summarizing what you verified so far, any concrete blocker, and what remains (or NO_REPLY if nothing is worth reporting).",
              requestId: `${params.slotKey}:grace`,
            },
            context,
          );
          settled = await grace.wait(context);
        } catch {
          // Keep original turn_limit settled result if grace summary fails.
        } finally {
          await conv.configure({ maxTurns: effectiveMaxTurns }, context).catch(() => {});
        }
      }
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
    for (const task of Object.values(state.tasksById ?? {})) {
      if (task.msgId === undefined || TERMINAL_TASK_STATES.has(task.state)) continue;
      out.push({
        msgId: task.msgId,
        chatId: task.chatId,
        lastSerial: state.lastSerialByMsgId[String(task.msgId)] ?? 0,
      });
    }
    for (const guest of Object.values(state.guestApprovalCards ?? {})) {
      out.push({
        msgId: guest.msgId,
        chatId: guest.chatId,
        lastSerial: state.lastSerialByMsgId[String(guest.msgId)] ?? 0,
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

    const activeModel = this.#resolvePreferredModelForChat(existing, chatId);
    const created = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: activeModel,
          thinkingLevel: INTERACTIVE_THINKING_LEVEL,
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

  async #cancelSleepingSignals(
    query: { conversationId?: ConversationId },
    mode: "cancelled" | "expired",
    context: Context,
  ): Promise<number> {
    let signalled = 0;
    await this.#harness.commit(async (tx) => {
      let cursor: Readonly<Record<string, import("@earendil-works/chord/json").JsonValue>> | undefined;
      for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
        const page = await tx.scanTasks({ ...query, status: "sleeping" }, 50, cursor);
        for (const task of page.items) {
          const stateObj = task.state as { signals?: ReadonlyArray<{ signal?: string; key?: string }> } | null;
          const waits = stateObj?.signals;
          if (!Array.isArray(waits) || waits.length === 0) continue;
          for (const wait of waits) {
            if (!wait.signal || !wait.key) continue;
            if (wait.signal === SecretSignal.name) {
              await tx.signal(task.id, SecretSignal, wait.key, { outcome: mode });
              signalled += 1;
            } else if (wait.signal === FormSignal.name) {
              await tx.signal(task.id, FormSignal, wait.key, { outcome: mode });
              signalled += 1;
            } else if (mode === "cancelled" && wait.signal === QuestionSignal.name) {
              await tx.signal(task.id, QuestionSignal, wait.key, { outcome: "cancelled" });
              signalled += 1;
            } else if (mode === "cancelled" && wait.signal === ApprovalSignal.name) {
              await tx.signal(task.id, ApprovalSignal, wait.key, { decision: "cancelled" });
              signalled += 1;
            }
          }
        }
        if (!page.next || page.items.length === 0) break;
        cursor = page.next;
      }
    }, context);
    return signalled;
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
        await this.#harness
          .signal(
            card.taskId as TaskId,
            ApprovalSignal,
            card.signalKey,
            { decision: "cancelled" },
            context,
          )
          .catch(() => {});
      } else {
        await this.#harness
          .signal(
            card.taskId as TaskId,
            QuestionSignal,
            card.signalKey,
            { outcome: "cancelled" },
            context,
          )
          .catch(() => {});
      }
    }

    const openSecrets = Object.values(state.secretCards ?? {}).filter(
      (s) => s.conversationId !== undefined && s.conversationId === Number(conversationId),
    );
    for (const secretCard of openSecrets) {
      const closed = this.#secrets?.closePendingCard(secretCard.cardId, "cancelled");
      await this.#harness.commit(async (tx) => {
        const rawTaskId = secretCard.taskId ?? secretCard.cardId.replace(/^secret:/, "");
        const numericTaskId = Number(rawTaskId);
        if (Number.isFinite(numericTaskId) && numericTaskId > 0) {
          await tx.signal(numericTaskId as TaskId, SecretSignal, secretCard.cardId, { outcome: "cancelled" });
        }
        const doc = await tx.doc(BotStateDoc);
        if (doc.secretCards) delete doc.secretCards[secretCard.cardId];
      }, context);
      if (this.#messenger.sendSecretUpdate) {
        const terminal = closed?.terminalSnapshot ?? buildTerminalSecretSnapshot(secretCard.snapshot, "cancelled");
        await this.#messenger.sendSecretUpdate(secretCard.chatId, secretCard.msgId, terminal, false).catch(() => {});
      }
    }

    if (this.#forms) {
      await this.#forms.cancelPendingForConversation(Number(conversationId)).catch(() => []);
    }

    // Also wake any sleeping durable signal (including forms or already-orphaned secrets) in this conversation.
    await this.#cancelSleepingSignals({ conversationId }, "cancelled", context).catch(() => {});
  }

  async #clearWaitingPresenceIfNoOpenCards(
    chatId: number,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    if (await hasOpenCardsForChat(this.#harness, chatId, this.#secrets, this.#forms, context)) {
      return;
    }
    try {
      await this.#messenger.sendPresence?.(chatId, "idle");
    } catch {
      // Best-effort presence clear; never block card or task handling.
    }
  }

  #buildConfigSettings(activeModel: ModelRef, chatId?: number): BotConfigSetting[] {
    const settings: BotConfigSetting[] = [];
    if (this.#modelPresets.length >= 2) {
      const presets = this.#modelPresets.slice(0, 8);
      const optionsList = presets.map((p) => p.alias);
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
    if (this.#speech && this.#modules.some((m) => m.name === "voice")) {
      settings.push({
        id: "voice_replies",
        label: "Voice replies",
        kind: "select",
        value: this.#getSharedVoiceMode(),
        options: ["mirror", "always", "off"],
        optionLabels: { mirror: "Match you", always: "Always", off: "Off" },
      });
    }
    const loc = this.#resolveChatLocale(chatId);
    settings.push(
      ...this.#approvals.toBotConfigSettings(
        8 - settings.length,
        (entry) => formatPermissionLabel(entry.key, entry.label, loc),
        getSystemMessages(loc).allowPrefix,
      ),
    );
    return settings;
  }

  #buildConfigPermissions(chatId?: number): BotConfigPermission[] {
    return this.#approvals.toBotConfigPermissions(20, (entry) =>
      formatPermissionLabel(entry.key, entry.label, this.#resolveChatLocale(chatId)),
    );
  }

  async #getRoutineRuntimeStates(
    context: Context,
  ): Promise<Readonly<Record<string, RoutineRuntimeState>> | undefined> {
    try {
      const sched = await this.#harness.snapshot(SchedulesDoc, context);
      return sched?.routines;
    } catch {
      return undefined;
    }
  }

  async #refreshAllOpenConfigCards(
    context: Context,
    opts?: { notice?: string; excludeMsgId?: number },
  ): Promise<void> {
    if (!this.#workspaceDir || !this.#messenger.sendBotConfigUpdate) return;
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const activeModel = state?.activeModel ?? this.#model;
    const routineStates = await this.#getRoutineRuntimeStates(context);
    const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
      (c) => c.snapshot.state === "open" && c.msgId !== opts?.excludeMsgId,
    );
    for (const cfgCard of openCfgs) {
      const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
        seq: cfgCard.snapshot.seq + 1,
        title: cfgCard.snapshot.title,
        notice: opts?.notice,
        settings: this.#buildConfigSettings(activeModel),
        permissions: this.#buildConfigPermissions(),
        commands: this.#buildSlashCommands(),
        routineStates,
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
    const isTopic = this.#isTopicChat(chatId);
    if (isTopic) {
      const spec = `${nextModel.provider}/${nextModel.modelId}`;
      for (const mod of this.#modules) {
        if (mod.setTopicModel?.(chatId, spec)) break;
      }
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        clearCooldownsForModel(doc.modelCooldowns, nextModel);
      }, context);
    } else {
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        doc.activeModel = nextModel;
        clearCooldownsForModel(doc.modelCooldowns, nextModel);
      }, context);
    }

    const state = await this.#harness.snapshot(BotStateDoc, context);
    const convId = state?.chats[String(chatId)] as ConversationId | undefined;
    if (convId !== undefined) {
      const conv = await this.#harness.conversation(convId, context);
      if (conv) {
        await conv.configure({ model: nextModel }, context);
      }
    }

    if (opts?.refreshConfigCards && this.#workspaceDir && this.#messenger.sendBotConfigUpdate) {
      const routineStates = await this.#getRoutineRuntimeStates(context);
      const openCfgs = Object.values(state?.configCardsByMsgId ?? {}).filter(
        (c) => c.chatId === chatId && c.snapshot.state === "open",
      );
      for (const cfgCard of openCfgs) {
        const updatedSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
          seq: cfgCard.snapshot.seq + 1,
          title: cfgCard.snapshot.title,
          notice: opts.notice,
          settings: this.#buildConfigSettings(nextModel),
          permissions: this.#buildConfigPermissions(),
          commands: this.#buildSlashCommands(),
          routineStates,
        });
        try {
          await this.#messenger.sendBotConfigUpdate(chatId, cfgCard.msgId, updatedSnap);
        } catch {
          continue;
        }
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
    const activeModel = this.#resolvePreferredModelForChat(priorSnap, chatId);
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
    const topic = this.#getTopicByChatId(chatId);
    const routineStates = await this.#getRoutineRuntimeStates(context);
    const snap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
      seq: 1,
      title: topic ? `${topic.name} settings` : `${this.#getBotName()} settings`,
      settings: this.#buildConfigSettings(activeModel),
      permissions: this.#buildConfigPermissions(),
      commands: this.#buildSlashCommands(),
      routineStates,
      topic,
      isTopicChat: (id) => this.#isTopicChat(id),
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

  async #handleSubbotCreateCommand(
    chatId: number,
    rawText: string,
    imagePath: string | undefined,
    context: Context,
  ): Promise<void> {
    const topicsMod = this.#modules.find((m) => typeof m.createSubbotChat === "function");
    if (!topicsMod?.createSubbotChat) {
      await this.#messenger.sendText(chatId, "Subbot creation is not available on this bot.");
      return;
    }
    const body = rawText.slice("/subbot".length).trim();
    if (!body) {
      await this.#messenger.sendText(chatId, "Usage: /subbot <name>\n<optional instructions>");
      return;
    }
    const newlineIdx = body.indexOf("\n");
    const name = (newlineIdx === -1 ? body : body.slice(0, newlineIdx)).trim();
    const brief = newlineIdx === -1 ? "" : body.slice(newlineIdx + 1).trim();
    if (!name || name.length > 80) {
      await this.#messenger.sendText(chatId, "Subbot name must be between 1 and 80 characters.");
      return;
    }
    const ownerAddr = await this.#messenger.getChatOwnerAddr?.(chatId);
    const ownerContactId = (await this.#messenger.getChatOwnerContactId?.(chatId)) ?? undefined;
    if (!ownerAddr) {
      await this.#messenger.sendText(chatId, "Could not resolve owner address for subbot creation.");
      return;
    }
    try {
      const created = await topicsMod.createSubbotChat({
        name,
        brief: brief || undefined,
        imagePath,
        ownerAddr,
        ownerContactId,
      });
      if (created.alreadyExists) {
        await this.#messenger.sendText(chatId, `Subbot "${created.name}" already exists.`);
        return;
      }
      try {
        await this.#publishFreshConfigCard(created.chatId, context);
      } catch (err) {
        console.error(`[subbot] initial config card failed for chat ${created.chatId}:`, err);
      }
    } catch (err) {
      await this.#messenger.sendText(
        chatId,
        `Could not create subbot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async #handleSubbotArchiveCommand(chatId: number): Promise<void> {
    const topicsMod = this.#modules.find((m) => typeof m.archiveTopicByChatId === "function");
    if (!topicsMod?.archiveTopicByChatId) return;
    try {
      await topicsMod.archiveTopicByChatId(chatId);
    } catch (err) {
      console.error(`[subbot] archive failed for chat ${chatId}:`, err);
    }
  }

  async #flushPendingImageBurst(chatId: number): Promise<void> {
    const burst = this.#pendingImageBursts.get(chatId);
    if (!burst) return;
    clearTimeout(burst.timer);
    this.#pendingImageBursts.delete(chatId);
    await this.#processIncomingBatch(chatId, burst.messages, burst.context);
  }

  async handleIncomingMessage(
    msg: IncomingMessage,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const chatKind = msg.chatKind ?? (this.#isTopicChat(msg.chatId) ? "topic" : "single");
    if (chatKind === "single") {
      const snap = await this.#harness.snapshot(BotStateDoc, context);
      if (snap?.primaryChatId === undefined) {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if (doc.primaryChatId === undefined) {
            doc.primaryChatId = msg.chatId;
          }
        }, context);
      }
    }
    for (const mod of this.#modules) {
      if (mod.onIncomingChat) {
        await mod.onIncomingChat({
          chatId: msg.chatId,
          chatKind,
          ...(msg.chatName ? { chatName: msg.chatName } : {}),
        });
      }
    }

    const senderRole: "owner" | "guest" = msg.senderRole === "guest" ? "guest" : "owner";
    this.#lastSenderRoleByChat.set(msg.chatId, senderRole);

    const trimmedText = msg.text.trim();
    const lowerText = trimmedText.toLowerCase();
    if (
      senderRole === "owner" &&
      (lowerText === "/subbot" || lowerText.startsWith("/subbot ") || lowerText.startsWith("/subbot\n"))
    ) {
      await this.#flushPendingImageBurst(msg.chatId);
      const imagePath =
        msg.media?.viewType === "Image" && msg.media.downloadState === "Done" && msg.media.filePath
          ? msg.media.filePath
          : undefined;
      await this.#handleSubbotCreateCommand(msg.chatId, trimmedText, imagePath, context);
      return;
    }

    if (senderRole === "owner" && lowerText === "/subbot-archive") {
      await this.#flushPendingImageBurst(msg.chatId);
      await this.#handleSubbotArchiveCommand(msg.chatId);
      return;
    }

    const isSlashCommand = !msg.media && trimmedText.startsWith("/");
    const isPlainText =
      isSlashCommand ||
      (!msg.media &&
        !msg.quoteText &&
        !msg.location &&
        !msg.vcard &&
        msg.viewType === "Text");
    if (isPlainText) {
      await this.#flushPendingImageBurst(msg.chatId);
      if (senderRole === "guest" && isSlashCommand && msg.text.trim().toLowerCase() !== "/status") {
        await this.#messenger.sendText(msg.chatId, "Aquesta comanda només la pot executar el propietari del bot.");
        return;
      }
      const deliveredText =
        senderRole === "guest" && !isSlashCommand
          ? `[Missatge d'invitat: ${msg.senderAddr}]\n${msg.text}`
          : msg.text;
      await this.handleIncomingText(msg.chatId, msg.msgId, deliveredText, context);
      return;
    }

    const canBurst =
      this.#mediaBurstMs > 0 &&
      msg.media?.viewType === "Image" &&
      msg.media.downloadState === "Done" &&
      Boolean(msg.media.filePath);

    if (canBurst) {
      const existing = this.#pendingImageBursts.get(msg.chatId);
      if (existing) {
        clearTimeout(existing.timer);
        existing.messages.push(msg);
        if (existing.messages.length >= MAX_IMAGE_BURST_ITEMS) {
          this.#pendingImageBursts.delete(msg.chatId);
          await this.#processIncomingBatch(msg.chatId, existing.messages, context);
          return;
        }
        existing.timer = setTimeout(() => {
          void this.#flushPendingImageBurst(msg.chatId).catch(() => {});
        }, this.#mediaBurstMs);
        existing.timer.unref();
        return;
      }

      const timer = setTimeout(() => {
        void this.#flushPendingImageBurst(msg.chatId).catch(() => {});
      }, this.#mediaBurstMs);
      timer.unref();
      this.#pendingImageBursts.set(msg.chatId, { messages: [msg], timer, context });
      return;
    }

    await this.#flushPendingImageBurst(msg.chatId);
    await this.#processIncomingBatch(msg.chatId, [msg], context);
  }

  async #processIncomingBatch(
    chatId: number,
    batch: readonly IncomingMessage[],
    context: Context,
  ): Promise<void> {
    if (batch.length === 0) return;
    const firstMsgId = batch[0]!.msgId;
    const inboxDir = this.#workspaceDir ? join(this.#workspaceDir, "inbox") : undefined;

    const parts: string[] = [];
    let onlyDownloadFailure = true;

    for (const msg of batch) {
      const msgLines: string[] = [];
      if (msg.quoteText) {
        msgLines.push(`[Quoted message]: ${msg.quoteText}`);
      }
      if (msg.vcard) {
        msgLines.push(`[Contact card: ${msg.vcard.displayName} <${msg.vcard.addr}>]`);
      }
      if (msg.location) {
        msgLines.push(`[Location: ${msg.location.latitude}, ${msg.location.longitude}]`);
      }

      const media = msg.media;
      if (media) {
        if (media.downloadState === "Failure" || media.downloadState === "Undecipherable") {
          msgLines.push(`[Attachment (${media.viewType}) failed to download: ${media.downloadState}]`);
        } else {
          onlyDownloadFailure = false;
          if (media.filePath && inboxDir) {
            try {
              const staged = stageIncomingFile(inboxDir, msg.msgId, media.filePath, {
                fileName: media.fileName,
                nowMs: this.#now(),
              });
              const isVoice = media.viewType === "Voice";
              const isAudio = media.viewType === "Audio";
              if (isVoice || isAudio) {
                const durLabel = formatDurationMs(media.durationMs);
                const maxDur = isVoice ? MAX_VOICE_DURATION_MS : MAX_AUDIO_DURATION_MS;
                const kindLabel = isVoice ? "Voice note" : `Audio file "${staged.fileName}"`;
                if (media.durationMs > maxDur) {
                  msgLines.push(
                    `[${kindLabel}${durLabel ? ` (${durLabel})` : ""} exceeds transcription duration limit; saved at ${staged.absPath}]`,
                  );
                } else if (!this.#speech) {
                  msgLines.push(
                    `[${kindLabel}${durLabel ? ` (${durLabel})` : ""} received, but STT server is not configured; saved at ${staged.absPath}]`,
                  );
                } else {
                  await this.#messenger.sendPresence?.(
                    chatId,
                    "working",
                    getSystemMessages(this.#resolveChatLocale(chatId)).presenceTranscribing,
                    10000,
                  );
                  try {
                    const { text: transcript } = await this.#speech.transcribe(staged.absPath, {
                      filename: staged.fileName,
                      mimeType: media.fileMime ?? undefined,
                    });
                    if (transcript) {
                      msgLines.push(
                        `[${kindLabel}${durLabel ? ` (${durLabel})` : ""}]: ${transcript}\n(Saved audio: ${staged.absPath})`,
                      );
                    } else {
                      msgLines.push(
                        `[${kindLabel}${durLabel ? ` (${durLabel})` : ""}: no speech detected]\n(Saved audio: ${staged.absPath})`,
                      );
                    }
                  } catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    msgLines.push(
                      `[${kindLabel}${durLabel ? ` (${durLabel})` : ""}: transcription failed (${reason}); saved at ${staged.absPath}]`,
                    );
                  }
                }
              } else if (staged.detectedImageMime) {
                const kind =
                  media.viewType === "Sticker"
                    ? "sticker"
                    : media.viewType === "Gif"
                      ? "GIF"
                      : "image";
                msgLines.push(
                  `Attached ${kind} "${staged.fileName}" (${formatBytes(staged.bytes)}): ${staged.absPath}\n${buildImageMarker(staged.relPath)}`,
                );
              } else {
                const mimePart = media.fileMime ? `, ${media.fileMime}` : "";
                msgLines.push(
                  `Attached ${media.viewType.toLowerCase()} "${staged.fileName}" (${formatBytes(staged.bytes)}${mimePart}): ${staged.absPath}`,
                );
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              msgLines.push(`[Attachment (${media.viewType}) could not be staged: ${reason}]`);
            }
          } else if (media.filePath) {
            msgLines.push(`Attached ${media.viewType.toLowerCase()}: ${media.filePath}`);
          } else {
            msgLines.push(`[Attachment (${media.viewType}) has no local file path]`);
          }
        }
      } else {
        onlyDownloadFailure = false;
      }

      if (msg.text) {
        onlyDownloadFailure = false;
        msgLines.push(msg.text);
      }

      if (msgLines.length > 0) {
        parts.push(msgLines.join("\n"));
      }
    }

    if (parts.length === 0) return;

    if (onlyDownloadFailure && batch.length === 1) {
      await this.#messenger.sendText(
        chatId,
        "Could not download that attachment from Delta Chat. Try sending it again.",
      );
      return;
    }

    const assembled = parts.join("\n\n");
    await this.#submitUserInput(chatId, firstMsgId, assembled, context);
  }

  async #submitUserInput(
    chatId: number,
    msgId: number,
    content: string,
    context: Context,
  ): Promise<void> {
    const conversationId = await this.#getOrCreateConversation(chatId, context);

    // Transparently ensure a live bot-config card exists once per 1:1 DM or strictly 2-member bot topic chat
    // so Digues's header gear works without /config.
    const supportsNativeBotUi = this.#messenger.isNativeBotUiChat
      ? await this.#messenger.isNativeBotUiChat(chatId)
      : !this.#isTopicChat(chatId);
    if (
      this.#workspaceDir &&
      this.#messenger.sendBotConfigCard &&
      supportsNativeBotUi &&
      !this.#configInitInFlight.has(chatId)
    ) {
      this.#configInitInFlight.add(chatId);
      try {
        const snapDoc = await this.#harness.snapshot(BotStateDoc, context);
        const hasOpenConfig = Object.values(snapDoc?.configCardsByMsgId ?? {}).some(
          (c) => c.chatId === chatId && c.snapshot.state === "open",
        );
        if (!hasOpenConfig) {
          const activeModel = this.#resolvePreferredModelForChat(snapDoc, chatId);
          const topic = this.#getTopicByChatId(chatId);
          const routineStates = await this.#getRoutineRuntimeStates(context);
          const cfgSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
            seq: 1,
            title: topic ? `${topic.name} settings` : `${this.#getBotName()} settings`,
            settings: this.#buildConfigSettings(activeModel),
            permissions: this.#buildConfigPermissions(),
            commands: this.#buildSlashCommands(),
            routineStates,
            topic,
            isTopicChat: (id) => this.#isTopicChat(id),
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
      const msgs = getSystemMessages(this.#resolveChatLocale(chatId));
      await this.#messenger.sendText(chatId, msgs.errorDailyLimit);
      return;
    }

    // Never leave the interactive conversation wedged on an unanswered card.
    await this.cancelOpenCardsForConversation(conversationId, context);

    const conv = await this.#harness.conversation(conversationId, context);
    if (!conv) return;

    // Sync preferred/effective model onto existing conversations (covers restarts, env/default changes, and cooldown recovery).
    const latestState = await this.#harness.snapshot(BotStateDoc, context);
    const preferredModel = this.#resolvePreferredModelForChat(latestState, chatId);
    const picked = selectEffectiveModel({
      preferred: preferredModel,
      fallbackModels: this.#fallbackModels,
      models: this.#models,
      cooldowns: latestState?.modelCooldowns,
      nowMs: this.#now(),
      allowAllCoolingFallback: true,
    });
    const desiredModel = picked.model ?? preferredModel;
    const convAgent = await conv.agent(context);
    if (!sameModel(convAgent.model, desiredModel) || convAgent.thinkingLevel !== INTERACTIVE_THINKING_LEVEL) {
      await conv.configure({ model: desiredModel, thinkingLevel: INTERACTIVE_THINKING_LEVEL }, context);
    }

    await this.#messenger.sendPresence?.(
      chatId,
      "thinking",
      getSystemMessages(this.#resolveChatLocale(chatId)).presenceThinking,
      10000,
    );

    const clockPrefix = formatClockPrefix(this.#now(), this.#timeZone);
    await conv.submit(
      {
        type: "input",
        content: `${clockPrefix}\n${content}`,
        requestId: `dc:${this.#messenger.accountId}:${msgId}`,
        whenBusy: "followUp",
      },
      context,
    );
  }

  async handleIncomingText(
    chatId: number,
    msgId: number,
    text: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const trimmedRaw = text.trim();
    const trimmedCmd = trimmedRaw.toLowerCase();
    this.#observeChatText(chatId, trimmedRaw);

    if (trimmedCmd === "/status") {
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const activeTasksCount = Object.values(state?.tasksById ?? {}).filter(
        (t) => t.chatId === chatId && !TERMINAL_TASK_STATES.has(t.state),
      ).length;
      const topic = this.#getTopicByChatId(chatId);
      const summary = formatBotDiagnostics({
        workspaceDir: this.#workspaceDir,
        activeModel: this.#resolvePreferredModelForChat(state, chatId),
        activeTasksCount,
        hasIdentityModule: this.#modules.some((m) => m.name === "identity"),
        ...(topic ? { topicName: topic.name, topicSlug: topic.slug } : {}),
      });
      await this.#messenger.sendText(chatId, summary);
      return;
    }

    if (trimmedCmd === "/stop" || trimmedCmd.startsWith("/stop ")) {
      const arg = trimmedRaw.slice("/stop".length).trim();
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const running = Object.values(state?.tasksById ?? {})
        .filter((t) => t.chatId === chatId && !TERMINAL_TASK_STATES.has(t.state))
        .sort((a, b) => b.createdAt - a.createdAt);
      if (running.length === 0) {
        await this.#messenger.sendText(chatId, "No hi ha cap tasca en segon pla en marxa.");
        return;
      }
      let target = running[0]!;
      if (arg) {
        const idx = Number(arg.replace(/^#/, ""));
        if (Number.isInteger(idx) && idx >= 1 && idx <= running.length) {
          target = running[running.length - idx]!;
        } else {
          const found = running.find((t) => t.taskId === arg);
          if (!found) {
            await this.#messenger.sendText(chatId, `No he trobat cap tasca activa "${arg}".`);
            return;
          }
          target = found;
        }
      }
      let claimedSnap: ReturnType<typeof buildAssistantTaskSnapshot> | null = null;
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const cur = doc.tasksById?.[target.taskId];
        if (!cur || TERMINAL_TASK_STATES.has(cur.state)) return;
        const nextSeq = cur.seq + 1;
        doc.tasksById![target.taskId] = { ...cur, state: "stopped", seq: nextSeq };
        if (cur.childConversationId !== undefined && doc.interactiveTaskConversations) {
          delete doc.interactiveTaskConversations[String(cur.childConversationId)];
          this.#secrets?.cleanupConversation(String(cur.childConversationId));
        }
        this.#secrets?.cleanupTask(target.taskId);
        claimedSnap = buildAssistantTaskSnapshot({
          seq: nextSeq,
          state: "stopped",
          title: cur.title,
          statusLine: "Aturada",
          canStop: false,
        });
      }, context);
      if (target.childConversationId !== undefined) {
        await cancelOpenCardsForConversationAndEcho(
          {
            harness: this.#harness,
            messenger: this.#messenger,
            secrets: this.#secrets,
            forms: this.#forms,
          },
          target.childConversationId as ConversationId,
          context,
        );
        await this.#cancelSleepingSignals(
          { conversationId: target.childConversationId as ConversationId },
          "cancelled",
          context,
        ).catch(() => {});
      }
      await this.#harness.abortTask(Number(target.taskId) as TaskId, context);
      if (claimedSnap && target.msgId !== undefined) {
        await this.#messenger.sendAssistantTaskUpdate?.(chatId, target.msgId, claimedSnap, false).catch(() => {});
      }
      await this.#clearWaitingPresenceIfNoOpenCards(chatId, context);
      await this.#messenger.sendText(chatId, `Aturada: ${target.title}`);
      return;
    }

    if (trimmedCmd === "/model" || trimmedCmd.startsWith("/model ")) {
      const arg = trimmedRaw.slice("/model".length).trim();
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const nowMs = this.#now();
      const preferredModel = this.#resolvePreferredModelForChat(state, chatId);
      const picked = selectEffectiveModel({
        preferred: preferredModel,
        fallbackModels: this.#fallbackModels,
        models: this.#models,
        cooldowns: state?.modelCooldowns,
        nowMs,
        allowAllCoolingFallback: true,
      });
      const currentModel = picked.model ?? preferredModel;
      const formatWithId = (ref: ModelRef): string => {
        const preset = this.#modelPresets.find((p) => sameModel(p, ref));
        return preset
          ? `${preset.alias} (${ref.provider}/${ref.modelId})`
          : `${ref.provider}/${ref.modelId}`;
      };
      const currentLabel = formatWithId(currentModel);

      if (!arg) {
        const lines = [`Active model: ${currentLabel}`];
        if (!sameModel(currentModel, preferredModel)) {
          const prefCd = getActiveCooldown(preferredModel, state?.modelCooldowns, nowMs);
          const prefNote = prefCd ? ` (${formatCooldownLabel(prefCd, this.#timeZone)})` : "";
          lines.push(`Preferred model: ${formatWithId(preferredModel)}${prefNote}`);
        }
        lines.push("", "Available models:");
        for (const p of this.#modelPresets) {
          const available = this.#models.getModel(p.provider, p.modelId) !== undefined;
          const mark = sameModel(p, currentModel) ? "*" : "-";
          const cd = getActiveCooldown(p, state?.modelCooldowns, nowMs);
          const notes: string[] = [];
          if (!available) notes.push("unavailable");
          if (cd) notes.push(formatCooldownLabel(cd, this.#timeZone));
          const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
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

    if (trimmedCmd === "/compact" || trimmedCmd.startsWith("/compact ")) {
      const instructions = trimmedRaw.slice("/compact".length).trim() || undefined;
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const convId = state?.chats[String(chatId)] as ConversationId | undefined;
      const conv = convId !== undefined ? await this.#harness.conversation(convId, context) : undefined;
      if (!conv) {
        await this.#messenger.sendText(chatId, "No active conversation to compact yet.");
        return;
      }

      const liveBefore = await this.#harness.snapshot(LiveDoc, conv.id, context);
      if (liveBefore?.run) {
        try {
          await conv.compact(instructions, context);
          await this.#messenger.sendText(
            chatId,
            "A turn is currently running; queued compaction for the next boundary.",
          );
        } catch (err) {
          await this.#messenger.sendText(
            chatId,
            `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }

      const beforeView = await conv.context(context);
      const beforeTokens = estimateContextViewTokens(beforeView);
      const beforeEntries = beforeView.entries.length;

      await this.#messenger.sendPresence?.(
        chatId,
        "working",
        getSystemMessages(this.#resolveChatLocale(chatId)).presenceCompacting,
        15000,
      );
      let taskId: unknown;
      try {
        taskId = await conv.compact(instructions, context);
        await conv.waitForIdle(context);
      } catch (err) {
        await this.#messenger.sendText(
          chatId,
          `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      } finally {
        await this.#messenger.sendPresence?.(chatId, "idle");
      }

      const afterView = await conv.context(context);
      const afterTokens = estimateContextViewTokens(afterView);
      const liveAfter = await this.#harness.snapshot(LiveDoc, conv.id, context);
      const newFailure =
        liveAfter?.compactionFailure && liveAfter.compactionFailure.taskId === taskId
          ? liveAfter.compactionFailure
          : undefined;

      if (newFailure) {
        await this.#messenger.sendText(
          chatId,
          `Compaction failed: ${newFailure.error.slice(0, 200)}`,
        );
        return;
      }

      if (afterView.entries.length < beforeEntries || afterTokens < beforeTokens) {
        await this.#messenger.sendText(
          chatId,
          `Compacted conversation history (~${formatTokenCount(beforeTokens)} -> ~${formatTokenCount(afterTokens)} tokens).`,
        );
      } else {
        await this.#messenger.sendText(
          chatId,
          `Nothing to compact yet (history is already short, ~${formatTokenCount(beforeTokens)} tokens).`,
        );
      }
      return;
    }

    if (trimmedCmd === "/secrets" || trimmedCmd.startsWith("/secrets ")) {
      if (!this.#secrets) {
        await this.#messenger.sendText(chatId, "Secret vault is not enabled on this bot.");
        return;
      }
      const rawArg = text.trim().slice("/secrets".length).trim();
      if (!rawArg) {
        try {
          const entries = await this.#secrets.listVault();
          if (entries.length === 0) {
            await this.#messenger.sendText(
              chatId,
              `Secret vault (${this.#secrets.backend}) is empty.`,
            );
            return;
          }
          const lines = [`Saved secrets (${this.#secrets.backend}):`, ""];
          for (const e of entries) {
            const hosts = e.allowedHosts.length > 0 ? ` [${e.allowedHosts.join(", ")}]` : "";
            const fields = e.fieldIds.length > 0 ? ` (${e.fieldIds.join(", ")})` : "";
            lines.push(`- ${e.name}${fields}${hosts}`);
          }
          lines.push("", "Delete one: /secrets delete <name>");
          await this.#messenger.sendText(chatId, lines.join("\n"));
        } catch (err) {
          await this.#messenger.sendText(
            chatId,
            `Failed to list secrets: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      if (rawArg.toLowerCase().startsWith("delete ")) {
        const target = rawArg.slice("delete ".length).trim();
        if (!target) {
          await this.#messenger.sendText(chatId, "Usage: /secrets delete <name>");
          return;
        }
        try {
          const ok = await this.#secrets.deleteFromVault(target);
          await this.#messenger.sendText(
            chatId,
            ok ? `Deleted secret "${target}" from vault.` : `Secret "${target}" not found in vault.`,
          );
        } catch (err) {
          await this.#messenger.sendText(
            chatId,
            `Failed to delete secret: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      await this.#messenger.sendText(chatId, "Usage: /secrets or /secrets delete <name>");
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
      const isStart = trimmedCmd === "/start";
      const msgs = getSystemMessages(this.#resolveChatLocale(chatId));
      const ANCHOR_RESYNC_COOLDOWN_MS = 60_000;
      if (this.#syncInFlight.has(chatId)) {
        return;
      }
      const now = this.#now();
      const lastSyncAt = this.#lastSyncAtByChat.get(chatId);
      if (lastSyncAt !== undefined && now - lastSyncAt < ANCHOR_RESYNC_COOLDOWN_MS) {
        if (!isStart) {
          const waitSec = Math.max(1, Math.ceil((ANCHOR_RESYNC_COOLDOWN_MS - (now - lastSyncAt)) / 1000));
          await this.#messenger.sendText(chatId, msgs.syncCooldown(waitSec));
        }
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
          await this.#messenger.sendText(chatId, isStart ? msgs.startGreeting : msgs.syncEmpty);
          return;
        }
        this.#lastSyncAtByChat.set(chatId, this.#now());
        await this.#messenger.sendText(chatId, isStart ? msgs.startGreeting : msgs.syncDone);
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

    await this.#submitUserInput(chatId, msgId, text, context);
  }

  /**
   * Expires any persisted open secret cards whose in-memory handoff key was lost across a restart,
   * and wakes any sleeping durable secret/form tasks (even if their bookkeeping entry was already gone).
   */
  async expireOrphanedSecretCards(context: Context = BACKGROUND_CONTEXT): Promise<number> {
    let expiredCount = 0;
    if (this.#secrets && this.#messenger.sendSecretUpdate) {
      const state = await this.#harness.snapshot(BotStateDoc, context);
      const entries = Object.values(state?.secretCards ?? {});
      for (const entry of entries) {
        if (this.#secrets.getPendingByCardId(entry.cardId)) continue;
        const terminal = buildTerminalSecretSnapshot(entry.snapshot, "expired");
        await this.#harness.commit(async (tx) => {
          const rawTaskId = entry.taskId ?? entry.cardId.replace(/^secret:/, "");
          const numericTaskId = Number(rawTaskId);
          if (Number.isFinite(numericTaskId) && numericTaskId > 0) {
            await tx.signal(numericTaskId as TaskId, SecretSignal, entry.cardId, { outcome: "expired" });
          }
          const doc = await tx.doc(BotStateDoc);
          if (doc.secretCards) delete doc.secretCards[entry.cardId];
        }, context);
        try {
          await this.#messenger.sendSecretUpdate(entry.chatId, entry.msgId, terminal, false);
        } catch {
          // Best-effort echo on restart.
        }
        expiredCount += 1;
      }
    }
    // Scan durable sleeping tasks directly so any orphaned SecretSignal or FormSignal
    // (including already-wedged conversations from prior restarts) always wakes up cleanly.
    const woken = await this.#cancelSleepingSignals({}, "expired", context).catch(() => 0);
    return expiredCount + woken;
  }

  async handleWebxdcUpdate(
    chatId: number,
    msgId: number,
    serial: number,
    payload: unknown,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<"delivered" | "ignored" | "duplicate" | "closed"> {
    const guestState = await this.#harness.snapshot(BotStateDoc, context);
    const guestCard = guestState?.guestApprovalCards?.[String(msgId)];
    if (guestCard && guestCard.chatId === chatId) {
      const parsed = parseIncomingAction(payload, guestCard.snapshot);
      if (!parsed || parsed.action !== "answer" || !parsed.options || parsed.options.length === 0) {
        return "ignored";
      }
      const choice = parsed.options[0];
      if (choice !== "allow_chat" && choice !== "allow_always" && choice !== "ignore") {
        return "ignored";
      }
      if (choice === "allow_chat") {
        await this.#messenger.approveGroupGuest?.(guestCard.guestChatId, guestCard.guestAddr, "chat");
      } else if (choice === "allow_always") {
        await this.#messenger.approveGroupGuest?.(guestCard.guestChatId, guestCard.guestAddr, "global");
      } else {
        await this.#messenger.ignoreGroupGuest?.(guestCard.guestChatId, guestCard.guestAddr);
      }
      const terminal: AskSnapshot = {
        ...guestCard.snapshot,
        seq: guestCard.snapshot.seq + 1,
        state: "answered",
        answer: { options: [choice] },
      };
      await this.#messenger.sendAskUpdate(chatId, msgId, terminal, false).catch(() => {});
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        if (doc.guestApprovalCards) delete doc.guestApprovalCards[String(msgId)];
      }, context);
      if (choice === "allow_chat") {
        await this.#messenger
          .sendText(chatId, `Fet: a partir d'ara també faré cas a ${guestCard.guestName} a "${guestCard.guestChatName}".`)
          .catch(() => {});
      } else if (choice === "allow_always") {
        await this.#messenger
          .sendText(chatId, `Fet: a partir d'ara també faré cas a ${guestCard.guestName} a tots els teus canals.`)
          .catch(() => {});
      }
      return "delivered";
    }

    if (this.#forms) {
      const handled = await this.#forms.handleClientAction(chatId, msgId, payload);
      if (handled) {
        await this.#clearWaitingPresenceIfNoOpenCards(chatId, context);
        return "delivered";
      }
    }

    if (this.#secrets) {
      const pendingSecret = this.#secrets.getPendingByMsgId(msgId);
      if (pendingSecret && pendingSecret.chatId === chatId) {
        const res = await this.#secrets.handleClientAction(chatId, msgId, payload, this.#now());
        if (res.status === "ignored") return "ignored";
        if (res.status === "retry") {
          await this.#harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            if (doc.secretCards?.[res.cardId]) {
              doc.secretCards[res.cardId] = {
                ...doc.secretCards[res.cardId]!,
                snapshot: res.retrySnapshot,
              };
            }
          }, context);
          if (this.#messenger.sendSecretUpdate) {
            await this.#messenger.sendSecretUpdate(chatId, msgId, res.retrySnapshot, false);
          }
          return "delivered";
        }
        const taskId = pendingSecret.taskId;
        await this.#harness.commit(async (tx) => {
          if (taskId) {
            await tx.signal(
              Number(taskId) as TaskId,
              SecretSignal,
              res.cardId,
              res.status === "received"
                ? {
                    outcome: "received",
                    ref: res.ref,
                    fieldIds: res.fieldIds,
                    allowedHosts: res.allowedHosts,
                    expiresAt: res.expiresAt,
                    ...(res.vaultName ? { vaultName: res.vaultName } : {}),
                  }
                : { outcome: res.status },
            );
          }
          const doc = await tx.doc(BotStateDoc);
          if (doc.secretCards) delete doc.secretCards[res.cardId];
        }, context);
        if (this.#messenger.sendSecretUpdate) {
          await this.#messenger.sendSecretUpdate(chatId, msgId, res.terminalSnapshot, false).catch(() => {});
        }
        await this.#clearWaitingPresenceIfNoOpenCards(chatId, context);
        return "delivered";
      }
    }

    const state = await this.#harness.snapshot(BotStateDoc, context);
    if (!state) return "ignored";

    const bgTaskId = state.taskByMsgId?.[String(msgId)];
    if (bgTaskId) {
      const taskRec = state.tasksById?.[bgTaskId];
      if (!taskRec || taskRec.chatId !== chatId || TERMINAL_TASK_STATES.has(taskRec.state)) {
        return "ignored";
      }
      const prevSerial = state.lastSerialByMsgId[String(msgId)] ?? 0;
      if (serial <= prevSerial) return "ignored";
      const commitTaskSerial = async (): Promise<void> => {
        await this.#harness.commit(async (tx) => {
          const doc = await tx.doc(BotStateDoc);
          if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
            doc.lastSerialByMsgId[String(msgId)] = serial;
          }
        }, context);
      };
      if (!isIncomingTaskStopAction(payload)) {
        await commitTaskSerial();
        return "ignored";
      }
      let claimedSnap: ReturnType<typeof buildAssistantTaskSnapshot> | null = null;
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        const cur = doc.tasksById?.[bgTaskId];
        if (cur && !TERMINAL_TASK_STATES.has(cur.state)) {
          const nextSeq = cur.seq + 1;
          doc.tasksById![bgTaskId] = { ...cur, state: "stopped", seq: nextSeq };
          if (cur.childConversationId !== undefined && doc.interactiveTaskConversations) {
            delete doc.interactiveTaskConversations[String(cur.childConversationId)];
            this.#secrets?.cleanupConversation(String(cur.childConversationId));
          }
          this.#secrets?.cleanupTask(bgTaskId);
          claimedSnap = buildAssistantTaskSnapshot({
            seq: nextSeq,
            state: "stopped",
            title: cur.title,
            statusLine: "Aturada",
            canStop: false,
          });
        }
        if ((doc.lastSerialByMsgId[String(msgId)] ?? 0) < serial) {
          doc.lastSerialByMsgId[String(msgId)] = serial;
        }
      }, context);
      if (taskRec.childConversationId !== undefined) {
        await cancelOpenCardsForConversationAndEcho(
          {
            harness: this.#harness,
            messenger: this.#messenger,
            secrets: this.#secrets,
            forms: this.#forms,
          },
          taskRec.childConversationId as ConversationId,
          context,
        );
        await this.#cancelSleepingSignals(
          { conversationId: taskRec.childConversationId as ConversationId },
          "cancelled",
          context,
        ).catch(() => {});
      }
      await this.#harness.abortTask(Number(taskRec.taskId) as TaskId, context);
      if (claimedSnap) {
        await this.#messenger.sendAssistantTaskUpdate?.(chatId, msgId, claimedSnap, false).catch(() => {});
      }
      await this.#clearWaitingPresenceIfNoOpenCards(chatId, context);
      return "delivered";
    }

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
      let routineStates = await this.#getRoutineRuntimeStates(context);
      const nextSnap = await applyBotConfigAction(workspaceDir, configCard.snapshot, action, {
        getSettings: () => this.#buildConfigSettings(currentActiveModel),
        getPermissions: () => this.#buildConfigPermissions(),
        getCommands: () => this.#buildSlashCommands(),
        getRoutineStates: () => routineStates,
        onToggleRoutine: async (routineId, enabled) => {
          if (!enabled) return;
          await this.#harness.commit(async (tx) => {
            const sched = await tx.doc(SchedulesDoc);
            const cur = sched.routines[routineId];
            if (cur) {
              cur.failStreak = 0;
              delete cur.lastError;
            }
          }, context);
          routineStates = await this.#getRoutineRuntimeStates(context);
        },
        onUpdateRoutine: async (def) => {
          const nowMs = this.#now();
          const nextAt = computeNextRoutineAt(def.schedule, nowMs);
          await this.#harness.commit(async (tx) => {
            const sched = await tx.doc(SchedulesDoc);
            const cur = sched.routines[def.id];
            if (cur) {
              cur.nextAt = nextAt;
              cur.contentHash = def.contentHash;
              if (def.enabled) {
                cur.failStreak = 0;
                delete cur.lastError;
              }
            } else {
              sched.routines[def.id] = {
                nextAt,
                runs: 0,
                failStreak: 0,
                contentHash: def.contentHash,
                ...(def.ownerChatId !== undefined ? { ownerChatId: def.ownerChatId } : {}),
              };
            }
          }, context);
          routineStates = await this.#getRoutineRuntimeStates(context);
          const label = configCard.snapshot.routines.find((r) => r.id === def.id)?.label ?? def.id;
          await this.#refreshAllOpenConfigCards(context, {
            notice: `Saved ${label}`,
            excludeMsgId: msgId,
          }).catch(() => {});
        },
        onRunRoutine: async (routineId) => {
          const r = loadRoutines(`${workspaceDir}/routines`).find((item) => item.id === routineId);
          if (!r) return;
          const targetChatId = r.ownerChatId ?? chatId;
          const modelRef = r.model
            ? (parseModelRef(r.model, this.#modelPresets) ?? this.#routineModel ?? this.#model)
            : (this.#routineModel ?? this.#model);
          void this.runRoutine({
            routineId: r.id,
            slotKey: `routine:${r.id}:manual:${this.#now()}`,
            prompt: r.prompt,
            maxTurns: r.maxTurns,
            chatId: targetChatId,
            model: modelRef,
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
          routineStates = await this.#getRoutineRuntimeStates(context);
          const label = configCard.snapshot.routines.find((r) => r.id === routineId)?.label ?? routineId;
          await this.#refreshAllOpenConfigCards(context, {
            notice: `Deleted ${label}`,
            excludeMsgId: msgId,
          }).catch(() => {});
        },
        onRevokePermission: async (id) => {
          try {
            const revoked = this.#approvals.revokeBySettingId(id);
            if (revoked) {
              await this.#refreshAllOpenConfigCards(context, {
                notice: `Revoked always-allow: ${revoked.label}`,
                excludeMsgId: msgId,
              }).catch(() => {});
            }
            return {
              notice: revoked
                ? `Revoked always-allow: ${revoked.label}`
                : "Permission already revoked.",
              permissions: this.#buildConfigPermissions(),
              settings: this.#buildConfigSettings(currentActiveModel),
            };
          } catch (err) {
            console.error("[bot-config] failed to save permission revocation:", err);
            return {
              notice: getSystemMessages(this.#resolveChatLocale(chatId)).configSaveFailed,
              permissions: this.#buildConfigPermissions(),
              settings: this.#buildConfigSettings(currentActiveModel),
            };
          }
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
          if (id === "voice_replies" && typeof value === "string") {
            const nextMode = parseVoiceReplyMode(value, this.#getSharedVoiceMode());
            this.#setSharedVoiceMode(nextMode);
            await this.#harness.commit(async (tx) => {
              const doc = await tx.doc(BotStateDoc);
              doc.voiceReplies = nextMode;
            }, context);
            await this.#refreshAllOpenConfigCards(context, {
              notice: `Voice replies: ${nextMode}`,
              excludeMsgId: msgId,
            }).catch(() => {});
            return {
              notice: `Voice replies set to ${nextMode}`,
              settings: this.#buildConfigSettings(currentActiveModel),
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
    await this.#clearWaitingPresenceIfNoOpenCards(card.chatId, context);
    return "closed";
  }
}

/**
 * Key-order-independent JSON serialization so config diffing ignores property insertion order
 * (preventing spurious `bot-config` WebXDC status updates on restart that unarchive non-muted chats).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
