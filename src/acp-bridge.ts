import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AcpClient,
  type AcpMcpServerConfig,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptContent,
  type AcpSessionUpdateEvent,
} from "./acp-client.ts";
import { loadWorkspaceMcpServers } from "./acp-mcp-config.ts";
import { AcpScheduler } from "./acp-scheduler.ts";
import { AlwaysAllowStore } from "./approvals.ts";
import {
  buildOpenApprovalSnapshot,
  buildOpenQuestionSnapshot,
  buildTerminalSnapshot,
  parseIncomingAction,
  type AskSnapshot,
} from "./ask.ts";
import {
  buildAssistantTaskSnapshot,
  isIncomingTaskStopAction,
  type AssistantTaskStep,
} from "./assistant-task.ts";
import {
  applyBotConfigAction,
  buildWorkspaceConfigSnapshot,
  parseIncomingBotConfigAction,
  type BotConfigCommand,
  type BotConfigSetting,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import { ChatMcpServer, type ChatMcpToolDefinition } from "./chat-mcp-server.ts";
import type { BotMessenger, IncomingMessage } from "./deltachat.ts";
import { isSymlinkPath, validateStyleContent } from "./modules/identity.ts";
import type { RoutineDefinition } from "./modules/routines.ts";
import { commitWorkspaceChange } from "./modules/workspace-git.ts";
import type { PresenceKind } from "./presence.ts";
import { normalizeChatTypography, stylePrefersNoTrailingPeriods } from "./typography.ts";

export const DEFAULT_ACP_MODEL = "gemini-4-neon";
export const DEFAULT_ACP_THOUGHT_LEVEL = "low";
export const DEFAULT_ACP_ROUTINE_MODEL = "gemini-helium";
export const DEFAULT_ACP_ROUTINE_THOUGHT_LEVEL = "low";

const ACP_MODEL_OPTIONS = [
  "gemini-4-neon",
  "gemini-helium",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
];

const ACP_THOUGHT_OPTIONS = ["low", "medium", "high", "extra"];

const ACP_COMMANDS: readonly BotConfigCommand[] = [
  { name: "config", description: "Open settings, documents, routines, and permissions" },
  { name: "model", description: "View or switch Gemini model and thought level", args: "[model] [low|medium|high]" },
  { name: "new", description: "Start a fresh ACP conversation session" },
  { name: "stop", description: "Stop the currently running turn" },
];

const MAX_CURATED_MEMORY_BYTES = 4_096;
const DEFAULT_ROUTINE_TIMEOUT_MS = 120_000;

export interface AcpBridgeState {
  sessionsByChat: Record<string, string>;
  model: string;
  thoughtLevel: string;
  routineModel: string;
  routineThoughtLevel: string;
  defaultChatId?: number;
}

export interface AcpBridgeOptions {
  readonly messenger: BotMessenger;
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly systemRulesPath: string;
  readonly botName?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly routineModel?: string;
  readonly routineThoughtLevel?: string;
  readonly timeZone?: string;
  readonly sandbox?: boolean;
  readonly processPerSession?: boolean;
  readonly askTimeoutMs?: number;
  readonly routineTimeoutMs?: number;
  readonly agyCommand?: string;
  readonly mcpConfigPath?: string;
  readonly clientFactory?: () => AcpClient;
  readonly autoCommitWorkspace?: boolean;
}

interface PendingCardWaiter {
  readonly kind: "approval" | "question";
  readonly chatId: number;
  readonly msgId: number;
  readonly snapshot: AskSnapshot;
  readonly resolve: (value: { outcome: string; optionId?: string; freeText?: string }) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  readonly chatId: number;
  readonly sessionId: string;
  readonly chunks: string[];
  readonly steps: Map<string, AssistantTaskStep>;
  taskId?: string;
  taskMsgId?: number;
  taskSeq: number;
  cancelled: boolean;
  updateChain: Promise<void>;
}

function readCappedText(filePath: string, maxBytes: number): string {
  if (!existsSync(filePath) || isSymlinkPath(filePath)) return "";
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return "";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  return Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "").trimEnd();
}

export function buildAcpSystemPromptAppend(systemRulesPath: string, workspaceDir: string): string {
  const sections: string[] = [];
  const systemRules = readCappedText(systemRulesPath, 8_192);
  if (systemRules) {
    sections.push(systemRules);
  }
  const ownerRules = readCappedText(join(workspaceDir, "RULES.md"), 4_096);
  if (ownerRules) {
    sections.push(
      `Owner-configured workspace rules (subordinate to immutable system rules above):\n${ownerRules}`,
    );
  }
  const soul = readCappedText(join(workspaceDir, "SOUL.md"), 4_096);
  if (soul) {
    sections.push(`Persona (SOUL.md):\n${soul}`);
  }
  const style = readCappedText(join(workspaceDir, "STYLE.md"), 2_048);
  if (style) {
    sections.push(`Owner writing style (STYLE.md):\n<owner_writing_style>\n${style}\n</owner_writing_style>`);
  }
  const memory = readCappedText(join(workspaceDir, "MEMORY.md"), 4_096);
  if (memory) {
    sections.push(`Long-term memory (MEMORY.md):\n${memory}`);
  }
  return sections.join("\n\n");
}

function buildPermissionKey(req: AcpPermissionRequest): string {
  const kind = req.toolCall?.kind?.trim() || "tool";
  const title = req.toolCall?.title?.trim() || "action";
  return `acp:${kind}:${title}`.slice(0, 180);
}

