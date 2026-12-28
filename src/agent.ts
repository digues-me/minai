import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./auth.ts";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  stream as openaiCompletionsStream,
  streamSimple as openaiCompletionsStreamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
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
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { arr, bool, lit, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
  parseIncomingBotConfigAction,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import { loadRoutines } from "./modules/routines.ts";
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

export type BotState = {
  chats: Record<string, number>;
  chatByConversation: Record<string, number>;
  cards: Record<string, StoredCard>;
  cardByMsgId: Record<string, string>;
  configCardsByMsgId: Record<string, StoredConfigCard>;
  lastSerialByMsgId: Record<string, number>;
  deliveredAnswers: Record<string, boolean>;
  dailySpendBaseline: Record<string, number>;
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
  }),
  checkpointWhen: () => true,
});

// --- Durable signals for ask v1 cards ---

const ApprovalSignal = defineSignal({
  name: "askbot.approval",
  version: 1,
  schema: obj({
    decision: union([lit("approve"), lit("deny"), lit("cancelled")]),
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

function utcDayKey(nowMs: number, conversationId: number): string {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return `${conversationId}:${day}`;
}

function trimVisibly(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const suffix = " ... [trimmed]";
  const keep = Math.max(1, maxChars - suffix.length);
  return `${chars.slice(0, keep).join("").trimEnd()}${suffix}`;
}

export interface ProviderConfig {
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly credentialsPath?: string;
}

/**
 * Configures pi-ai with API-key providers and optional file-backed OAuth
 * credentials (e.g. OpenAI Sign in with ChatGPT stored in data/oauth.json).
 */
export function createConfiguredModels(cfg: ProviderConfig): MutableModels {
  const credentials = cfg.credentialsPath ? new FileCredentialStore(cfg.credentialsPath) : undefined;
  const models = createModels(credentials ? { credentials } : undefined);
  if (cfg.baseUrl) {
    const custom = createProvider({
      id: cfg.provider,
      name: cfg.provider,
      baseUrl: cfg.baseUrl,
      auth: {
        apiKey: {
          name: `${cfg.provider} API key`,
          resolve: async () => ({
            auth: { apiKey: cfg.apiKey || "local", baseUrl: cfg.baseUrl },
            source: "AI_API_KEY",
          }),
        },
      },
      api: {
        stream: openaiCompletionsStream,
        streamSimple: openaiCompletionsStreamSimple,
      },
      models: [
        {
          id: cfg.modelId,
          name: cfg.modelId,
          api: "openai-completions",
          provider: cfg.provider,
          baseUrl: cfg.baseUrl,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 4096,
        },
      ],
    });
    models.setProvider(custom);
    return models;
  }

  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(googleProvider());
  models.setProvider(openrouterProvider());
  return models;
}

export interface AskBotOptions {
  readonly storage?: Storage;
  readonly sqlitePath?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly messenger: BotMessenger;
  readonly tools: readonly RegisteredBotTool[];
  readonly modules?: readonly BotModule[];
  readonly workspaceDir?: string;
  readonly botName?: string;
  readonly primaryChatId?: number;
  readonly rulesPath?: string;
  readonly rulesText?: string;
  readonly askTimeoutMs?: number;
  readonly maxReplyChars?: number;
  readonly maxTurns?: number;
  readonly maxDailyCostUsd?: number;
  readonly now?: () => number;
  readonly onReport?: (report: unknown) => void;
}

export class AskBotAgent {
  readonly #harness: Harness;
  readonly #messenger: BotMessenger;
  readonly #model: ModelRef;
  readonly #maxTurns: number;
  readonly #maxDailyCostUsd: number;
  readonly #now: () => number;
  readonly #modules: readonly BotModule[];
  readonly #workspaceDir?: string;
  readonly #botName: string;
  readonly #primaryChatId?: number;
  readonly #stopCallbacks: Array<() => Promise<void>> = [];
  readonly #configInitInFlight = new Set<number>();

  private constructor(
    harness: Harness,
    messenger: BotMessenger,
    model: ModelRef,
    maxTurns: number,
    maxDailyCostUsd: number,
    now: () => number,
    modules: readonly BotModule[],
    primaryChatId?: number,
    workspaceDir?: string,
    botName = "Minai",
  ) {
    this.#harness = harness;
    this.#messenger = messenger;
    this.#model = model;
    this.#maxTurns = maxTurns;
    this.#maxDailyCostUsd = maxDailyCostUsd;
    this.#now = now;
    this.#modules = modules;
    this.#primaryChatId = primaryChatId;
    this.#workspaceDir = workspaceDir;
    this.#botName = botName;
  }

  static async open(options: AskBotOptions, context: Context = BACKGROUND_CONTEXT): Promise<AskBotAgent> {
    const askTimeoutMs = options.askTimeoutMs ?? 3_600_000;
    const maxReplyChars = options.maxReplyChars ?? 900;
    const maxTurns = options.maxTurns ?? 8;
    const maxDailyCostUsd = options.maxDailyCostUsd ?? 0.5;
    const nowFn = options.now ?? (() => Date.now());
    const rulesText =
      options.rulesText ??
      (options.rulesPath ? readFileSync(options.rulesPath, "utf8").trim() : "Be concise and direct.");

    const policyByTool = new Map<string, ToolPolicyMeta>();
    for (const item of options.tools) {
      if (!item.policy) {
        throw new Error(
          `Tool "${item.tool.name}" registered without an explicit risk policy`,
        );
      }
      policyByTool.set(item.tool.name, item.policy);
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
        const snap = buildWorkspaceConfigSnapshot(options.workspaceDir, {
          seq: 1,
          title: `${options.botName ?? "Minai"} settings`,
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

    const hasSetBotAvatarTool =
      options.tools.some((t) => t.tool.name === "set_bot_avatar_pack") ||
      modules.some((m) => "set_bot_avatar_pack" in m.policies);
    const hasOpenBotConfigTool =
      options.tools.some((t) => t.tool.name === "open_bot_config") ||
      modules.some((m) => "open_bot_config" in m.policies);
    const builtInTools = [
      askUserTool,
      ...(hasSetBotAvatarTool ? [] : [setBotAvatarPackTool]),
      ...(hasOpenBotConfigTool || !options.workspaceDir ? [] : [openBotConfigTool]),
    ];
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
    const coreExtension = defineExtension({
      name: "askbot.core",
      tools: [...builtInTools, ...options.tools.map((t) => t.tool)],
      tasks: [DeliverReplyTask],
      sections: hasIdentityModule ? [] : [section("rules", () => rulesText, { tag: false })],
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
            if (chatId !== undefined) {
              await options.messenger.sendText(chatId, "Could not complete that request.");
              await options.messenger.sendPresence?.(chatId, "error", "Could not complete request", 6000);
            }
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

            // Default-deny: any tool without an explicit "read" risk requires approval.
            const policy = policyByTool.get(call.name);
            let risk = policy?.risk ?? "confirm";
            if (policy?.resolveRisk) {
              try {
                risk = policy.resolveRisk(argsObj);
              } catch {
                risk = "confirm";
              }
            }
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

            const usage = await api.snapshot(UsageDoc, api.conversationId, ctx);
            const totalCost = totalUsageCost(usage);
            const dayKey = utcDayKey(api.now(), api.conversationId);
            const docSnap = await getHarness().snapshot(BotStateDoc, ctx);
            const baseline = docSnap?.dailySpendBaseline[dayKey] ?? totalCost;
            if (totalCost - baseline >= maxDailyCostUsd) {
              return { block: "Daily spend limit reached" };
            }

            const signalKey = `approval:${api.taskId}:${digestArgs(argsObj)}`;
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

                const cardTitle = formatted.title ?? policy?.approvalTitle ?? call.name;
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

            if (state.value.decision === "approve") {
              await closeCardAndEcho(
                signalKey,
                { state: "answered", options: ["approve"] },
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

    return new AskBotAgent(
      harness,
      options.messenger,
      options.model,
      maxTurns,
      maxDailyCostUsd,
      nowFn,
      modules,
      options.primaryChatId,
      options.workspaceDir,
      options.botName ?? "Minai",
    );
  }

  get harness(): Harness {
    return this.#harness;
  }

  resume(): void {
    this.#harness.resume();
  }

  async startModules(): Promise<void> {
    const runtime: BotModuleRuntime = {
      runRoutine: (params) => this.runRoutine(params),
    };
    for (const mod of this.#modules) {
      if (mod.start) {
        const stop = await mod.start(runtime);
        this.#stopCallbacks.push(stop);
      }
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

  async runRoutine(
    params: { routineId: string; slotKey: string; prompt: string; maxTurns: number },
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ delivered: boolean; text: string }> {
    const state = await this.#harness.snapshot(BotStateDoc, context);
    const chatId =
      this.#primaryChatId ??
      (state ? Number(Object.keys(state.chats)[0] ?? NaN) : NaN);
    if (!Number.isFinite(chatId)) {
      return { delivered: false, text: "" };
    }

    // Each routine occurrence runs in its own isolated conversation bound to the owner's chatId.
    const conv = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: this.#model,
          maxTurns: params.maxTurns,
        },
      },
      context,
    );
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(BotStateDoc);
      doc.chatByConversation[conv.id] = chatId;
    }, context);

    const sub = await conv.submit(
      {
        type: "input",
        content: `[Routine: ${params.routineId}]\n${params.prompt}`,
        requestId: params.slotKey,
      },
      context,
    );
    const settled = await sub.wait(context);
    if (settled.status !== "done" || settled.type !== "input") {
      return { delivered: false, text: "" };
    }
    const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    const modelMsg = entry?.model?.[0];
    const text = modelMsg?.role === "assistant" ? extractAssistantText(modelMsg) : "";
    return {
      delivered: text.length > 0 && text.trim() !== "NO_REPLY",
      text,
    };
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

    const created = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: this.#model,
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

  async handleIncomingText(
    chatId: number,
    msgId: number,
    text: string,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<void> {
    const trimmedCmd = text.trim().toLowerCase();
    if (
      (trimmedCmd === "/config" || trimmedCmd === "/settings") &&
      this.#workspaceDir &&
      this.#messenger.sendBotConfigCard
    ) {
      // Close previous open config cards in this chat so BotStateDoc stays bounded.
      const priorSnap = await this.#harness.snapshot(BotStateDoc, context);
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
          const cfgSnap = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
            seq: 1,
            title: `${this.#botName} settings`,
          });
          const cfgMsgId = await this.#messenger.sendBotConfigCard(chatId, cfgSnap);
          await this.#harness.commit(async (tx) => {
            const doc = await tx.doc(BotStateDoc);
            if (!doc.configCardsByMsgId) doc.configCardsByMsgId = {};
            doc.configCardsByMsgId[String(cfgMsgId)] = { chatId, msgId: cfgMsgId, snapshot: cfgSnap };
          }, context);
        }
      } catch {
        // Best-effort auto-publish: never block or drop the user's normal chat turn.
      } finally {
        this.#configInitInFlight.delete(chatId);
      }
    }

    const usage = await this.#harness.snapshot(UsageDoc, conversationId, context);
    const totalCost = totalUsageCost(usage);
    const dayKey = utcDayKey(this.#now(), conversationId);
    let baseline = (await this.#harness.snapshot(BotStateDoc, context))?.dailySpendBaseline[dayKey];
    if (baseline === undefined) {
      await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(BotStateDoc);
        if (doc.dailySpendBaseline[dayKey] === undefined) {
          doc.dailySpendBaseline[dayKey] = totalCost;
        }
      }, context);
      baseline = totalCost;
    }
    if (totalCost - baseline >= this.#maxDailyCostUsd) {
      await this.#messenger.sendText(chatId, "Daily spend limit reached for this chat.");
      return;
    }

    // Never leave the interactive conversation wedged on an unanswered card.
    await this.cancelOpenCardsForConversation(conversationId, context);

    const conv = await this.#harness.conversation(conversationId, context);
    if (!conv) return;

    await this.#messenger.sendPresence?.(chatId, "thinking", "Thinking…", 10000);

    await conv.submit(
      {
        type: "input",
        content: text,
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
      const nextSnap = await applyBotConfigAction(workspaceDir, configCard.snapshot, action, {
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
      const decision: "approve" | "deny" | "cancelled" =
        action.action === "dismiss"
          ? "cancelled"
          : action.options?.[0] === "approve"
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
