import { C, type T } from "@deltachat/jsonrpc-client";
import { startDeltaChat, type DeltaChatOverJsonRpcServer } from "@deltachat/stdio-rpc-server";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type AskSnapshot,
} from "./ask.ts";

export interface IncomingTextMessage {
  readonly accountId: number;
  readonly chatId: number;
  readonly msgId: number;
  readonly senderAddr: string;
  readonly text: string;
  readonly attachmentPath?: string;
  readonly attachmentMime?: string;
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
  sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number>;
  sendAskUpdate(chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void>;
  fetchWebxdcUpdates(msgId: number, lastKnownSerial: number): Promise<Array<{ serial: number; payload: unknown }>>;
  setBotName?(name: string): Promise<void>;
  setBotAvatar?(imagePath: string): Promise<void>;
  getLatestImagePath?(chatId: number): string | undefined;
}

export interface DeltaChatConfig {
  readonly accountsDir: string;
  readonly tempDir: string;
  readonly accountUri?: string;
  readonly botName: string;
  readonly avatarPath?: string;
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
  readonly #latestImageByChat = new Map<number, string>();
  #accountId = 0;
  #started = false;

  constructor(dc: DeltaChatOverJsonRpcServer, config: DeltaChatConfig) {
    this.#dc = dc;
    this.#config = config;
    this.#xdcDir = join(config.tempDir, "xdc");
    mkdirSync(this.#xdcDir, { recursive: true });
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

  async getAddress(): Promise<string | null> {
    return this.#dc.rpc.getConfig(this.#accountId, "addr");
  }

  async setBotName(name: string): Promise<void> {
    const clean = name.trim().slice(0, 64);
    if (!clean) throw new Error("Bot name cannot be empty");
    await this.#dc.rpc.batchSetConfig(this.#accountId, { displayname: clean });
  }

  async setBotAvatar(imagePath: string): Promise<void> {
    if (!existsSync(imagePath)) {
      throw new Error(`Avatar file not found: ${imagePath}`);
    }
    await this.#dc.rpc.setConfig(this.#accountId, "selfavatar", imagePath);
  }

  getLatestImagePath(chatId: number): string | undefined {
    return this.#latestImageByChat.get(chatId);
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
      void this.#handleWebxdcEvent(ev.msgId, ev.statusUpdateSerial, handlers);
    });

    await this.#dc.rpc.startIo(this.#accountId);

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

    // Re-read status updates for all open cards before resuming pi-durable,
    // so approvals clicked while the bot was offline are delivered before expiry.
    for (const card of openCards) {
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
  }

  async close(): Promise<void> {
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
    const isImage =
      Boolean(msg.file) &&
      (msg.viewType === "Image" ||
        msg.viewType === "Gif" ||
        (msg.fileMime?.toLowerCase().startsWith("image/") ?? false));
    const attachmentPath = isImage && msg.file && existsSync(msg.file) ? msg.file : undefined;
    if (attachmentPath) {
      this.#latestImageByChat.set(msg.chatId, attachmentPath);
    }
    if (!text && !attachmentPath) return;

    const effectiveText = attachmentPath
      ? text
        ? `${text}\n[Attached image available for set_bot_avatar]`
        : "[User sent an image attachment available for set_bot_avatar]"
      : text;

    await this.#dc.rpc.markseenMsgs(this.#accountId, [msg.id]);
    await handlers.onTextMessage({
      accountId: this.#accountId,
      chatId: msg.chatId,
      msgId: msg.id,
      senderAddr,
      text: effectiveText,
      attachmentPath,
      attachmentMime: attachmentPath ? msg.fileMime || undefined : undefined,
    });
  }

  async #handleWebxdcEvent(
    msgId: number,
    serial: number,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    try {
      const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
      const chat = await this.#dc.rpc.getBasicChatInfo(this.#accountId, msg.chatId);
      if (chat.chatType !== "Single") return;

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
