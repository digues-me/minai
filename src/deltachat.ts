import { C, type T } from "@deltachat/jsonrpc-client";
import { startDeltaChat, type DeltaChatOverJsonRpcServer } from "@deltachat/stdio-rpc-server";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import {
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type AskSnapshot,
} from "./ask.ts";
import {
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  getPresenceXdcBuffer,
  validateBotAvatarXdcFile,
  type PresenceKind,
} from "./presence.ts";

export interface IncomingTextMessage {
  readonly accountId: number;
  readonly chatId: number;
  readonly msgId: number;
  readonly senderAddr: string;
  readonly text: string;
}

export interface IncomingWebxdcUpdate {
  readonly accountId: number;
  readonly chatId: number;
  readonly msgId: number;
  readonly serial: number;
  readonly payload: unknown;
}

export interface BotMessenger {
  readonly accountId: number;
  sendText(chatId: number, text: string): Promise<number>;
  getLatestUserMsgId?(chatId: number): number | undefined;
  sendReaction?(msgId: number, emoji: string): Promise<number>;
  sendGif?(chatId: number, filePath: string, caption?: string): Promise<number>;
  sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number>;
  sendAskUpdate(chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void>;
  fetchWebxdcUpdates(msgId: number, lastKnownSerial: number): Promise<Array<{ serial: number; payload: unknown }>>;
  sendPresence?(chatId: number, kind: PresenceKind, label?: string, ttlMs?: number): Promise<void>;
  sendBotAvatarPack?(chatId: number, filePath: string): Promise<number | null>;
  sendBotConfigCard?(chatId: number, snapshot: BotConfigSnapshot): Promise<number>;
  sendBotConfigUpdate?(chatId: number, msgId: number, snapshot: BotConfigSnapshot): Promise<void>;
  republishAnchors?(chatId: number): Promise<{ presenceMsgId: number; avatarMsgId: number | null }>;
  setStatus?(status: string): Promise<void>;
}

export interface DeltaChatConfig {
  readonly accountsDir: string;
  readonly tempDir: string;
  readonly accountUri?: string;
  readonly botName: string;
  readonly avatarPath?: string;
  readonly avatarPackPath?: string;
  readonly allowedContacts: ReadonlySet<string>;
}

export interface DeltaChatHandlers {
  onTextMessage(msg: IncomingTextMessage): Promise<void>;
  onWebxdcUpdate(update: IncomingWebxdcUpdate): Promise<void>;
}

export class DeltaChatTransport implements BotMessenger {
  readonly #dc: DeltaChatOverJsonRpcServer;
  readonly #config: DeltaChatConfig;
  readonly #xdcDir: string;
  readonly #selfUpdatePayloads = new Map<string, number>();
  readonly #latestUserMsgIdByChat = new Map<number, number>();
  readonly #realtimeSid = randomBytes(16).toString("hex");
  readonly #realtimeAnchorByChat = new Map<number, number>();
  readonly #anchorPromises = new Map<number, Promise<number>>();
  #realtimeSeq = 0;
  readonly #advertisedMsgIds = new Set<number>();
  readonly #lastPresenceByChat = new Map<number, number>();
  readonly #lastPresenceKeyByChat = new Map<number, string>();
  readonly #presenceGenByChat = new Map<number, number>();
  readonly #webxdcQueueByMsg = new Map<number, Promise<void>>();
  readonly #activePresenceByChat = new Map<
    number,
    {
      readonly gen: number;
      readonly frame: Uint8Array;
      readonly event: { readonly v: 1; readonly t: "presence"; readonly kind: PresenceKind; readonly label?: string; readonly ttlMs: number };
    }
  >();
  readonly #refreshTimers = new Map<number, NodeJS.Timeout>();
  readonly #burstTimers = new Map<number, NodeJS.Timeout[]>();
  readonly #avatarSentChats = new Set<number>();
  readonly #anchorStatePath: string;
  readonly #cachedAvatarPackPath: string;
  #accountId = 0;
  #started = false;