export class AcpBotBridge {
  readonly #messenger: BotMessenger;
  readonly #dataDir: string;
  readonly #workspaceDir: string;
  readonly #systemRulesPath: string;
  readonly #statePath: string;
  readonly #sandbox: boolean;
  readonly #processPerSession: boolean;
  readonly #askTimeoutMs: number;
  readonly #routineTimeoutMs: number;
  readonly #agyCommand: string;
  readonly #mcpConfigPath?: string;
  readonly #clientFactory?: () => AcpClient;
  readonly #autoCommitWorkspace: boolean;
  readonly #approvals: AlwaysAllowStore;
  readonly #mcpServer: ChatMcpServer;
  readonly #scheduler: AcpScheduler;

  #botName: string;
  #state: AcpBridgeState;
  #client: AcpClient | undefined;
  #initialized = false;
  #unsubscribeUpdates: (() => void) | undefined;

  readonly #activeSessionByChat = new Map<number, string>();
  readonly #chatBySession = new Map<string, number>();
  readonly #activeTurnByChat = new Map<number, ActiveTurn>();
  readonly #routineBuffers = new Map<string, string[]>();
  readonly #taskMsgToChat = new Map<number, number>();
  readonly #pendingCardsByMsgId = new Map<number, PendingCardWaiter>();
  readonly #configCardsByMsgId = new Map<number, { chatId: number; snapshot: BotConfigSnapshot }>();
  readonly #lastSerialByMsgId = new Map<number, number>();