  constructor(dc: DeltaChatOverJsonRpcServer, config: DeltaChatConfig) {
    this.#dc = dc;
    this.#config = config;
    this.#xdcDir = join(config.tempDir, "xdc");
    const dataRoot = dirname(config.tempDir);
    this.#anchorStatePath = join(dataRoot, "presence-anchors.json");
    this.#cachedAvatarPackPath = join(dataRoot, "bot-avatar.avatar.xdc");
    mkdirSync(this.#xdcDir, { recursive: true });
  }

  #loadPersistedAnchors(): void {
    this.#realtimeAnchorByChat.clear();
    this.#avatarSentChats.clear();
    if (!existsSync(this.#anchorStatePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.#anchorStatePath, "utf8")) as {
        accountId?: number;
        anchors?: Record<string, number>;
        avatarSentChats?: number[];
      };
      if (raw.accountId !== undefined && raw.accountId !== this.#accountId) {
        return;
      }
      if (raw.anchors && typeof raw.anchors === "object") {
        for (const [k, v] of Object.entries(raw.anchors)) {
          const chatId = Number(k);
          if (Number.isInteger(chatId) && Number.isInteger(v) && v > 0) {
            this.#realtimeAnchorByChat.set(chatId, v);
          }
        }
      }
      if (Array.isArray(raw.avatarSentChats)) {
        for (const id of raw.avatarSentChats) {
          if (Number.isInteger(id)) this.#avatarSentChats.add(id);
        }
      }
    } catch {
      // Ignore corrupt anchor cache; a fresh channel will be created if needed.
    }
  }

  #persistAnchors(): void {
    try {
      const anchors: Record<string, number> = {};
      for (const [chatId, msgId] of this.#realtimeAnchorByChat) {
        anchors[String(chatId)] = msgId;
      }
      const tmp = `${this.#anchorStatePath}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify(
          { accountId: this.#accountId, anchors, avatarSentChats: Array.from(this.#avatarSentChats) },
          null,
          2,
        ),
      );
      renameSync(tmp, this.#anchorStatePath);
    } catch {
      // Best-effort persistence.
    }
  }

  static async create(config: DeltaChatConfig): Promise<DeltaChatTransport> {
    mkdirSync(config.accountsDir, { recursive: true });
    mkdirSync(config.tempDir, { recursive: true });
    const dc = startDeltaChat(config.accountsDir, { muteStdErr: true });
    const transport = new DeltaChatTransport(dc, config);
    await transport.#ensureAccount();
    return transport;
  }

  get accountId(): number {
    return this.#accountId;
  }

  get rpc() {
    return this.#dc.rpc;
  }

  async #ensureAccount(): Promise<void> {
    const accounts = await this.#dc.rpc.getAllAccounts();
    let accountId: number;
    if (accounts.length === 0) {
      accountId = await this.#dc.rpc.addAccount();
    } else {
      accountId = accounts[0]!.id;
    }
    this.#accountId = accountId;

    const info = await this.#dc.rpc.getAccountInfo(accountId);
    if (info.kind === "Unconfigured") {
      if (!this.#config.accountUri) {
        throw new Error("Account is unconfigured and DC_ACCOUNT_URI is not set");
      }
      await this.#dc.rpc.batchSetConfig(accountId, {
        bot: "1",
        displayname: this.#config.botName,
      });
      await this.#dc.rpc.addTransportFromQr(accountId, this.#config.accountUri);
    } else {
      await this.#dc.rpc.batchSetConfig(accountId, {
        bot: "1",
        displayname: this.#config.botName,
      });
    }

    if (this.#config.avatarPath && existsSync(this.#config.avatarPath)) {
      const currentAvatar = await this.#dc.rpc.getConfig(accountId, "selfavatar");
      if (!currentAvatar) {
        await this.#dc.rpc.setConfig(accountId, "selfavatar", this.#config.avatarPath);
      }
    }
  }

  async getInviteQr(): Promise<string> {
    return this.#dc.rpc.getChatSecurejoinQrCode(this.#accountId, null);
  }

  async getDisplayName(): Promise<string | null> {
    return this.#dc.rpc.getConfig(this.#accountId, "displayname");
  }

  async setStatus(status: string): Promise<void> {
    if (!this.#accountId) return;
    await this.#dc.rpc.setConfig(this.#accountId, "selfstatus", status);
  }

  async getAddress(): Promise<string | null> {
    return this.#dc.rpc.getConfig(this.#accountId, "addr");
  }

  async startIoAndCatchUp(
    handlers: DeltaChatHandlers,
    openCards: ReadonlyArray<{ msgId: number; chatId: number; lastSerial: number }>,
  ): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    const events = this.#dc.getContextEvents(this.#accountId);
    events.on("IncomingMsg", (ev) => {
      void this.#handleIncomingMsgId(ev.chatId, ev.msgId, handlers);
    });
    events.on("WebxdcStatusUpdate", (ev) => {
      this.#enqueueWebxdcEvent(ev.msgId, ev.statusUpdateSerial, handlers);
    });
    events.on("WebxdcRealtimeAdvertisementReceived", (ev) => {
      for (const [chatId, anchorMsgId] of this.#realtimeAnchorByChat) {
        if (anchorMsgId !== ev.msgId) continue;
        const active = this.#activePresenceByChat.get(chatId);
        if (active && this.#presenceGenByChat.get(chatId) === active.gen) {
          this.#scheduleRetransmitBurst(chatId, active.frame, active.gen, true);
        }
      }
    });

    await this.#dc.rpc.startIo(this.#accountId);
    this.#loadPersistedAnchors();
    void this.#warmUpPersistedAnchors();

    // Re-read status updates for all open cards BEFORE processing fresh text messages
    // and before resuming pi-durable, so offline answers are not cancelled by later texts.
    for (const card of openCards) {
      if (!(await this.#isAuthorizedSingleChat(card.chatId))) continue;
      const updates = await this.fetchWebxdcUpdates(card.msgId, card.lastSerial);
      for (const update of updates) {
        await handlers.onWebxdcUpdate({
          accountId: this.#accountId,
          chatId: card.chatId,
          msgId: card.msgId,
          serial: update.serial,
          payload: update.payload,
        });
      }
    }

    // Process any fresh messages that arrived while the bot was offline.
    const freshIds = await this.#dc.rpc.getFreshMsgs(this.#accountId);
    for (const msgId of freshIds) {
      try {
        const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
        await this.#handleIncomingMsg(msg, handlers);
      } catch {
        // Ignore messages deleted before catch-up read.
      }
    }
  }

  async close(): Promise<void> {
    for (const timer of this.#refreshTimers.values()) {
      clearInterval(timer);
    }
    this.#refreshTimers.clear();
    for (const timers of this.#burstTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    this.#burstTimers.clear();
    try {
      await this.#dc.rpc.stopIo(this.#accountId);
    } catch {
      // Ignore shutdown errors.
    }
    this.#dc.close();
  }

  #emptyMessageData(): T.MessageData {
    return {
      text: null,
      html: null,
      viewtype: null,
      file: null,
      filename: null,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    };
  }

  getLatestUserMsgId(chatId: number): number | undefined {
    return this.#latestUserMsgIdByChat.get(chatId);
  }

  async sendGif(chatId: number, filePath: string, caption?: string): Promise<number> {
    if (!existsSync(filePath)) throw new Error(`GIF file not found: ${filePath}`);
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text: caption?.trim() ? caption.trim() : null,
      viewtype: "Gif",
      file: filePath,
    });
  }

  async sendReaction(msgId: number, emoji: string): Promise<number> {
    const clean = emoji.trim();
    return this.#dc.rpc.sendReaction(this.#accountId, msgId, clean ? [clean] : []);
  }

  async sendText(chatId: number, text: string): Promise<number> {
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text,
    });
  }

  async sendAskCard(
    chatId: number,
    cardId: string,
    openSnapshot: AskSnapshot,
  ): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const xdcPath = join(this.#xdcDir, `${safeId}.ask.xdc`);
    writeFileSync(xdcPath, getAskXdcBuffer());

    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      file: xdcPath,
      filename: `${safeId}.ask.xdc`,
    });
    await this.sendAskUpdate(chatId, msgId, openSnapshot, true);
    return msgId;
  }

  async sendAskUpdate(
    _chatId: number,
    msgId: number,
    snapshot: AskSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    const envelope = buildStatusUpdateEnvelope(snapshot, { isOpening });
    const serialized = JSON.stringify(envelope);
    const key = `${msgId}:${JSON.stringify(envelope.payload)}`;
    this.#selfUpdatePayloads.set(key, (this.#selfUpdatePayloads.get(key) ?? 0) + 1);
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      serialized,
      envelope.summary,
    );
  }

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const xdcPath = join(this.#xdcDir, "settings.config.xdc");
    writeFileSync(xdcPath, getBotConfigXdcBuffer());
    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      file: xdcPath,
      filename: "settings.config.xdc",
    });
    await this.sendBotConfigUpdate(chatId, msgId, snapshot, true);
    return msgId;
  }

  async sendBotConfigUpdate(
    _chatId: number,
    msgId: number,
    snapshot: BotConfigSnapshot,
    isOpening = false,
  ): Promise<void> {
    const envelope = buildBotConfigEnvelope(snapshot, { isOpening, silent: true });
    const serialized = JSON.stringify(envelope);
    const key = `${msgId}:${JSON.stringify(envelope.payload)}`;
    this.#selfUpdatePayloads.set(key, (this.#selfUpdatePayloads.get(key) ?? 0) + 1);
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      serialized,
      envelope.summary,
    );
  }

  #resolveAvatarPackPath(): string | undefined {
    if (existsSync(this.#cachedAvatarPackPath)) return this.#cachedAvatarPackPath;
    if (this.#config.avatarPackPath && existsSync(this.#config.avatarPackPath)) {
      return this.#config.avatarPackPath;
    }
    return undefined;
  }

  async sendBotAvatarPack(chatId: number, filePath: string): Promise<number | null> {
    const validated = validateBotAvatarXdcFile(filePath);
    if (!validated.ok) return null;
    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      file: filePath,
      filename: validated.filename,
    });
    // Cache the last published pack under data/ so anchor recovery (/sync) can re-send dynamic packs too.
    try {
      if (resolve(filePath) !== resolve(this.#cachedAvatarPackPath)) {
        const tmp = `${this.#cachedAvatarPackPath}.tmp`;
        copyFileSync(filePath, tmp);
        renameSync(tmp, this.#cachedAvatarPackPath);
      }
    } catch {
      // Best-effort avatar pack caching.
    }
    // Keep the bot's Delta Chat profile photo in sync with the pack's poster so chat lists and profile match.
    try {
      const ext = extname(validated.posterFilename) || ".png";
      const posterPath = join(this.#xdcDir, `bot-avatar-poster${ext}`);
      writeFileSync(posterPath, validated.posterBytes);
      await this.#dc.rpc.setConfig(this.#accountId, "selfavatar", posterPath);
    } catch {
      // Best-effort profile photo sync.
    }
    // Keep the dedicated 3 KB `.presence.xdc` anchor separate from `.avatar.xdc` (large packs > 140 KB split into two topics).
    this.#avatarSentChats.add(chatId);
    this.#persistAnchors();
    return msgId;
  }

  /**
   * Rotates the chat's `.presence.xdc` anchor to a brand-new message (switching the active
   * Iroh realtime channel to it) and re-publishes `.avatar.xdc` when a pack is available.
   */
  async republishAnchors(chatId: number): Promise<{ presenceMsgId: number; avatarMsgId: number | null }> {
    const inFlight = this.#anchorPromises.get(chatId);
    if (inFlight) {
      await inFlight.catch(() => {});
    }

    this.#stopPresenceTimers(chatId);
    this.#presenceGenByChat.set(chatId, (this.#presenceGenByChat.get(chatId) ?? 0) + 1);
    this.#activePresenceByChat.delete(chatId);
    this.#lastPresenceByChat.delete(chatId);
    this.#lastPresenceKeyByChat.delete(chatId);

    const oldAnchor = this.#realtimeAnchorByChat.get(chatId);
    if (oldAnchor !== undefined) {
      this.#advertisedMsgIds.delete(oldAnchor);
      this.#realtimeAnchorByChat.delete(chatId);
    }

    const presenceMsgId = await this.#ensureRealtimeAnchor(chatId);

    // Kick off Iroh gossip + advertisement on the new anchor immediately (best-effort).
    try {
      const idleFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, {
        v: 1,
        t: "presence",
        kind: "idle",
        ttlMs: 6000,
      });
      await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, presenceMsgId, Array.from(idleFrame));
      await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, presenceMsgId);
      this.#advertisedMsgIds.add(presenceMsgId);
    } catch {
      // Normal sendPresence path will retry advertisement/data.
    }