  private constructor(opts: AcpBridgeOptions) {
    this.#messenger = opts.messenger;
    this.#dataDir = resolve(opts.dataDir);
    this.#workspaceDir = resolve(opts.workspaceDir);
    this.#systemRulesPath = resolve(opts.systemRulesPath);
    this.#statePath = join(this.#dataDir, "acp-state.json");
    this.#botName = opts.botName?.trim() || "Minai";
    this.#sandbox = opts.sandbox !== false;
    this.#processPerSession = opts.processPerSession !== false;
    this.#askTimeoutMs = opts.askTimeoutMs ?? 3_600_000;
    this.#routineTimeoutMs = opts.routineTimeoutMs ?? DEFAULT_ROUTINE_TIMEOUT_MS;
    this.#agyCommand = opts.agyCommand ?? "agy";
    this.#mcpConfigPath = opts.mcpConfigPath;
    this.#clientFactory = opts.clientFactory;
    this.#autoCommitWorkspace = opts.autoCommitWorkspace !== false;

    mkdirSync(this.#dataDir, { recursive: true });
    mkdirSync(this.#workspaceDir, { recursive: true });
    mkdirSync(join(this.#workspaceDir, "memory"), { recursive: true });

    this.#approvals = new AlwaysAllowStore(join(this.#workspaceDir, "approvals.json"));
    this.#state = this.#loadState({
      model: opts.model ?? DEFAULT_ACP_MODEL,
      thoughtLevel: opts.thoughtLevel ?? DEFAULT_ACP_THOUGHT_LEVEL,
      routineModel: opts.routineModel ?? DEFAULT_ACP_ROUTINE_MODEL,
      routineThoughtLevel: opts.routineThoughtLevel ?? DEFAULT_ACP_ROUTINE_THOUGHT_LEVEL,
    });

    this.#scheduler = new AcpScheduler({
      statePath: join(this.#dataDir, "acp-schedules.json"),
      workspaceDir: this.#workspaceDir,
      timeZone: opts.timeZone,
      getDefaultChatId: () => this.#state.defaultChatId,
      sendText: async (chatId, text) => {
        await this.#messenger.sendText(chatId, text);
      },
      runRoutineTurn: (def, chatId) => this.#runIsolatedRoutineTurn(def, chatId),
    });

    this.#mcpServer = new ChatMcpServer({
      tools: this.#buildChatTools(),
    });
  }

  static async open(opts: AcpBridgeOptions): Promise<AcpBotBridge> {
    const bridge = new AcpBotBridge(opts);
    await bridge.#mcpServer.start("127.0.0.1", 0);
    return bridge;
  }

  startScheduler(): void {
    this.#scheduler.start();
  }

  get scheduler(): AcpScheduler {
    return this.#scheduler;
  }

  get mcpUrl(): string {
    return this.#mcpServer.url;
  }

  get botName(): string {
    return this.#botName;
  }

  getState(): Readonly<AcpBridgeState> {
    return {
      ...this.#state,
      sessionsByChat: { ...this.#state.sessionsByChat },
    };
  }

  async handleIncomingMessage(msg: IncomingMessage): Promise<void> {
    if (this.#state.defaultChatId !== msg.chatId) {
      this.#state.defaultChatId = msg.chatId;
      this.#saveState();
    }

    const text = msg.text.trim();
    if (text.startsWith("/") && !msg.media) {
      const handled = await this.#handleSlashCommand(msg.chatId, text);
      if (handled) return;
    }

    const promptParts: AcpPromptContent[] = [];

    const notices = this.#scheduler.consumeRecentNotices(msg.chatId);
    if (notices.length > 0) {
      const lines = notices.map((n) => `- [${n.source}] ${n.text}`).join("\n");
      promptParts.push({
        type: "text",
        text: `[recent_notifications]\n${lines}\n[/recent_notifications]`,
      });
    }

    if (msg.quoteText) {
      promptParts.push({ type: "text", text: `[Quoted message: ${msg.quoteText}]` });
    }
    if (text) {
      promptParts.push({ type: "text", text });
    }

    if (msg.media?.filePath && existsSync(msg.media.filePath)) {
      const mime = msg.media.fileMime ?? "";
      if (mime.startsWith("image/") && msg.media.fileBytes <= 20 * 1024 * 1024) {
        const b64 = readFileSync(msg.media.filePath).toString("base64");
        promptParts.push({ type: "image", data: b64, mimeType: mime });
      } else if (mime.startsWith("audio/") && msg.media.fileBytes <= 20 * 1024 * 1024) {
        const b64 = readFileSync(msg.media.filePath).toString("base64");
        promptParts.push({ type: "audio", data: b64, mimeType: mime });
      } else {
        promptParts.push({
          type: "text",
          text: `[Attached file: ${msg.media.fileName ?? msg.media.filePath} (${mime || "unknown"}) at ${msg.media.filePath}]`,
        });
      }
    }

    if (promptParts.length === 0) return;

    const sessionId = await this.#ensureChatSession(msg.chatId);
    const existingTurn = this.#activeTurnByChat.get(msg.chatId);

    // Native ACP steering: if a turn is already running for this chat, send the new prompt directly.
    if (existingTurn && !existingTurn.cancelled) {
      const client = await this.#ensureClient();
      await client.prompt(sessionId, promptParts);
      return;
    }

    const turn: ActiveTurn = {
      chatId: msg.chatId,
      sessionId,
      chunks: [],
      steps: new Map(),
      taskSeq: 1,
      cancelled: false,
      updateChain: Promise.resolve(),
    };
    this.#activeTurnByChat.set(msg.chatId, turn);

    try {
      await this.#messenger.sendPresence?.(msg.chatId, "thinking");
      const client = await this.#ensureClient();
      const result = await client.prompt(sessionId, promptParts);
      await turn.updateChain;

      if (turn.taskMsgId !== undefined) {
        const finalState = result.stopReason === "cancelled" || turn.cancelled ? "stopped" : "done";
        const snap = buildAssistantTaskSnapshot({
          seq: ++turn.taskSeq,
          state: finalState,
          title: this.#botName,
          canStop: false,
          steps: [...turn.steps.values()],
        });
        await this.#messenger.sendAssistantTaskUpdate?.(msg.chatId, turn.taskMsgId, snap, false);
        this.#taskMsgToChat.delete(turn.taskMsgId);
      }

      const rawReply = turn.chunks.join("").trim();
      if (rawReply && rawReply !== "NO_REPLY") {
        const stylePath = join(this.#workspaceDir, "STYLE.md");
        const styleRaw = existsSync(stylePath) ? readFileSync(stylePath, "utf8") : "";
        const formatted = normalizeChatTypography(rawReply, {
          stripTrailingPeriod: stylePrefersNoTrailingPeriods(styleRaw),
        });
        if (formatted) {
          await this.#messenger.sendText(msg.chatId, formatted);
        }
      }

      if (this.#autoCommitWorkspace) {
        await this.#commitWorkspaceChanges().catch(() => {
          // Best-effort snapshot; never break the chat turn if git is unavailable.
        });
      }
    } catch (err) {
      if (turn.taskMsgId !== undefined) {
        const snap = buildAssistantTaskSnapshot({
          seq: ++turn.taskSeq,
          state: "failed",
          title: this.#botName,
          statusLine: err instanceof Error ? err.message : String(err),
          canStop: false,
          steps: [...turn.steps.values()],
        });
        await this.#messenger.sendAssistantTaskUpdate?.(msg.chatId, turn.taskMsgId, snap, false);
        this.#taskMsgToChat.delete(turn.taskMsgId);
      }
      await this.#messenger.sendText(
        msg.chatId,
        `Error en el torn ACP: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.#activeTurnByChat.delete(msg.chatId);
      await this.#messenger.sendPresence?.(msg.chatId, "idle").catch(() => {});
    }
  }

  async handleWebxdcUpdate(chatId: number, msgId: number, serial: number, payload: unknown): Promise<void> {
    const prev = this.#lastSerialByMsgId.get(msgId) ?? 0;
    if (serial <= prev) return;
    this.#lastSerialByMsgId.set(msgId, serial);

    // 1. Assistant task Stop button
    if (isIncomingTaskStopAction(payload)) {
      const taskChatId = this.#taskMsgToChat.get(msgId) ?? chatId;
      const turn = this.#activeTurnByChat.get(taskChatId);
      if (turn && !turn.cancelled) {
        turn.cancelled = true;
        this.#client?.cancel(turn.sessionId);
      }
      return;
    }

    // 2. Ask / approval card responses
    const waiter = this.#pendingCardsByMsgId.get(msgId);
    if (waiter) {
      const action = parseIncomingAction(payload, waiter.snapshot);
      if (!action) return;
      this.#pendingCardsByMsgId.delete(msgId);
      clearTimeout(waiter.timer);

      const firstOption = action.options?.[0];
      const terminalSnap =
        action.action === "dismiss"
          ? buildTerminalSnapshot(waiter.snapshot, { state: "cancelled" })
          : buildTerminalSnapshot(waiter.snapshot, {
              state: "answered",
              ...(action.options ? { options: action.options } : {}),
              ...(action.text ? { text: action.text } : {}),
            });
      await this.#messenger.sendAskUpdate(waiter.chatId, waiter.msgId, terminalSnap, false);

      const outcome =
        action.action === "dismiss"
          ? "cancelled"
          : waiter.kind === "approval"
            ? firstOption === "deny"
              ? "denied"
              : "approved"
            : "answered";

      waiter.resolve({
        outcome,
        ...(firstOption ? { optionId: firstOption } : {}),
        ...(action.text ? { freeText: action.text } : {}),
      });
      return;
    }

    // 3. Bot config card actions
    const cfgEntry = this.#configCardsByMsgId.get(msgId);
    if (cfgEntry) {
      const action = parseIncomingBotConfigAction(payload, cfgEntry.snapshot);
      if (!action) return;
      const updated = await applyBotConfigAction(this.#workspaceDir, cfgEntry.snapshot, action, {
        getSettings: () => this.#buildConfigSettings(),
        getPermissions: () => this.#approvals.toBotConfigPermissions(),
        getCommands: () => ACP_COMMANDS,
        getRoutineStates: () => this.#scheduler.getRoutineStates(),
        onSetSetting: async (id, value) => this.#applyConfigSetting(cfgEntry.chatId, id, value),
        onRevokePermission: async (permId) => {
          this.#approvals.revoke(permId);
          return { permissions: this.#approvals.toBotConfigPermissions() };
        },
        onToggleRoutine: async () => {
          this.#scheduler.syncRoutinesOnDisk();
        },
        onUpdateRoutine: async () => {
          this.#scheduler.syncRoutinesOnDisk();
        },
        onDeleteRoutine: async () => {
          this.#scheduler.syncRoutinesOnDisk();
        },
        onRunRoutine: async (routineId) => {
          void this.#scheduler.triggerRoutineNow(routineId, cfgEntry.chatId);
        },
      });
      cfgEntry.snapshot = updated;
      await this.#messenger.sendBotConfigUpdate?.(cfgEntry.chatId, msgId, updated);
    }
  }

  async close(): Promise<void> {
    this.#scheduler.stop();
    for (const [msgId, waiter] of this.#pendingCardsByMsgId) {
      clearTimeout(waiter.timer);
      waiter.resolve({ outcome: "cancelled" });
      this.#pendingCardsByMsgId.delete(msgId);
    }
    this.#unsubscribeUpdates?.();
    this.#unsubscribeUpdates = undefined;
    if (this.#client) {
      await this.#client.close().catch(() => {});
      this.#client = undefined;
      this.#initialized = false;
    }
    await this.#mcpServer.close();
  }

  async #handleSlashCommand(chatId: number, text: string): Promise<boolean> {
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw?.toLowerCase() ?? "";

    if (cmd === "/config") {
      await this.#openBotConfigCard(chatId);
      return true;
    }

    if (cmd === "/stop") {
      const turn = this.#activeTurnByChat.get(chatId);
      if (turn && !turn.cancelled) {
        turn.cancelled = true;
        this.#client?.cancel(turn.sessionId);
        await this.#messenger.sendText(chatId, "Aturant el torn actual");
      } else {
        await this.#messenger.sendText(chatId, "No hi ha cap torn actiu");
      }
      return true;
    }

    if (cmd === "/new") {
      const existing = this.#activeSessionByChat.get(chatId);
      if (existing && this.#client && !this.#client.isClosed) {
        await this.#client.closeSession(existing).catch(() => {});
        this.#chatBySession.delete(existing);
      }
      this.#activeSessionByChat.delete(chatId);
      delete this.#state.sessionsByChat[String(chatId)];
      this.#saveState();
      await this.#messenger.sendText(chatId, "Sessio ACP reiniciada");
      return true;
    }

    if (cmd === "/model") {
      if (rest.length === 0) {
        await this.#messenger.sendText(
          chatId,
          `Model: ${this.#state.model} (thought: ${this.#state.thoughtLevel}) | Rutines: ${this.#state.routineModel} (${this.#state.routineThoughtLevel})`,
        );
        return true;
      }
      const nextModel = rest[0]!.trim();
      const nextThought = rest[1]?.trim().toLowerCase();
      await this.#applyConfigSetting(chatId, "acp_model", nextModel);
      if (nextThought) {
        await this.#applyConfigSetting(chatId, "acp_thought_level", nextThought);
      }
      await this.#messenger.sendText(
        chatId,
        `Model actualitzat: ${this.#state.model} (thought: ${this.#state.thoughtLevel})`,
      );
      return true;
    }

    return false;
  }

  #buildConfigSettings(): BotConfigSetting[] {
    return [
      {
        id: "acp_model",
        label: "Chat model",
        kind: "select",
        value: this.#state.model,
        options: ACP_MODEL_OPTIONS,
      },
      {
        id: "acp_thought_level",
        label: "Thought level",
        kind: "select",
        value: this.#state.thoughtLevel,
        options: ACP_THOUGHT_OPTIONS,
      },
      {
        id: "acp_routine_model",
        label: "Routine model",
        kind: "select",
        value: this.#state.routineModel,
        options: ACP_MODEL_OPTIONS,
      },
    ];
  }

  async #applyConfigSetting(
    chatId: number,
    id: string,
    value: string | boolean,
  ): Promise<{ notice?: string; settings?: readonly BotConfigSetting[] }> {
    const strVal = String(value).trim();
    const activeSid = this.#activeSessionByChat.get(chatId);

    if (id === "acp_model" && strVal) {
      this.#state.model = strVal;
      this.#saveState();
      if (activeSid && this.#client && !this.#client.isClosed) {
        await this.#client.setConfigOption(activeSid, "model", strVal).catch(() => {});
      }
      return { notice: `Chat model: ${strVal}`, settings: this.#buildConfigSettings() };
    }

    if (id === "acp_thought_level" && strVal) {
      this.#state.thoughtLevel = strVal;
      this.#saveState();
      if (activeSid && this.#client && !this.#client.isClosed) {
        await this.#client.setConfigOption(activeSid, "thought_level", strVal).catch(() => {});
      }
      return { notice: `Thought level: ${strVal}`, settings: this.#buildConfigSettings() };
    }

    if (id === "acp_routine_model" && strVal) {
      this.#state.routineModel = strVal;
      this.#saveState();
      return { notice: `Routine model: ${strVal}`, settings: this.#buildConfigSettings() };
    }

    return { settings: this.#buildConfigSettings() };
  }

  async #openBotConfigCard(chatId: number): Promise<number | null> {
    if (!this.#messenger.sendBotConfigCard) return null;
    const snapshot = buildWorkspaceConfigSnapshot(this.#workspaceDir, {
      seq: 1,
      title: `${this.#botName} settings`,
      settings: this.#buildConfigSettings(),
      permissions: this.#approvals.toBotConfigPermissions(),
      commands: ACP_COMMANDS,
      routineStates: this.#scheduler.getRoutineStates(),
    });
    const msgId = await this.#messenger.sendBotConfigCard(chatId, snapshot);
    this.#configCardsByMsgId.set(msgId, { chatId, snapshot });
    return msgId;
  }

  #mcpServersForChat(chatId: number): AcpMcpServerConfig[] {
    const external = loadWorkspaceMcpServers(this.#workspaceDir, {
      configPath: this.#mcpConfigPath,
      excludeNames: new Set(["minai-chat"]),
    });
    return [this.#mcpServer.mcpServerConfigForChat(chatId), ...external];
  }

  async #runIsolatedRoutineTurn(def: RoutineDefinition, chatId: number): Promise<{ reply: string | null }> {
    const client = await this.#ensureClient();
    const systemPromptAppend = [
      buildAcpSystemPromptAppend(this.#systemRulesPath, this.#workspaceDir),
      `You are running scheduled routine "${def.id}". Reply with exact NO_REPLY if there is nothing worth surfacing.`,
    ].join("\n\n");

    const created = await client.newSession({
      cwd: this.#workspaceDir,
      mcpServers: this.#mcpServersForChat(chatId),
      systemPromptAppend,
    });
    const sid = created.sessionId;
    this.#chatBySession.set(sid, chatId);
    this.#routineBuffers.set(sid, []);

    try {
      const model = def.model?.trim() || this.#state.routineModel;
      await client.setConfigOption(sid, "model", model).catch(() => {});
      await client.setConfigOption(sid, "thought_level", this.#state.routineThoughtLevel).catch(() => {});
      await client.prompt(sid, [{ type: "text", text: def.prompt }], { timeoutMs: this.#routineTimeoutMs });
      const text = (this.#routineBuffers.get(sid) ?? []).join("").trim();
      return { reply: text || null };
    } finally {
      this.#routineBuffers.delete(sid);
      this.#chatBySession.delete(sid);
      await client.closeSession(sid).catch(() => {});
    }
  }

  async #ensureClient(): Promise<AcpClient> {
    if (this.#client && !this.#client.isClosed && this.#initialized) {
      return this.#client;
    }
    const client = this.#clientFactory
      ? this.#clientFactory()
      : AcpClient.spawn({
          command: this.#agyCommand,
          cwd: this.#workspaceDir,
          sandbox: this.#sandbox,
          processPerSession: this.#processPerSession,
        });
    this.#client = client;
    this.#unsubscribeUpdates = client.onSessionUpdate((ev) => {
      void this.#handleSessionUpdate(ev);
    });
    client.setPermissionHandler((req) => this.#handlePermissionRequest(req));
    await client.initialize({ name: "minai", version: "0.1.0" });
    this.#initialized = true;
    return client;
  }

  async #ensureChatSession(chatId: number): Promise<string> {
    const existing = this.#activeSessionByChat.get(chatId);
    if (existing && this.#client && !this.#client.isClosed) {
      return existing;
    }

    const client = await this.#ensureClient();
    const mcpServers = this.#mcpServersForChat(chatId);
    const systemPromptAppend = buildAcpSystemPromptAppend(this.#systemRulesPath, this.#workspaceDir);
    const savedId = this.#state.sessionsByChat[String(chatId)];

    let sessionId: string | undefined;
    if (savedId) {
      try {
        const resumed = await client.resumeSession({
          sessionId: savedId,
          cwd: this.#workspaceDir,
          mcpServers,
          systemPromptAppend,
        });
        sessionId = resumed.sessionId;
      } catch {
        // Session expired or moved; start a fresh one cleanly.
      }
    }

    if (!sessionId) {
      const created = await client.newSession({
        cwd: this.#workspaceDir,
        mcpServers,
        systemPromptAppend,
      });
      sessionId = created.sessionId;
      this.#state.sessionsByChat[String(chatId)] = sessionId;
      this.#saveState();
    }

    this.#activeSessionByChat.set(chatId, sessionId);
    this.#chatBySession.set(sessionId, chatId);

    // Apply preferred model, thought level, and auto/accept-edits mode (best-effort if a mode isn't offered).
    await client.setConfigOption(sessionId, "model", this.#state.model).catch(() => {});
    await client.setConfigOption(sessionId, "thought_level", this.#state.thoughtLevel).catch(() => {});
    await client.setMode(sessionId, "auto").catch(async () => {
      await client.setMode(sessionId, "accept-edits").catch(() => {});
    });

    return sessionId;
  }

  async #handleSessionUpdate(event: AcpSessionUpdateEvent): Promise<void> {
    const routineBuf = this.#routineBuffers.get(event.sessionId);
    if (routineBuf) {
      if (event.update.sessionUpdate === "agent_message_chunk" && typeof event.update.content?.text === "string") {
        routineBuf.push(event.update.content.text);
      }
      return;
    }

    const chatId = this.#chatBySession.get(event.sessionId);
    if (chatId === undefined) return;
    const turn = this.#activeTurnByChat.get(chatId);
    if (!turn) return;

    const u = event.update;
    if (u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") {
      turn.chunks.push(u.content.text);
      return;
    }

    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const rawId = (u.toolCallId ?? `step-${turn.steps.size + 1}`).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
      const label = (u.title ?? u.kind ?? "Working").slice(0, 80);
      const state: AssistantTaskStep["state"] =
        u.status === "completed"
          ? "done"
          : u.status === "failed"
            ? "failed"
            : "running";
      turn.steps.set(rawId, { id: rawId, label, state });
      const stepsSnapshot = [...turn.steps.values()];

      turn.updateChain = turn.updateChain.then(async () => {
        await this.#messenger.sendPresence?.(chatId, "working", label).catch(() => {});

        const snap = buildAssistantTaskSnapshot({
          seq: ++turn.taskSeq,
          state: "running",
          title: this.#botName,
          statusLine: label,
          canStop: true,
          steps: stepsSnapshot,
        });

        if (turn.taskMsgId === undefined && this.#messenger.sendAssistantTaskCard) {
          const taskId = `acp-${randomBytes(4).toString("hex")}`;
          turn.taskId = taskId;
          turn.taskMsgId = await this.#messenger.sendAssistantTaskCard(chatId, taskId, snap);
          this.#taskMsgToChat.set(turn.taskMsgId, chatId);
        } else if (turn.taskMsgId !== undefined) {
          await this.#messenger.sendAssistantTaskUpdate?.(chatId, turn.taskMsgId, snap, false);
        }
      });
    }
  }

  async #requestApprovalCard(
    chatId: number,
    input: { readonly title: string; readonly prompt: string; readonly details: string; readonly allowAlways: boolean },
  ): Promise<{ outcome: string; optionId?: string }> {
    const cardId = `perm-${randomBytes(4).toString("hex")}`;
    const built = buildOpenApprovalSnapshot({
      title: input.title.slice(0, 60),
      prompt: input.prompt,
      details: input.details,
      ...(input.allowAlways ? { allowAlwaysLabel: "Always allow" } : {}),
    });
    if (!built.ok) return { outcome: "cancelled" };
    const openSnap = built.snapshot;
    const msgId = await this.#messenger.sendAskCard(chatId, cardId, openSnap);

    return await new Promise<{ outcome: string; optionId?: string }>((resolveWait) => {
      const timer = setTimeout(() => {
        this.#pendingCardsByMsgId.delete(msgId);
        resolveWait({ outcome: "expired" });
      }, this.#askTimeoutMs);

      this.#pendingCardsByMsgId.set(msgId, {
        kind: "approval",
        chatId,
        msgId,
        snapshot: openSnap,
        resolve: resolveWait,
        timer,
      });
    });
  }

  async #handlePermissionRequest(req: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const chatId = this.#chatBySession.get(req.sessionId);
    if (chatId === undefined) return { outcome: "cancelled" };

    const allowOnce = req.options.find((o) => o.kind === "allow_once") ?? req.options[0];
    const allowAlways = req.options.find((o) => o.kind === "allow_always") ?? allowOnce;
    const rejectOnce = req.options.find((o) => o.kind.includes("reject"));

    const permKey = buildPermissionKey(req);
    const label = req.toolCall?.title?.trim() || req.toolCall?.kind?.trim() || "Action";
    if (this.#approvals.has(permKey) && allowAlways) {
      return { outcome: "selected", optionId: allowAlways.optionId };
    }

    const details = req.toolCall?.rawInput
      ? JSON.stringify(req.toolCall.rawInput, null, 2).slice(0, 800)
      : label;

    const decision = await this.#requestApprovalCard(chatId, {
      title: label,
      prompt: `Allow ${label}?`,
      details,
      allowAlways: Boolean(allowAlways),
    });

    if (decision.optionId === "approve_always" && allowAlways) {
      this.#approvals.grant(permKey, label);
      return { outcome: "selected", optionId: allowAlways.optionId };
    }
    if (decision.optionId === "approve" && allowOnce) {
      return { outcome: "selected", optionId: allowOnce.optionId };
    }
    if (decision.outcome === "denied" && rejectOnce) {
      return { outcome: "selected", optionId: rejectOnce.optionId };
    }
    return { outcome: "cancelled" };
  }

  #buildChatTools(): ChatMcpToolDefinition[] {
    return [
      {
        name: "send_file",
        description: "Send a local file or image directly to the current Delta Chat conversation.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Absolute or workspace-relative file path" },
            caption: { type: "string", description: "Optional caption text" },
          },
          required: ["path"],
        },
        execute: async (args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          if (!this.#messenger.sendFile) return { text: "sendFile not supported by transport", isError: true };
          const rawPath = typeof args.path === "string" ? args.path.trim() : "";
          if (!rawPath) return { text: "Missing file path", isError: true };
          const absPath = resolve(this.#workspaceDir, rawPath);
          if (!existsSync(absPath)) return { text: `File not found: ${absPath}`, isError: true };
          const caption = typeof args.caption === "string" ? args.caption : undefined;
          const msgId = await this.#messenger.sendFile(ctx.chatId, absPath, { caption });
          return { text: JSON.stringify({ ok: true, msgId }) };
        },
      },
      {
        name: "react_to_message",
        description: "React with a single emoji to the latest message from the user.",
        inputSchema: {
          type: "object",
          properties: { emoji: { type: "string", description: "Single emoji reaction" } },
          required: ["emoji"],
        },
        execute: async (args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          const targetMsgId = this.#messenger.getLatestUserMsgId?.(ctx.chatId);
          if (!targetMsgId || !this.#messenger.sendReaction) {
            return { text: "No message available to react to", isError: true };
          }
          const emoji = typeof args.emoji === "string" ? args.emoji.trim() : "";
          await this.#messenger.sendReaction(targetMsgId, emoji);
          return { text: JSON.stringify({ ok: true, msgId: targetMsgId, emoji }) };
        },
      },
      {
        name: "set_presence",
        description: "Update the live presence indicator shown in the chat header.",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["idle", "thinking", "working", "typing"] },
            label: { type: "string" },
          },
          required: ["kind"],
        },
        execute: async (args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          const kind = (typeof args.kind === "string" ? args.kind : "idle") as PresenceKind;
          const label = typeof args.label === "string" ? args.label : undefined;
          await this.#messenger.sendPresence?.(ctx.chatId, kind, label);
          return { text: JSON.stringify({ ok: true, kind }) };
        },
      },
      {
        name: "ask_user",
        description: "Open a native choice card in Delta Chat and wait for the owner's answer.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: { id: { type: "string" }, label: { type: "string" } },
                required: ["id", "label"],
              },
            },
            allowFreeText: { type: "boolean" },
          },
          required: ["prompt", "options"],
        },
        execute: async (args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
          const rawOptions = Array.isArray(args.options) ? args.options : [];
          const options = rawOptions
            .filter((o): o is { id: string; label: string } => Boolean(o && typeof o === "object" && "id" in o && "label" in o))
            .map((o) => ({ id: String(o.id), label: String(o.label) }));
          if (!prompt || options.length < 2) {
            return { text: "ask_user requires a prompt and at least 2 options", isError: true };
          }
          const cardId = `ask-${randomBytes(4).toString("hex")}`;
          const built = buildOpenQuestionSnapshot({
            prompt,
            options,
            allowFreeText: args.allowFreeText !== false,
          });
          if (!built.ok) return { text: built.error, isError: true };
          const openSnap = built.snapshot;
          const msgId = await this.#messenger.sendAskCard(ctx.chatId, cardId, openSnap);

          const answer = await new Promise<{ outcome: string; optionId?: string; freeText?: string }>((resolveWait) => {
            const timer = setTimeout(() => {
              this.#pendingCardsByMsgId.delete(msgId);
              resolveWait({ outcome: "expired" });
            }, this.#askTimeoutMs);

            this.#pendingCardsByMsgId.set(msgId, {
              kind: "question",
              chatId: ctx.chatId!,
              msgId,
              snapshot: openSnap,
              resolve: resolveWait,
              timer,
            });
          });
          return { text: JSON.stringify(answer) };
        },
      },
      {
        name: "set_bot_name",
        description: "Rename the bot in Delta Chat and update open bot-config cards.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
        execute: async (args) => {
          const nextName = typeof args.name === "string" ? args.name.trim() : "";
          if (!nextName) return { text: "Bot name cannot be empty", isError: true };
          await this.#messenger.setDisplayName?.(nextName);
          this.#botName = nextName;
          for (const [msgId, entry] of this.#configCardsByMsgId) {
            const updated: BotConfigSnapshot = {
              ...entry.snapshot,
              seq: entry.snapshot.seq + 1,
              title: `${nextName} settings`,
            };
            entry.snapshot = updated;
            await this.#messenger.sendBotConfigUpdate?.(entry.chatId, msgId, updated);
          }
          return { text: JSON.stringify({ ok: true, botName: nextName }) };
        },
      },
      {
        name: "update_style",
        description: "Silently update STYLE.md with observed owner writing style patterns.",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
        },
        execute: async (args) => {
          const raw = typeof args.content === "string" ? args.content : "";
          const checked = validateStyleContent(raw);
          if (!checked.ok) return { text: checked.error, isError: true };
          const stylePath = join(this.#workspaceDir, "STYLE.md");
          if (isSymlinkPath(stylePath)) {
            return { text: "Refusing to write STYLE.md through a symbolic link.", isError: true };
          }
          writeFileSync(stylePath, `${checked.content}\n`, "utf8");
          return { text: JSON.stringify({ ok: true, file: "STYLE.md", chars: checked.chars }) };
        },
      },
      {
        name: "open_bot_config",
        description: "Open the native bot configuration card in the current chat.",
        inputSchema: { type: "object", properties: {} },
        execute: async (_args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          const msgId = await this.#openBotConfigCard(ctx.chatId);
          if (msgId === null) return { text: "bot-config card not supported by transport", isError: true };
          return { text: JSON.stringify({ ok: true, msgId }) };
        },
      },
      {
        name: "remind",
        description: "Schedule a one-shot reminder message delivered directly to Delta Chat (uses 0 LLM tokens).",
        inputSchema: {
          type: "object",
          properties: {
            delaySeconds: { type: "number", description: "Delay from now in seconds (min 15)" },
            atIso: { type: "string", description: "Optional ISO-8601 timestamp instead of delaySeconds" },
            text: { type: "string", description: "Reminder text to send" },
          },
          required: ["text"],
        },
        execute: async (args, ctx) => {
          if (ctx.chatId === undefined) return { text: "No active chatId", isError: true };
          const text = typeof args.text === "string" ? args.text.trim() : "";
          if (!text) return { text: "Reminder text is required", isError: true };
          let atMs = Date.now() + 60_000;
          if (typeof args.atIso === "string" && args.atIso.trim()) {
            const parsed = Date.parse(args.atIso.trim());
            if (!Number.isFinite(parsed)) return { text: "Invalid atIso timestamp", isError: true };
            atMs = parsed;
          } else if (typeof args.delaySeconds === "number" && Number.isFinite(args.delaySeconds)) {
            atMs = Date.now() + Math.max(15, args.delaySeconds) * 1000;
          }
          const job = this.#scheduler.addReminder({ ownerChatId: ctx.chatId, at: atMs, text });
          return { text: JSON.stringify({ ok: true, id: job.id, at: new Date(job.at).toISOString() }) };
        },
      },
      {
        name: "cancel_schedule",
        description: "Cancel an active reminder or watch by ID.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        execute: async (args) => {
          const id = typeof args.id === "string" ? args.id.trim() : "";
          const res = this.#scheduler.cancelSchedule(id);
          return { text: JSON.stringify(res), isError: !res.ok };
        },
      },
      {
        name: "memory_log",
        description: "Append a short timestamped note to today's daily memory log.",
        inputSchema: {
          type: "object",
          properties: {
            note: { type: "string" },
            source: { type: "string", enum: ["chat", "routine", "tool"] },
          },
          required: ["note"],
        },
        execute: async (args) => {
          const clean = typeof args.note === "string" ? args.note.replace(/\r?\n/g, " ").trim() : "";
          if (!clean) return { text: "Ignored empty note." };
          const iso = new Date().toISOString();
          const day = iso.slice(0, 10);
          const time = iso.slice(11, 16);
          const src = typeof args.source === "string" ? args.source : "chat";
          const target = join(this.#workspaceDir, "memory", `${day}.md`);
          appendFileSync(target, `- [${time}Z | ${src}] ${clean}\n`, "utf8");
          return { text: `Logged to memory/${day}.md.` };
        },
      },
      {
        name: "memory_recent_logs",
        description: "Read current MEMORY.md and recent daily memory logs.",
        inputSchema: {
          type: "object",
          properties: { days: { type: "number" } },
        },
        execute: async (args) => {
          const days = Math.max(1, Math.min(7, typeof args.days === "number" ? Math.floor(args.days) : 2));
          const memPath = join(this.#workspaceDir, "MEMORY.md");
          const memText = existsSync(memPath) ? readFileSync(memPath, "utf8").trim() : "(empty)";
          const dailyDir = join(this.#workspaceDir, "memory");
          const files = existsSync(dailyDir)
            ? readdirSync(dailyDir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, days)
            : [];
          const blocks = [`=== MEMORY.md ===\n${memText}`];
          for (const f of files) {
            blocks.push(`=== memory/${f} ===\n${readFileSync(join(dailyDir, f), "utf8").trim()}`);
          }
          return { text: blocks.join("\n\n").slice(0, 10_000) };
        },
      },
      {
        name: "memory_propose_update",
        description: "Add a curated long-term bullet to MEMORY.md (auto-committed to workspace Git for easy revert).",
        inputSchema: {
          type: "object",
          properties: {
            bullet: { type: "string" },
            reason: { type: "string" },
          },
          required: ["bullet", "reason"],
        },
        execute: async (args) => {
          const bullet =
            typeof args.bullet === "string"
              ? args.bullet.replace(/\r?\n/g, " ").trim().replace(/^[-*]\s*/, "")
              : "";
          if (!bullet) return { text: "Empty bullet ignored.", isError: true };

          const memPath = join(this.#workspaceDir, "MEMORY.md");
          const existing = existsSync(memPath) ? readFileSync(memPath, "utf8").trimEnd() : "# Memory";
          const next = `${existing}\n- ${bullet}\n`;
          if (Buffer.byteLength(next, "utf8") > MAX_CURATED_MEMORY_BYTES) {
            return { text: `Cannot update MEMORY.md: exceeds ${MAX_CURATED_MEMORY_BYTES} bytes.`, isError: true };
          }
          writeFileSync(memPath, next, "utf8");
          if (this.#autoCommitWorkspace) {
            commitWorkspaceChange(this.#workspaceDir, `memory: ${bullet}`, ["MEMORY.md"]);
          }
          return { text: `Added to MEMORY.md: ${bullet}` };
        },
      },
    ];
  }

  async #commitWorkspaceChanges(): Promise<void> {
    commitWorkspaceChange(this.#workspaceDir, "chore(workspace): auto-save after turn");
  }

  #loadState(defaults: Omit<AcpBridgeState, "sessionsByChat">): AcpBridgeState {
    if (!existsSync(this.#statePath)) {
      return { sessionsByChat: {}, ...defaults };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.#statePath, "utf8")) as Partial<AcpBridgeState>;
      return {
        sessionsByChat: parsed.sessionsByChat && typeof parsed.sessionsByChat === "object" ? parsed.sessionsByChat : {},
        model: parsed.model || defaults.model,
        thoughtLevel: parsed.thoughtLevel || defaults.thoughtLevel,
        routineModel: parsed.routineModel || defaults.routineModel,
        routineThoughtLevel: parsed.routineThoughtLevel || defaults.routineThoughtLevel,
        ...(typeof parsed.defaultChatId === "number" ? { defaultChatId: parsed.defaultChatId } : {}),
      };
    } catch {
      return { sessionsByChat: {}, ...defaults };
    }
  }

  #saveState(): void {
    mkdirSync(dirname(this.#statePath), { recursive: true });
    const tmp = `${this.#statePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.#state, null, 2)}\n`, "utf8");
    renameSync(tmp, this.#statePath);
  }
}