    let avatarMsgId: number | null = null;
    const avatarPackPath = this.#resolveAvatarPackPath();
    if (avatarPackPath) {
      avatarMsgId = await this.sendBotAvatarPack(chatId, avatarPackPath);
    } else {
      this.#avatarSentChats.delete(chatId);
      this.#persistAnchors();
    }

    return { presenceMsgId, avatarMsgId };
  }

  async #ensureRealtimeAnchor(chatId: number): Promise<number> {
    const existing = this.#realtimeAnchorByChat.get(chatId);
    if (existing !== undefined) return existing;
    const inFlight = this.#anchorPromises.get(chatId);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const xdcPath = join(this.#xdcDir, "channel.presence.xdc");
        writeFileSync(xdcPath, getPresenceXdcBuffer());
        const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
          ...this.#emptyMessageData(),
          file: xdcPath,
          filename: "channel.presence.xdc",
        });
        this.#realtimeAnchorByChat.set(chatId, msgId);
        this.#persistAnchors();
        return msgId;
      } finally {
        this.#anchorPromises.delete(chatId);
      }
    })();

    this.#anchorPromises.set(chatId, promise);
    return promise;
  }

  async #warmUpPersistedAnchors(): Promise<void> {
    const validAnchors: Array<[number, number]> = [];
    for (const [chatId, msgId] of this.#realtimeAnchorByChat) {
      try {
        const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
        if (msg.chatId !== chatId) continue;
        const chat = await this.#dc.rpc.getBasicChatInfo(this.#accountId, chatId);
        if (chat.chatType !== "Single") continue;
        validAnchors.push([chatId, msgId]);
      } catch {
        this.#realtimeAnchorByChat.delete(chatId);
        this.#persistAnchors();
      }
    }
    if (validAnchors.length === 0) return;

    const idleFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, {
      v: 1,
      t: "presence",
      kind: "idle",
      ttlMs: 6000,
    });
    for (const [, msgId] of validAnchors) {
      try {
        // Sending an idle frame spins up Iroh + home relay without emitting an email yet.
        await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, msgId, Array.from(idleFrame));
      } catch {
        // Anchor may not have a topic yet; ignore.
      }
    }
    await new Promise((r) => setTimeout(r, 3_000));
    for (const [, msgId] of validAnchors) {
      try {
        await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, msgId);
        this.#advertisedMsgIds.add(msgId);
      } catch {
        // Ignore warm-up error; normal send path will retry.
      }
    }
  }

  #stopPresenceTimers(chatId: number): void {
    const existing = this.#refreshTimers.get(chatId);
    if (existing) {
      clearInterval(existing);
      this.#refreshTimers.delete(chatId);
    }
    const bursts = this.#burstTimers.get(chatId);
    if (bursts) {
      for (const t of bursts) clearTimeout(t);
      this.#burstTimers.delete(chatId);
    }
  }

  async #sendRawFrame(chatId: number, frame: Uint8Array, gen: number): Promise<void> {
    if (this.#presenceGenByChat.get(chatId) !== gen) return;
    try {
      const msgId = await this.#ensureRealtimeAnchor(chatId);
      if (this.#presenceGenByChat.get(chatId) !== gen) return;
      if (!this.#advertisedMsgIds.has(msgId)) {
        await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, msgId);
        if (this.#presenceGenByChat.get(chatId) !== gen) return;
        this.#advertisedMsgIds.add(msgId);
      }
      await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, msgId, Array.from(frame));
      if (this.#presenceGenByChat.get(chatId) === gen) {
        this.#lastPresenceByChat.set(chatId, Date.now());
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const oldAnchor = this.#realtimeAnchorByChat.get(chatId);
      if (oldAnchor !== undefined) {
        this.#advertisedMsgIds.delete(oldAnchor);
        if (/not found|does not exist|no such/i.test(msg)) {
          this.#realtimeAnchorByChat.delete(chatId);
          this.#persistAnchors();
        }
      }
      console.error("[presence] realtime send failed:", msg);
    }
  }

  #scheduleRetransmitBurst(chatId: number, frame: Uint8Array, gen: number, immediate: boolean): void {
    const old = this.#burstTimers.get(chatId);
    if (old) {
      for (const t of old) clearTimeout(t);
    }
    if (immediate) {
      void this.#sendRawFrame(chatId, frame, gen);
    }
    // Re-send the exact same `n` bytes while Iroh gossip completes peer discovery (Digues deduplicates safely).
    const delays = [500, 1_500, 3_000];
    const timers = delays.map((ms) => {
      const t = setTimeout(() => {
        if (this.#presenceGenByChat.get(chatId) !== gen) return;
        if (this.#activePresenceByChat.get(chatId)?.frame !== frame) return;
        void this.#sendRawFrame(chatId, frame, gen);
      }, ms);
      t.unref();
      return t;
    });
    this.#burstTimers.set(chatId, timers);
  }

  async sendPresence(
    chatId: number,
    kind: PresenceKind,
    label?: string,
    ttlMs?: number,
  ): Promise<void> {
    const built = buildPresenceEvent({ kind, label, ttlMs });
    if (!built.ok) return;

    const isTerminal =
      built.event.kind === "idle" ||
      built.event.kind === "done" ||
      built.event.kind === "error";
    const key = `${built.event.kind}:${built.event.label ?? ""}`;
    const lastSentAt = this.#lastPresenceByChat.get(chatId) ?? 0;
    const lastKey = this.#lastPresenceKeyByChat.get(chatId) ?? "";
    if (!isTerminal && key === lastKey && Date.now() - lastSentAt < 3_000) {
      return;
    }

    const gen = (this.#presenceGenByChat.get(chatId) ?? 0) + 1;
    this.#presenceGenByChat.set(chatId, gen);
    this.#lastPresenceKeyByChat.set(chatId, key);
    this.#stopPresenceTimers(chatId);

    const frame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.event);
    if (isTerminal) {
      this.#activePresenceByChat.delete(chatId);
      await this.#sendRawFrame(chatId, frame, gen);
      return;
    }

    this.#activePresenceByChat.set(chatId, { gen, frame, event: built.event });
    await this.#sendRawFrame(chatId, frame, gen);
    if (this.#presenceGenByChat.get(chatId) !== gen) return;
    this.#scheduleRetransmitBurst(chatId, frame, gen, false);

    const intervalMs = Math.max(3_000, Math.floor(built.event.ttlMs * 0.5));
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (this.#presenceGenByChat.get(chatId) !== gen) {
        this.#stopPresenceTimers(chatId);
        return;
      }
      if (Date.now() - startedAt > 5 * 60_000) {
        this.#stopPresenceTimers(chatId);
        this.#activePresenceByChat.delete(chatId);
        return;
      }
      const nextFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.event);
      this.#activePresenceByChat.set(chatId, { gen, frame: nextFrame, event: built.event });
      void this.#sendRawFrame(chatId, nextFrame, gen);
    }, intervalMs);
    timer.unref();
    this.#refreshTimers.set(chatId, timer);
  }

  async fetchWebxdcUpdates(
    msgId: number,
    lastKnownSerial: number,
  ): Promise<Array<{ serial: number; payload: unknown }>> {
    const raw = await this.#dc.rpc.getWebxdcStatusUpdates(
      this.#accountId,
      msgId,
      lastKnownSerial,
    );
    const parsed = JSON.parse(raw) as Array<{ serial: number; payload: unknown }>;
    return Array.isArray(parsed) ? parsed : [];
  }

  async #isAuthorized1to1Chat(chatId: number, fromId: number): Promise<string | null> {
    if (fromId === C.DC_CONTACT_ID_SELF) return null;
    const chat = await this.#dc.rpc.getBasicChatInfo(this.#accountId, chatId);
    if (chat.chatType !== "Single") return null;
    const contact = await this.#dc.rpc.getContact(this.#accountId, fromId);
    const addr = contact.address.trim().toLowerCase();
    if (!this.#config.allowedContacts.has(addr)) return null;
    return addr;
  }

  async #handleIncomingMsgId(
    chatId: number,
    msgId: number,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    try {
      const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
      if (msg.chatId !== chatId) return;
      await this.#handleIncomingMsg(msg, handlers);
    } catch {
      // Ignore unreadable message events.
    }
  }

  async #handleIncomingMsg(
    msg: T.Message,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    if (msg.isInfo || msg.fromId === C.DC_CONTACT_ID_SELF) return;
    const senderAddr = await this.#isAuthorized1to1Chat(msg.chatId, msg.fromId);
    if (!senderAddr) return;

    const text = msg.text.trim();
    if (!text) return;
    this.#latestUserMsgIdByChat.set(msg.chatId, msg.id);

    const avatarPackPath = this.#resolveAvatarPackPath();
    if (avatarPackPath && !this.#avatarSentChats.has(msg.chatId)) {
      void this.sendBotAvatarPack(msg.chatId, avatarPackPath).catch(() => {});
    }

    await this.#dc.rpc.markseenMsgs(this.#accountId, [msg.id]);
    await handlers.onTextMessage({
      accountId: this.#accountId,
      chatId: msg.chatId,
      msgId: msg.id,
      senderAddr,
      text,
    });
  }

  async #isAuthorizedSingleChat(chatId: number): Promise<boolean> {
    const chat = await this.#dc.rpc.getBasicChatInfo(this.#accountId, chatId);
    if (chat.chatType !== "Single") return false;
    const contactIds = await this.#dc.rpc.getChatContacts(this.#accountId, chatId);
    for (const contactId of contactIds) {
      if (contactId === C.DC_CONTACT_ID_SELF) continue;
      const contact = await this.#dc.rpc.getContact(this.#accountId, contactId);
      const addr = contact.address.trim().toLowerCase();
      if (this.#config.allowedContacts.has(addr)) return true;
    }
    return false;
  }

  #enqueueWebxdcEvent(
    msgId: number,
    serial: number,
    handlers: DeltaChatHandlers,
  ): void {
    const prev = this.#webxdcQueueByMsg.get(msgId) ?? Promise.resolve();
    const next = prev
      .then(() => this.#handleWebxdcEvent(msgId, serial, handlers))
      .catch(() => {})
      .finally(() => {
        if (this.#webxdcQueueByMsg.get(msgId) === next) {
          this.#webxdcQueueByMsg.delete(msgId);
        }
      });
    this.#webxdcQueueByMsg.set(msgId, next);
  }

  async #handleWebxdcEvent(
    msgId: number,
    serial: number,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    try {
      const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
      if (!(await this.#isAuthorizedSingleChat(msg.chatId))) return;

      const updates = await this.fetchWebxdcUpdates(msgId, Math.max(0, serial - 1));
      for (const update of updates) {
        const selfKey = `${msgId}:${JSON.stringify(update.payload)}`;
        const count = this.#selfUpdatePayloads.get(selfKey) ?? 0;
        if (count > 0) {
          if (count === 1) this.#selfUpdatePayloads.delete(selfKey);
          else this.#selfUpdatePayloads.set(selfKey, count - 1);
          continue;
        }
        await handlers.onWebxdcUpdate({
          accountId: this.#accountId,
          chatId: msg.chatId,
          msgId,
          serial: update.serial,
          payload: update.payload,
        });
      }
    } catch {
      // Ignore transient read errors on WebXDC events.
    }
  }
}
