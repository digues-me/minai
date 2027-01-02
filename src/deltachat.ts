import { C, type T } from "@deltachat/jsonrpc-client";
import { startDeltaChat, type DeltaChatOverJsonRpcServer } from "@deltachat/stdio-rpc-server";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { detectSupportedImageMimeType } from "./media.ts";
import {
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type AskSnapshot,
} from "./ask.ts";
import {
  buildAssistantTaskEnvelope,
  getAssistantTaskXdcBuffer,
  type AssistantTaskSnapshot,
  type AssistantTaskTick,
} from "./assistant-task.ts";
import {
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import { PeerCapabilitiesCache } from "./capabilities.ts";
import type { FormSnapshot, SecretSnapshot } from "agent-chat-controls";
import {
  buildFormEnvelope,
  buildSecretEnvelope,
  getFormXdcBuffer,
  getSecretXdcBuffer,
} from "webxdc-native";
import {
  buildPresenceEvent,
  encodeControlFrame,
  getPresenceXdcBuffer,
  validateBotAvatarXdcFile,
  type PresenceKind,
} from "./presence.ts";

export interface IncomingMedia {
  readonly viewType: T.Viewtype;
  readonly filePath: string | null;
  readonly fileName: string | null;
  readonly fileMime: string | null;
  readonly fileBytes: number;
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
  readonly downloadState: T.DownloadState;
}

export interface IncomingMessage {
  readonly accountId: number;
  readonly chatId: number;
  readonly msgId: number;
  readonly senderAddr: string;
  readonly senderRole?: "owner" | "guest";
  readonly text: string;
  readonly viewType: T.Viewtype;
  readonly chatKind?: "single" | "topic";
  readonly chatName?: string;
  readonly media?: IncomingMedia;
  readonly quoteText?: string;
  readonly location?: { readonly latitude: number; readonly longitude: number };
  readonly vcard?: { readonly displayName: string; readonly addr: string };
}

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

export type OutgoingFileViewtype = "Image" | "Gif" | "Video" | "Audio" | "File";

export interface SendFileOptions {
  readonly caption?: string;
  readonly filename?: string;
  readonly viewtype?: OutgoingFileViewtype;
}

export interface BotMessenger {
  readonly accountId: number;
  sendText(chatId: number, text: string): Promise<number>;
  getLatestUserMsgId?(chatId: number): number | undefined;
  sendReaction?(msgId: number, emoji: string): Promise<number>;
  sendGif?(chatId: number, filePath: string, caption?: string): Promise<number>;
  sendVoice?(chatId: number, filePath: string, caption?: string): Promise<number>;
  sendFile?(chatId: number, filePath: string, opts?: SendFileOptions): Promise<number>;
  sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number>;
  sendAskUpdate(chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void>;
  sendSecretCard?(chatId: number, cardId: string, openSnapshot: SecretSnapshot): Promise<number>;
  sendSecretUpdate?(chatId: number, msgId: number, snapshot: SecretSnapshot, isOpening: boolean): Promise<void>;
  sendFormCard?(chatId: number, cardId: string, openSnapshot: FormSnapshot): Promise<number>;
  sendFormUpdate?(chatId: number, msgId: number, snapshot: FormSnapshot, isOpening: boolean): Promise<void>;
  fetchWebxdcUpdates(msgId: number, lastKnownSerial: number): Promise<Array<{ serial: number; payload: unknown }>>;
  sendPresence?(chatId: number, kind: PresenceKind, label?: string, ttlMs?: number): Promise<void>;
  sendBotAvatarPack?(chatId: number, filePath: string): Promise<number | null>;
  sendBotConfigCard?(chatId: number, snapshot: BotConfigSnapshot): Promise<number>;
  sendBotConfigUpdate?(chatId: number, msgId: number, snapshot: BotConfigSnapshot): Promise<void>;
  sendAssistantTaskCard?(chatId: number, taskId: string, snapshot: AssistantTaskSnapshot): Promise<number>;
  sendAssistantTaskUpdate?(
    chatId: number,
    msgId: number,
    snapshot: AssistantTaskSnapshot,
    isOpening?: boolean,
  ): Promise<void>;
  sendAssistantTaskTick?(chatId: number, msgId: number, tick: AssistantTaskTick): Promise<void>;
  republishAnchors?(chatId: number): Promise<{ presenceMsgId: number; avatarMsgId: number | null }>;
  getDisplayName?(): Promise<string | null>;
  setDisplayName?(name: string): Promise<void>;
  createTopicChat?(name: string, ownerAddr: string, imagePath?: string, ownerContactId?: number): Promise<number>;
  renameChat?(chatId: number, name: string): Promise<void>;
  setChatImage?(chatId: number, imagePath: string): Promise<void>;
  archiveChat?(chatId: number, archived: boolean): Promise<void>;
  getChatOwnerAddr?(chatId: number): Promise<string | null>;
  getChatOwnerContactId?(chatId: number): Promise<number | null>;
  getChatName?(chatId: number): Promise<string | null>;
  isNativeBotUiChat?(chatId: number): Promise<boolean>;
  approveGroupGuest?(chatId: number, guestAddr: string, scope: "chat" | "global"): Promise<void>;
  ignoreGroupGuest?(chatId: number, guestAddr: string): Promise<void>;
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

export interface PendingGroupGuest {
  readonly chatId: number;
  readonly chatName: string;
  readonly guestContactId: number;
  readonly guestAddr: string;
  readonly guestName: string;
}

export interface DeltaChatHandlers {
  onTextMessage?(msg: IncomingTextMessage): Promise<void>;
  onMessage?(msg: IncomingMessage): Promise<void>;
  onWebxdcUpdate(update: IncomingWebxdcUpdate): Promise<void>;
  onWebxdcRealtimeData?(msgId: number, data: Uint8Array): Promise<void>;
  onChatRevoked?(chatId: number, chatName?: string, reason?: "outsider" | "left"): Promise<void>;
  onPendingGroupGuest?(guest: PendingGroupGuest): Promise<boolean | void>;
}

export class UnauthorizedChatError extends Error {
  readonly chatId: number;
  constructor(chatId: number, reason = "Chat is not authorized") {
    super(`${reason} (chatId=${chatId})`);
    this.name = "UnauthorizedChatError";
    this.chatId = chatId;
  }
}

export interface AuthorizedChatInfo {
  readonly kind: "single" | "topic";
  readonly contactId: number;
  readonly addr: string;
  readonly chatName: string;
  readonly ownerContactIds: readonly number[];
  readonly approvedGuestContactIds: readonly number[];
  readonly pendingGuestContactIds: readonly number[];
}

export type ChatMembershipSnapshot = Pick<
  T.FullChat,
  "chatType" | "selfInGroup" | "contactIds" | "pastContactIds" | "isContactRequest" | "isDeviceChat" | "isSelfTalk"
> & {
  readonly name?: string;
};

/**
 * Pure authorization evaluator for Delta Chat rooms.
 * Accepts:
 * - A 1:1 `Single` chat with one allowlisted peer, or
 * - A `Group` where `SELF` and at least one allowlisted owner are members.
 *   Additional members are classified as `approvedGuestContactIds` (explicitly
 *   approved by the owner) or `pendingGuestContactIds` (ignored until approved).
 */
export function evaluateChatMembership(
  chat: ChatMembershipSnapshot,
  addrOf: (contactId: number) => string | undefined,
  allowedContacts: ReadonlySet<string>,
  approvedGuests: ReadonlySet<string> = new Set(),
): AuthorizedChatInfo | null {
  if (chat.isContactRequest || chat.isDeviceChat || chat.isSelfTalk) {
    return null;
  }

  const normalizeAddr = (id: number): string | null => {
    const raw = addrOf(id);
    if (!raw) return null;
    const norm = raw.trim().toLowerCase();
    return norm || null;
  };

  if (chat.chatType === "Single") {
    const peers = Array.from(new Set(chat.contactIds)).filter((id) => id !== C.DC_CONTACT_ID_SELF);
    if (peers.length !== 1) return null;
    const peerId = peers[0]!;
    const addr = normalizeAddr(peerId);
    if (!addr || !allowedContacts.has(addr)) return null;
    return {
      kind: "single",
      contactId: peerId,
      addr,
      chatName: (chat.name ?? "").trim(),
      ownerContactIds: [peerId],
      approvedGuestContactIds: [],
      pendingGuestContactIds: [],
    };
  }

  if (chat.chatType === "Group") {
    if (!chat.selfInGroup) return null;
    const distinctIds = Array.from(new Set(chat.contactIds));
    if (!distinctIds.includes(C.DC_CONTACT_ID_SELF)) return null;
    const peers = distinctIds.filter((id) => id !== C.DC_CONTACT_ID_SELF);

    const ownerContactIds: number[] = [];
    const approvedGuestContactIds: number[] = [];
    const pendingGuestContactIds: number[] = [];
    let primaryOwnerAddr = "";

    for (const peerId of peers) {
      const addr = normalizeAddr(peerId);
      if (addr && allowedContacts.has(addr)) {
        ownerContactIds.push(peerId);
        if (!primaryOwnerAddr) primaryOwnerAddr = addr;
      } else if (addr && approvedGuests.has(addr)) {
        approvedGuestContactIds.push(peerId);
      } else {
        pendingGuestContactIds.push(peerId);
      }
    }

    // Must contain at least one allowlisted owner (strangers can never create a group with the bot alone).
    if (ownerContactIds.length === 0) return null;

    return {
      kind: "topic",
      contactId: ownerContactIds[0]!,
      addr: primaryOwnerAddr,
      chatName: (chat.name ?? "").trim(),
      ownerContactIds,
      approvedGuestContactIds,
      pendingGuestContactIds,
    };
  }

  return null;
}

export interface EnsureAccountRpc {
  getAllAccounts(): Promise<ReadonlyArray<{ id: number }>>;
  addAccount(): Promise<number>;
  getAccountInfo(accountId: number): Promise<{ kind: string }>;
  getConfig(accountId: number, key: string): Promise<string | null>;
  batchSetConfig(accountId: number, config: Record<string, string | null>): Promise<unknown>;
  setConfig(accountId: number, key: string, value: string | null): Promise<unknown>;
  addTransportFromQr(accountId: number, qr: string): Promise<unknown>;
}

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi", ".3gp"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus", ".aac", ".oga"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".bmp"]);
const PRESERVE_ALPHA_MAX_BYTES = 5 * 1024 * 1024;

function readFileHeaderAndSize(filePath: string, maxBytes = 64): { head: Buffer; size: number } {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, size));
    const bytesRead = buf.length > 0 ? readSync(fd, buf, 0, buf.length, 0) : 0;
    return { head: buf.subarray(0, bytesRead), size };
  } finally {
    closeSync(fd);
  }
}

export function inferOutgoingViewtype(filePath: string, filename?: string): OutgoingFileViewtype {
  const ext = extname((filename && filename.trim()) || filePath).toLowerCase();

  try {
    const { head, size } = readFileHeaderAndSize(filePath, 64);
    const mime = detectSupportedImageMimeType(head);
    if (mime === "image/gif") return "Gif";
    // chatmail/core's check_or_recode_image skips JPEG re-encoding (which drops PNG/WebP
    // alpha without compositing) when viewtype is "File" and promotes matching .png/.webp
    // files back to Image automatically.
    if (
      size <= PRESERVE_ALPHA_MAX_BYTES &&
      ((mime === "image/png" && ext === ".png") || (mime === "image/webp" && ext === ".webp"))
    ) {
      return "File";
    }
    if (mime) return "Image";
  } catch {
    // Fall back to extension-based detection if header cannot be read.
  }

  if (ext === ".gif") return "Gif";
  if (IMAGE_EXTENSIONS.has(ext)) return "Image";
  if (VIDEO_EXTENSIONS.has(ext)) return "Video";
  if (AUDIO_EXTENSIONS.has(ext)) return "Audio";
  return "File";
}

export interface BundledWebxdcCardRpc {
  miscSetDraft(
    accountId: number,
    chatId: number,
    text: string | null,
    file: string | null,
    filename: string | null,
    quotedMessageId: number | null,
    viewType: "Webxdc" | null,
  ): Promise<null>;
  getDraft(accountId: number, chatId: number): Promise<{ id: number } | null>;
  sendWebxdcStatusUpdate(
    accountId: number,
    msgId: number,
    update: string,
    descr: string,
  ): Promise<null>;
  miscSendDraft(accountId: number, chatId: number): Promise<number>;
}

/**
 * Sends a WebXDC card with its opening status update bundled into a single Delta Chat email
 * via the draft flow (`miscSetDraft` -> `getDraft` -> `sendWebxdcStatusUpdate` -> `miscSendDraft`).
 *
 * All native `.xdc` cards that require an opening snapshot (`seq: 1`) MUST use this helper
 * instead of `sendMsg` + `sendWebxdcStatusUpdate`, otherwise core sends two separate emails and
 * clients briefly flash the raw `.xdc` attachment before the opening update arrives.
 */
export async function sendBundledWebxdcCard(
  rpc: BundledWebxdcCardRpc,
  opts: {
    accountId: number;
    chatId: number;
    file: string;
    filename: string;
    serializedUpdate: string;
    summary: string;
    draftQueues: Map<number, Promise<void>>;
    onDraftId?: (draftId: number) => void;
    onDraftAborted?: (draftId: number) => void;
  },
): Promise<number> {
  const prev = opts.draftQueues.get(opts.chatId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  opts.draftQueues.set(opts.chatId, tail);

  await prev;
  let draftId: number | undefined;
  let draftCreated = false;
  try {
    await rpc.miscSetDraft(
      opts.accountId,
      opts.chatId,
      null,
      opts.file,
      opts.filename,
      null,
      "Webxdc",
    );
    draftCreated = true;
    const draft = await rpc.getDraft(opts.accountId, opts.chatId);
    if (!draft) {
      throw new Error(`Failed to read Webxdc draft for ${opts.filename}`);
    }
    draftId = draft.id;
    opts.onDraftId?.(draftId);
    await rpc.sendWebxdcStatusUpdate(
      opts.accountId,
      draftId,
      opts.serializedUpdate,
      opts.summary,
    );
    const msgId = await rpc.miscSendDraft(opts.accountId, opts.chatId);
    draftCreated = false;
    return msgId;
  } catch (err) {
    if (draftId !== undefined) {
      opts.onDraftAborted?.(draftId);
    }
    if (draftCreated) {
      await rpc
        .miscSetDraft(opts.accountId, opts.chatId, null, null, null, null, null)
        .catch(() => {});
    }
    throw err;
  } finally {
    release();
    if (opts.draftQueues.get(opts.chatId) === tail) {
      opts.draftQueues.delete(opts.chatId);
    }
  }
}

/**
 * Ensures the Delta Chat bot account exists and is marked as a bot without
 * clobbering an existing persisted `displayname` or `selfavatar`.
 */
export async function ensureDeltaChatAccount(
  rpc: EnsureAccountRpc,
  config: Pick<DeltaChatConfig, "accountUri" | "botName" | "avatarPath">,
): Promise<number> {
  const accounts = await rpc.getAllAccounts();
  const accountId = accounts.length === 0 ? await rpc.addAccount() : accounts[0]!.id;

  const info = await rpc.getAccountInfo(accountId);
  const currentName = (await rpc.getConfig(accountId, "displayname"))?.trim();
  const configPatch: Record<string, string | null> = currentName
    ? { bot: "1" }
    : { bot: "1", displayname: config.botName };

  if (info.kind === "Unconfigured") {
    if (!config.accountUri) {
      throw new Error("Account is unconfigured and DC_ACCOUNT_URI is not set");
    }
    await rpc.batchSetConfig(accountId, configPatch);
    await rpc.addTransportFromQr(accountId, config.accountUri);
  } else {
    await rpc.batchSetConfig(accountId, configPatch);
  }

  if (config.avatarPath && existsSync(config.avatarPath)) {
    const currentAvatar = await rpc.getConfig(accountId, "selfavatar");
    if (!currentAvatar) {
      await rpc.setConfig(accountId, "selfavatar", config.avatarPath);
    }
  }

  return accountId;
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
  readonly #lastAdvertisedAtByMsgId = new Map<number, number>();
  readonly #advertisedTaskMsgIds = new Set<number>();
  readonly #peerCapabilities = new PeerCapabilitiesCache();
  static readonly #REALTIME_ADVERTISE_TTL_MS = 60_000;

  getPeerCapabilities(chatId: number): Record<string, number[]> {
    return this.#peerCapabilities.getControls(chatId);
  }

  peerSupportsControl(chatId: number, type: string, version: number): boolean {
    return this.#peerCapabilities.supports(chatId, type, version);
  }

  #needsRealtimeAdvertise(msgId: number): boolean {
    const last = this.#lastAdvertisedAtByMsgId.get(msgId);
    return last === undefined || Date.now() - last >= DeltaChatTransport.#REALTIME_ADVERTISE_TTL_MS;
  }
  readonly #lastPresenceByChat = new Map<number, number>();
  readonly #lastPresenceKeyByChat = new Map<number, string>();
  readonly #presenceGenByChat = new Map<number, number>();
  #closed = false;
  readonly #lastTaskTickFrameByMsgId = new Map<number, Uint8Array>();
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
  readonly #avatarRevByChat = new Map<number, number>();
  readonly #avatarGroupPhotoRevByChat = new Map<number, number>();
  #resolvedAvatarPack: { path: string; rev: number } | null | undefined = undefined;
  readonly #pendingDownloadMsgs = new Map<number, number>();
  readonly #processedMsgIds = new Set<number>();
  readonly #chatQueue = new Map<number, Promise<void>>();
  readonly #knownAuthorizedChats = new Map<number, AuthorizedChatInfo>();
  readonly #revokedChats = new Set<number>();
  readonly #nativeRevokedChats = new Set<number>();
  readonly #globalGuests = new Set<string>();
  readonly #chatGuests = new Map<number, Set<string>>();
  readonly #ignoredGuests = new Map<number, Set<string>>();
  readonly #promptedGuests = new Set<string>();
  readonly #anchorStatePath: string;
  readonly #cachedAvatarPackPath: string;
  readonly #draftSendQueues = new Map<number, Promise<void>>();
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
    this.#avatarRevByChat.clear();
    this.#avatarGroupPhotoRevByChat.clear();
    if (!existsSync(this.#anchorStatePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.#anchorStatePath, "utf8")) as {
        accountId?: number;
        anchors?: Record<string, number>;
        avatarSentChats?: number[];
        avatarRevByChat?: Record<string, number>;
        avatarGroupPhotoRevByChat?: Record<string, number>;
        revokedChats?: number[];
        nativeRevokedChats?: number[];
        globalGuests?: string[];
        chatGuests?: Record<string, string[]>;
        ignoredGuests?: Record<string, string[]>;
      };
      if (raw.accountId !== undefined && raw.accountId !== this.#accountId) {
        return;
      }
      if (Array.isArray(raw.revokedChats)) {
        for (const id of raw.revokedChats) {
          if (Number.isInteger(id) && id > 0) this.#revokedChats.add(id);
        }
      }
      if (Array.isArray(raw.nativeRevokedChats)) {
        for (const id of raw.nativeRevokedChats) {
          if (Number.isInteger(id) && id > 0) this.#nativeRevokedChats.add(id);
        }
      }
      if (Array.isArray(raw.globalGuests)) {
        for (const addr of raw.globalGuests) {
          if (typeof addr === "string" && addr.trim()) this.#globalGuests.add(addr.trim().toLowerCase());
        }
      }
      if (raw.chatGuests && typeof raw.chatGuests === "object") {
        for (const [k, list] of Object.entries(raw.chatGuests)) {
          const cid = Number(k);
          if (!Number.isInteger(cid) || !Array.isArray(list)) continue;
          const set = new Set<string>();
          for (const addr of list) {
            if (typeof addr === "string" && addr.trim()) set.add(addr.trim().toLowerCase());
          }
          if (set.size > 0) this.#chatGuests.set(cid, set);
        }
      }
      if (raw.ignoredGuests && typeof raw.ignoredGuests === "object") {
        for (const [k, list] of Object.entries(raw.ignoredGuests)) {
          const cid = Number(k);
          if (!Number.isInteger(cid) || !Array.isArray(list)) continue;
          const set = new Set<string>();
          for (const addr of list) {
            if (typeof addr === "string" && addr.trim()) set.add(addr.trim().toLowerCase());
          }
          if (set.size > 0) this.#ignoredGuests.set(cid, set);
        }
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
      if (raw.avatarRevByChat && typeof raw.avatarRevByChat === "object") {
        for (const [k, v] of Object.entries(raw.avatarRevByChat)) {
          const chatId = Number(k);
          if (Number.isInteger(chatId) && Number.isInteger(v) && v > 0) {
            this.#avatarRevByChat.set(chatId, v);
          }
        }
      }
      if (raw.avatarGroupPhotoRevByChat && typeof raw.avatarGroupPhotoRevByChat === "object") {
        for (const [k, v] of Object.entries(raw.avatarGroupPhotoRevByChat)) {
          const chatId = Number(k);
          if (Number.isInteger(chatId) && Number.isInteger(v) && v > 0) {
            this.#avatarGroupPhotoRevByChat.set(chatId, v);
          }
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
      const avatarRevByChat: Record<string, number> = {};
      for (const [chatId, rev] of this.#avatarRevByChat) {
        avatarRevByChat[String(chatId)] = rev;
      }
      const avatarGroupPhotoRevByChat: Record<string, number> = {};
      for (const [chatId, rev] of this.#avatarGroupPhotoRevByChat) {
        avatarGroupPhotoRevByChat[String(chatId)] = rev;
      }
      const chatGuests: Record<string, string[]> = {};
      for (const [cid, set] of this.#chatGuests) {
        chatGuests[String(cid)] = Array.from(set);
      }
      const ignoredGuests: Record<string, string[]> = {};
      for (const [cid, set] of this.#ignoredGuests) {
        ignoredGuests[String(cid)] = Array.from(set);
      }
      const tmp = `${this.#anchorStatePath}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify(
          {
            accountId: this.#accountId,
            anchors,
            avatarSentChats: Array.from(this.#avatarSentChats),
            avatarRevByChat,
            avatarGroupPhotoRevByChat,
            revokedChats: Array.from(this.#revokedChats),
            nativeRevokedChats: Array.from(this.#nativeRevokedChats),
            globalGuests: Array.from(this.#globalGuests),
            chatGuests,
            ignoredGuests,
          },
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
    this.#accountId = await ensureDeltaChatAccount(this.#dc.rpc, this.#config);
  }

  async getInviteQr(): Promise<string> {
    return this.#dc.rpc.getChatSecurejoinQrCode(this.#accountId, null);
  }

  async getDisplayName(): Promise<string | null> {
    return this.#dc.rpc.getConfig(this.#accountId, "displayname");
  }

  async setDisplayName(name: string): Promise<void> {
    if (!this.#accountId) return;
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Display name cannot be empty");
    }
    await this.#dc.rpc.setConfig(this.#accountId, "displayname", trimmed);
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
    events.on("MsgsChanged", (ev) => {
      void this.#handleMsgsChanged(ev.chatId, ev.msgId, handlers);
    });
    events.on("ChatModified", (ev) => {
      void this.#recheckChatMembership(ev.chatId, handlers);
    });
    events.on("WebxdcStatusUpdate", (ev) => {
      this.#enqueueWebxdcEvent(ev.msgId, ev.statusUpdateSerial, handlers);
    });
    events.on("WebxdcRealtimeData", (ev) => {
      const bytes = new Uint8Array(ev.data);
      for (const [chatId, anchorMsgId] of this.#realtimeAnchorByChat) {
        if (anchorMsgId === ev.msgId) {
          this.#peerCapabilities.ingestRealtimeFrame(chatId, bytes);
          break;
        }
      }
      if (!handlers.onWebxdcRealtimeData) return;
      void handlers.onWebxdcRealtimeData(ev.msgId, bytes).catch(() => {});
    });
    events.on("WebxdcRealtimeAdvertisementReceived", (ev) => {
      const taskFrame = this.#lastTaskTickFrameByMsgId.get(ev.msgId);
      if (taskFrame) {
        void (async () => {
          try {
            const msg = await this.#dc.rpc.getMessage(this.#accountId, ev.msgId);
            if (this.#revokedChats.has(msg.chatId)) return;
            await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, ev.msgId, Array.from(taskFrame));
          } catch {
            // Ignore realtime advertisement errors.
          }
        })();
      }
      for (const [chatId, anchorMsgId] of this.#realtimeAnchorByChat) {
        if (anchorMsgId !== ev.msgId || this.#revokedChats.has(chatId)) continue;
        const active = this.#activePresenceByChat.get(chatId);
        if (active && this.#presenceGenByChat.get(chatId) === active.gen) {
          this.#scheduleRetransmitBurst(chatId, active.frame, active.gen, true);
        }
      }
    });

    await this.#dc.rpc.startIo(this.#accountId);
    this.#loadPersistedAnchors();
    void this.#warmUpPersistedAnchors();
    void this.#autoPublishUpdatedAvatarPacks();

    // Re-read status updates for all open cards BEFORE processing fresh text messages
    // and before resuming pi-durable, so offline answers are not cancelled by later texts.
    // Only accept WebXDC updates from 1:1 DMs or strictly 2-member owner-only groups.
    for (const card of openCards) {
      const auth = await this.#authorizeChat(card.chatId);
      if (!this.#supportsNativeBotUi(auth, card.chatId)) continue;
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

    // Process any fresh messages that arrived while the bot was offline (oldest first).
    const freshIds = [...(await this.#dc.rpc.getFreshMsgs(this.#accountId))].reverse();
    for (const msgId of freshIds) {
      try {
        const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
        await this.#enqueueForChat(msg.chatId, () => this.#handleIncomingMsg(msg, handlers));
      } catch {
        // Ignore messages deleted before catch-up read.
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const [chatId, gen] of this.#presenceGenByChat.entries()) {
      this.#presenceGenByChat.set(chatId, gen + 1);
    }
    this.#activePresenceByChat.clear();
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
    await this.#assertSendable(chatId);
    if (!existsSync(filePath)) throw new Error(`GIF file not found: ${filePath}`);
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text: caption?.trim() ? caption.trim() : null,
      viewtype: "Gif",
      file: filePath,
    });
  }

  async sendVoice(chatId: number, filePath: string, caption?: string): Promise<number> {
    await this.#assertSendable(chatId);
    if (!existsSync(filePath)) throw new Error(`Voice file not found: ${filePath}`);
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text: caption?.trim() ? caption.trim() : null,
      viewtype: "Voice",
      file: filePath,
    });
  }

  async sendFile(chatId: number, filePath: string, opts?: SendFileOptions): Promise<number> {
    await this.#assertSendable(chatId);
    if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error(`Path is not a regular file: ${filePath}`);
    const viewtype = opts?.viewtype ?? inferOutgoingViewtype(filePath, opts?.filename);
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text: opts?.caption?.trim() ? opts.caption.trim() : null,
      viewtype,
      file: filePath,
      filename: opts?.filename?.trim() ? opts.filename.trim() : null,
    });
  }

  async sendReaction(msgId: number, emoji: string): Promise<number> {
    const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
    await this.#assertSendable(msg.chatId);
    const clean = emoji.trim();
    return this.#dc.rpc.sendReaction(this.#accountId, msgId, clean ? [clean] : []);
  }

  async sendText(chatId: number, text: string): Promise<number> {
    await this.#assertSendable(chatId);
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      text,
    });
  }

  async createTopicChat(
    name: string,
    ownerAddr: string,
    imagePath?: string,
    ownerContactId?: number,
  ): Promise<number> {
    const normalized = ownerAddr.trim().toLowerCase();
    if (!this.#config.allowedContacts.has(normalized)) {
      throw new Error(`Owner address "${ownerAddr}" is not in ALLOWED_CONTACTS`);
    }
    const cleanName = name.trim();
    if (!cleanName) {
      throw new Error("Topic chat name cannot be empty");
    }
    const contactId =
      ownerContactId !== undefined && Number.isInteger(ownerContactId) && ownerContactId > 0
        ? ownerContactId
        : await this.#dc.rpc.lookupContactIdByAddr(this.#accountId, normalized);
    if (contactId === null || contactId === undefined) {
      throw new Error(`Owner contact "${normalized}" is not known yet`);
    }
    // `protect` is deprecated in chatmail/core; pass false.
    const chatId = await this.#dc.rpc.createGroupChat(this.#accountId, cleanName, false);
    await this.#dc.rpc.addContactToChat(this.#accountId, chatId, contactId);
    if (imagePath && existsSync(imagePath)) {
      await this.#dc.rpc.setChatProfileImage(this.#accountId, chatId, imagePath);
    }
    return chatId;
  }

  async renameChat(chatId: number, name: string): Promise<void> {
    await this.#assertSendable(chatId);
    const cleanName = name.trim();
    if (!cleanName) throw new Error("Chat name cannot be empty");
    await this.#dc.rpc.setChatName(this.#accountId, chatId, cleanName);
  }

  async setChatImage(chatId: number, imagePath: string): Promise<void> {
    const auth = await this.#assertSendable(chatId);
    if (auth.kind !== "topic") {
      throw new Error("Group profile image can only be set on a topic group chat");
    }
    const clean = imagePath.trim();
    if (!clean || !existsSync(clean) || !statSync(clean).isFile()) {
      throw new Error(`Image file not found: ${imagePath}`);
    }
    await this.#dc.rpc.setChatProfileImage(this.#accountId, chatId, clean);
    // Preserve an explicitly customized static group photo across restarts by marking the current pack rev as synced.
    const currentPackRev = this.#avatarRevByChat.get(chatId);
    if (currentPackRev !== undefined) {
      this.#avatarGroupPhotoRevByChat.set(chatId, currentPackRev);
      this.#persistAnchors();
    }
  }

  async archiveChat(chatId: number, archived: boolean): Promise<void> {
    await this.#dc.rpc.setChatVisibility(this.#accountId, chatId, archived ? "Archived" : "Normal");
  }

  async getChatOwnerAddr(chatId: number): Promise<string | null> {
    const auth = await this.#authorizeChat(chatId);
    return auth?.addr ?? null;
  }

  async getChatOwnerContactId(chatId: number): Promise<number | null> {
    const auth = await this.#authorizeChat(chatId);
    return auth?.contactId ?? null;
  }

  async getChatName(chatId: number): Promise<string | null> {
    try {
      const chat = await this.#dc.rpc.getBasicChatInfo(this.#accountId, chatId);
      return chat.name?.trim() || null;
    } catch {
      return null;
    }
  }

  #supportsNativeBotUi(auth: AuthorizedChatInfo | null, chatId?: number): boolean {
    if (!auth) return false;
    if (auth.kind === "single") return true;
    if (chatId !== undefined && this.#nativeRevokedChats.has(chatId)) return false;
    const isStrictTwoMember =
      auth.ownerContactIds.length === 1 &&
      auth.approvedGuestContactIds.length === 0 &&
      auth.pendingGuestContactIds.length === 0;
    if (!isStrictTwoMember && chatId !== undefined) {
      // Irreversibly revoke native/subbot trust once a 3rd member is observed in this group.
      if (!this.#nativeRevokedChats.has(chatId)) {
        this.#nativeRevokedChats.add(chatId);
        this.#stopPresenceTimers(chatId);
        this.#persistAnchors();
      }
    }
    return isStrictTwoMember;
  }

  async isNativeBotUiChat(chatId: number): Promise<boolean> {
    const auth = this.#knownAuthorizedChats.get(chatId) ?? (await this.#authorizeChat(chatId));
    return this.#supportsNativeBotUi(auth, chatId);
  }

  async approveGroupGuest(
    chatId: number,
    guestAddr: string,
    scope: "chat" | "global",
  ): Promise<void> {
    const norm = guestAddr.trim().toLowerCase();
    if (!norm) return;
    if (scope === "global") {
      this.#globalGuests.add(norm);
    } else {
      let set = this.#chatGuests.get(chatId);
      if (!set) {
        set = new Set();
        this.#chatGuests.set(chatId, set);
      }
      set.add(norm);
    }
    this.#ignoredGuests.get(chatId)?.delete(norm);
    this.#promptedGuests.delete(`${chatId}:${norm}`);
    this.#revokedChats.delete(chatId);
    this.#persistAnchors();
  }

  async ignoreGroupGuest(chatId: number, guestAddr: string): Promise<void> {
    const norm = guestAddr.trim().toLowerCase();
    if (!norm) return;
    let set = this.#ignoredGuests.get(chatId);
    if (!set) {
      set = new Set();
      this.#ignoredGuests.set(chatId, set);
    }
    set.add(norm);
    this.#chatGuests.get(chatId)?.delete(norm);
    this.#promptedGuests.delete(`${chatId}:${norm}`);
    this.#persistAnchors();
  }

  #approvedGuestsForChat(chatId: number): ReadonlySet<string> {
    const perChat = this.#chatGuests.get(chatId);
    if (!perChat || perChat.size === 0) return this.#globalGuests;
    const merged = new Set<string>(this.#globalGuests);
    for (const addr of perChat) merged.add(addr);
    return merged;
  }

  async #sendBundledCard(
    chatId: number,
    file: string,
    filename: string,
    envelope: { payload: unknown; summary: string },
  ): Promise<number> {
    await this.#assertSendable(chatId);
    const serializedUpdate = JSON.stringify(envelope);
    const payloadJson = JSON.stringify(envelope.payload);
    return sendBundledWebxdcCard(this.#dc.rpc, {
      accountId: this.#accountId,
      chatId,
      file,
      filename,
      serializedUpdate,
      summary: envelope.summary,
      draftQueues: this.#draftSendQueues,
      onDraftId: (draftId) => {
        const key = `${draftId}:${payloadJson}`;
        this.#selfUpdatePayloads.set(key, (this.#selfUpdatePayloads.get(key) ?? 0) + 1);
      },
      onDraftAborted: (draftId) => {
        const key = `${draftId}:${payloadJson}`;
        const count = this.#selfUpdatePayloads.get(key) ?? 0;
        if (count <= 1) {
          this.#selfUpdatePayloads.delete(key);
        } else {
          this.#selfUpdatePayloads.set(key, count - 1);
        }
      },
    });
  }

  async sendAskCard(
    chatId: number,
    cardId: string,
    openSnapshot: AskSnapshot,
  ): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const filename = `${safeId}.ask.xdc`;
    const xdcPath = join(this.#xdcDir, filename);
    writeFileSync(xdcPath, getAskXdcBuffer());

    const envelope = buildStatusUpdateEnvelope(openSnapshot, { isOpening: true });
    return this.#sendBundledCard(chatId, xdcPath, filename, envelope);
  }

  async sendAskUpdate(
    chatId: number,
    msgId: number,
    snapshot: AskSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    await this.#assertSendable(chatId);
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

  async sendSecretCard(
    chatId: number,
    cardId: string,
    openSnapshot: SecretSnapshot,
  ): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const filename = `${safeId}.secret.xdc`;
    const xdcPath = join(this.#xdcDir, filename);
    writeFileSync(xdcPath, getSecretXdcBuffer());

    const envelope = buildSecretEnvelope(openSnapshot, { isOpening: true });
    return this.#sendBundledCard(chatId, xdcPath, filename, envelope);
  }

  async sendSecretUpdate(
    chatId: number,
    msgId: number,
    snapshot: SecretSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    await this.#assertSendable(chatId);
    const envelope = buildSecretEnvelope(snapshot, { isOpening });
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

  async sendFormCard(
    chatId: number,
    cardId: string,
    openSnapshot: FormSnapshot,
  ): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const filename = `${safeId}.form.xdc`;
    const xdcPath = join(this.#xdcDir, filename);
    writeFileSync(xdcPath, getFormXdcBuffer());

    const envelope = buildFormEnvelope(openSnapshot, { isOpening: true });
    return this.#sendBundledCard(chatId, xdcPath, filename, envelope);
  }

  async sendFormUpdate(
    chatId: number,
    msgId: number,
    snapshot: FormSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    await this.#assertSendable(chatId);
    const envelope = buildFormEnvelope(snapshot, { isOpening });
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
    const filename = "settings.config.xdc";
    const xdcPath = join(this.#xdcDir, filename);
    writeFileSync(xdcPath, getBotConfigXdcBuffer());

    const envelope = buildBotConfigEnvelope(snapshot, { isOpening: true, silent: true });
    return this.#sendBundledCard(chatId, xdcPath, filename, envelope);
  }

  async sendBotConfigUpdate(
    chatId: number,
    msgId: number,
    snapshot: BotConfigSnapshot,
    isOpening = false,
  ): Promise<void> {
    await this.#assertSendable(chatId);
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

  async sendAssistantTaskCard(
    chatId: number,
    taskId: string,
    snapshot: AssistantTaskSnapshot,
  ): Promise<number> {
    const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const filename = `${safeId}.task.xdc`;
    const xdcPath = join(this.#xdcDir, filename);
    writeFileSync(xdcPath, getAssistantTaskXdcBuffer());

    const envelope = buildAssistantTaskEnvelope(snapshot, { isOpening: true });
    return this.#sendBundledCard(chatId, xdcPath, filename, envelope);
  }

  async sendAssistantTaskUpdate(
    chatId: number,
    msgId: number,
    snapshot: AssistantTaskSnapshot,
    isOpening = false,
  ): Promise<void> {
    await this.#assertSendable(chatId);
    if (snapshot.state === "done" || snapshot.state === "stopped" || snapshot.state === "failed") {
      this.#lastTaskTickFrameByMsgId.delete(msgId);
      this.#advertisedTaskMsgIds.delete(msgId);
    }
    const envelope = buildAssistantTaskEnvelope(snapshot, { isOpening });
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

  async sendAssistantTaskTick(chatId: number, msgId: number, tick: AssistantTaskTick): Promise<void> {
    if (this.#revokedChats.has(chatId)) return;
    try {
      const frame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, tick);
      this.#lastTaskTickFrameByMsgId.set(msgId, frame);
      if (this.#lastTaskTickFrameByMsgId.size > 32) {
        const oldest = this.#lastTaskTickFrameByMsgId.keys().next().value;
        if (oldest !== undefined) this.#lastTaskTickFrameByMsgId.delete(oldest);
      }
      if (!this.#advertisedTaskMsgIds.has(msgId)) {
        await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, msgId);
        this.#advertisedTaskMsgIds.add(msgId);
      }
      await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, msgId, Array.from(frame));
    } catch {
      // Best-effort ephemeral tick; persisted card snapshot stays intact.
    }
  }

  #resolveAvatarPack(): { path: string; rev: number } | undefined {
    if (this.#resolvedAvatarPack !== undefined) {
      return this.#resolvedAvatarPack ?? undefined;
    }
    const candidates = [this.#config.avatarPackPath, this.#cachedAvatarPackPath].filter(
      (p): p is string => Boolean(p && existsSync(p)),
    );
    let best: { path: string; rev: number } | undefined;
    for (const candidate of candidates) {
      const validated = validateBotAvatarXdcFile(candidate);
      if (!validated.ok) continue;
      if (!best || validated.rev > best.rev) {
        best = { path: candidate, rev: validated.rev };
      }
    }
    this.#resolvedAvatarPack = best ?? null;
    return best;
  }

  #resolveAvatarPackPath(): string | undefined {
    return this.#resolveAvatarPack()?.path;
  }

  async #autoPublishUpdatedAvatarPacks(): Promise<void> {
    const pack = this.#resolveAvatarPack();
    const chatIds = new Set<number>([...this.#realtimeAnchorByChat.keys(), ...this.#avatarSentChats]);
    for (const chatId of chatIds) {
      await this.#enqueueForChat(chatId, async () => {
        try {
          const auth = await this.#authorizeChat(chatId);
          if (!auth) return;
          if (auth.kind === "single") {
            if (!pack) return;
            const sentRev = this.#avatarRevByChat.get(chatId) ?? 0;
            if (pack.rev <= sentRev) return;
            const msgId = await this.sendBotAvatarPack(chatId, pack.path);
            if (msgId !== null) {
              console.log(`[bot-avatar] auto-published rev ${pack.rev} to chat ${chatId} (msg ${msgId})`);
            }
            return;
          }
          // Subbot / topic group: backfill the Delta Chat group photo once per pack rev if it has not been synced yet.
          if (auth.kind === "topic" && this.#supportsNativeBotUi(auth, chatId)) {
            const perChatPath = this.#perChatAvatarPackPath(chatId);
            if (!existsSync(perChatPath)) return;
            const validated = validateBotAvatarXdcFile(perChatPath);
            if (!validated.ok) return;
            const syncedGroupRev = this.#avatarGroupPhotoRevByChat.get(chatId) ?? 0;
            if (validated.rev <= syncedGroupRev) return;
            const selfFilename = validated.flatFilename ?? validated.posterFilename;
            const selfBytes = validated.flatBytes ?? validated.posterBytes;
            const ext = extname(selfFilename) || ".png";
            const groupAvatarPath = join(this.#xdcDir, `bot-avatar-chat-${chatId}${ext}`);
            writeFileSync(groupAvatarPath, selfBytes);
            await this.#dc.rpc.setChatProfileImage(this.#accountId, chatId, groupAvatarPath);
            this.#avatarGroupPhotoRevByChat.set(chatId, validated.rev);
            this.#persistAnchors();
            console.log(`[bot-avatar] synced missing group photo for subbot chat ${chatId} from rev ${validated.rev}`);
          }
        } catch (err) {
          console.error(`[bot-avatar] auto-publish failed for chat ${chatId}:`, err);
        }
      });
    }
  }

  #perChatAvatarPackPath(chatId: number): string {
    return join(this.#xdcDir, `bot-avatar-chat-${chatId}.avatar.xdc`);
  }

  async sendBotAvatarPack(
    chatId: number,
    filePath: string,
    opts?: { readonly skipGroupImageIfSameRev?: boolean },
  ): Promise<number | null> {
    const auth = await this.#assertSendable(chatId);
    if (!this.#supportsNativeBotUi(auth, chatId)) return null;
    const validated = validateBotAvatarXdcFile(filePath);
    if (!validated.ok) return null;
    const previousRev = this.#avatarRevByChat.get(chatId) ?? 0;
    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      ...this.#emptyMessageData(),
      file: filePath,
      filename: validated.filename,
    });
    if (auth.kind === "single") {
      // Cache the last published pack under data/ so anchor recovery (/sync) can re-send dynamic packs in 1:1 DMs.
      try {
        if (resolve(filePath) !== resolve(this.#cachedAvatarPackPath)) {
          const tmp = `${this.#cachedAvatarPackPath}.tmp`;
          copyFileSync(filePath, tmp);
          renameSync(tmp, this.#cachedAvatarPackPath);
        }
        this.#resolvedAvatarPack = undefined;
      } catch {
        // Best-effort avatar pack caching.
      }
      // Keep the bot's Delta Chat profile photo in sync with `flat` when present (otherwise `poster`) so fallback clients look clean.
      try {
        const selfFilename = validated.flatFilename ?? validated.posterFilename;
        const selfBytes = validated.flatBytes ?? validated.posterBytes;
        const ext = extname(selfFilename) || ".png";
        const avatarPath = join(this.#xdcDir, `bot-avatar-self${ext}`);
        writeFileSync(avatarPath, selfBytes);
        await this.#dc.rpc.setConfig(this.#accountId, "selfavatar", avatarPath);
      } catch {
        // Best-effort profile photo sync.
      }
    } else {
      // Subbot / topic group: cache per-chat only and update the group photo, never touching global `selfavatar`.
      try {
        const perChatPath = this.#perChatAvatarPackPath(chatId);
        if (resolve(filePath) !== resolve(perChatPath)) {
          const tmp = `${perChatPath}.tmp`;
          copyFileSync(filePath, tmp);
          renameSync(tmp, perChatPath);
        }
      } catch {
        // Best-effort per-chat avatar pack caching.
      }
      const syncedGroupRev = this.#avatarGroupPhotoRevByChat.get(chatId) ?? 0;
      const shouldSyncGroupImage =
        !opts?.skipGroupImageIfSameRev || validated.rev > previousRev || validated.rev > syncedGroupRev;
      if (shouldSyncGroupImage) {
        try {
          const selfFilename = validated.flatFilename ?? validated.posterFilename;
          const selfBytes = validated.flatBytes ?? validated.posterBytes;
          const ext = extname(selfFilename) || ".png";
          const groupAvatarPath = join(this.#xdcDir, `bot-avatar-chat-${chatId}${ext}`);
          writeFileSync(groupAvatarPath, selfBytes);
          await this.#dc.rpc.setChatProfileImage(this.#accountId, chatId, groupAvatarPath);
          this.#avatarGroupPhotoRevByChat.set(chatId, validated.rev);
        } catch {
          // Best-effort group profile photo sync; leave synced rev unrecorded so the next startup or /sync retries.
        }
      }
    }
    // Keep the dedicated 3 KB `.presence.xdc` anchor separate from `.avatar.xdc` (large packs > 140 KB split into two topics).
    this.#avatarSentChats.add(chatId);
    this.#avatarRevByChat.set(chatId, validated.rev);
    this.#persistAnchors();
    return msgId;
  }

  /**
   * Rotates the chat's `.presence.xdc` anchor to a brand-new message (switching the active
   * Iroh realtime channel to it) and re-publishes `.avatar.xdc` when a pack is available.
   */
  async republishAnchors(chatId: number): Promise<{ presenceMsgId: number; avatarMsgId: number | null }> {
    const auth = await this.#assertSendable(chatId);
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
      this.#lastAdvertisedAtByMsgId.delete(oldAnchor);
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
      this.#lastAdvertisedAtByMsgId.set(presenceMsgId, Date.now());
    } catch {
      // Normal sendPresence path will retry advertisement/data.
    }

    let avatarMsgId: number | null = null;
    const perChatPath = this.#perChatAvatarPackPath(chatId);
    const avatarPackPath =
      auth.kind === "single"
        ? this.#resolveAvatarPackPath()
        : existsSync(perChatPath)
          ? perChatPath
          : undefined;
    if (avatarPackPath) {
      avatarMsgId = await this.sendBotAvatarPack(chatId, avatarPackPath, { skipGroupImageIfSameRev: true });
    } else {
      this.#avatarSentChats.delete(chatId);
      this.#persistAnchors();
    }

    return { presenceMsgId, avatarMsgId };
  }

  async #ensureRealtimeAnchor(chatId: number): Promise<number> {
    const existing = this.#realtimeAnchorByChat.get(chatId);
    if (existing !== undefined) return existing;
    await this.#assertSendable(chatId);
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
        if (!(await this.#authorizeChat(chatId))) continue;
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
        this.#lastAdvertisedAtByMsgId.set(msgId, Date.now());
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

  async #sendRawFrame(
    chatId: number,
    frame: Uint8Array,
    gen: number,
    allowReadvertise = false,
  ): Promise<void> {
    if (this.#presenceGenByChat.get(chatId) !== gen) return;
    try {
      const msgId = await this.#ensureRealtimeAnchor(chatId);
      if (this.#presenceGenByChat.get(chatId) !== gen) return;
      const neverAdvertised = !this.#lastAdvertisedAtByMsgId.has(msgId);
      if (neverAdvertised || (allowReadvertise && this.#needsRealtimeAdvertise(msgId))) {
        await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, msgId);
        if (this.#presenceGenByChat.get(chatId) !== gen) return;
        this.#lastAdvertisedAtByMsgId.set(msgId, Date.now());
      }
      await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, msgId, Array.from(frame));
      if (this.#presenceGenByChat.get(chatId) === gen) {
        this.#lastPresenceByChat.set(chatId, Date.now());
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const oldAnchor = this.#realtimeAnchorByChat.get(chatId);
      if (oldAnchor !== undefined) {
        this.#lastAdvertisedAtByMsgId.delete(oldAnchor);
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

    if (this.#closed) return;
    // Publish presence in 1:1 DMs and strictly 2-member bot topic groups (matching Digues).
    const known = this.#knownAuthorizedChats.get(chatId) ?? (await this.#authorizeChat(chatId));
    if (this.#closed || !this.#supportsNativeBotUi(known)) return;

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

    const wasIdle = !this.#activePresenceByChat.has(chatId);
    const frame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.event);
    if (isTerminal) {
      this.#activePresenceByChat.delete(chatId);
      await this.#sendRawFrame(chatId, frame, gen, false);
      if (
        !this.#closed &&
        built.event.kind === "idle" &&
        this.#presenceGenByChat.get(chatId) === gen
      ) {
        const timer = setTimeout(() => {
          if (this.#burstTimers.get(chatId)?.[0] === timer) {
            this.#burstTimers.delete(chatId);
          }
          if (this.#closed || this.#presenceGenByChat.get(chatId) !== gen) return;
          void this.#sendRawFrame(chatId, frame, gen, false);
        }, 500);
        timer.unref();
        this.#burstTimers.set(chatId, [timer]);
      }
      return;
    }

    this.#activePresenceByChat.set(chatId, { gen, frame, event: built.event });
    await this.#sendRawFrame(chatId, frame, gen, wasIdle);
    if (this.#closed || this.#presenceGenByChat.get(chatId) !== gen) return;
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

  async #authorizeChat(
    chatId: number,
    senderContactId?: number,
  ): Promise<AuthorizedChatInfo | null> {
    if (senderContactId === C.DC_CONTACT_ID_SELF) return null;
    if (this.#revokedChats.has(chatId)) return null;
    let chat: T.FullChat;
    try {
      chat = await this.#dc.rpc.getFullChatById(this.#accountId, chatId);
    } catch {
      return null;
    }

    const idsToResolve = new Set<number>();
    for (const id of chat.contactIds) {
      if (id !== C.DC_CONTACT_ID_SELF) idsToResolve.add(id);
    }
    for (const id of chat.pastContactIds ?? []) {
      if (id !== C.DC_CONTACT_ID_SELF) idsToResolve.add(id);
    }

    const addrMap = new Map<number, string>();
    for (const id of idsToResolve) {
      try {
        const contact = await this.#dc.rpc.getContact(this.#accountId, id);
        addrMap.set(id, contact.address);
      } catch {
        // Leave unresolved; evaluateChatMembership treats missing addresses as unauthorized.
      }
    }

    const result = evaluateChatMembership(
      chat,
      (id) => addrMap.get(id),
      this.#config.allowedContacts,
      this.#approvedGuestsForChat(chatId),
    );
    if (!result) return null;
    if (senderContactId !== undefined) {
      const isOwner = result.ownerContactIds.includes(senderContactId);
      const isGuest = result.approvedGuestContactIds.includes(senderContactId);
      if (!isOwner && !isGuest) return null;
    }
    this.#knownAuthorizedChats.set(chatId, result);
    return result;
  }

  async #notifyPendingGuests(
    chatId: number,
    chatName: string,
    pendingIds: readonly number[],
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    if (!handlers.onPendingGroupGuest || pendingIds.length === 0) return;
    const ignored = this.#ignoredGuests.get(chatId);
    for (const contactId of pendingIds) {
      let addr = "";
      let displayName = "";
      try {
        const contact = await this.#dc.rpc.getContact(this.#accountId, contactId);
        addr = contact.address.trim().toLowerCase();
        displayName = contact.displayName?.trim() || addr;
      } catch {
        continue;
      }
      if (!addr || ignored?.has(addr)) continue;
      const key = `${chatId}:${addr}`;
      if (this.#promptedGuests.has(key)) continue;
      this.#promptedGuests.add(key);
      try {
        const sent = await handlers.onPendingGroupGuest({
          chatId,
          chatName: chatName || `Canal #${chatId}`,
          guestContactId: contactId,
          guestAddr: addr,
          guestName: displayName,
        });
        if (sent === false) {
          this.#promptedGuests.delete(key);
        }
      } catch {
        this.#promptedGuests.delete(key);
      }
    }
  }

  async #assertSendable(chatId: number): Promise<AuthorizedChatInfo> {
    const auth = await this.#authorizeChat(chatId);
    if (!auth) {
      throw new UnauthorizedChatError(chatId);
    }
    return auth;
  }

  async #recheckChatMembership(chatId: number, handlers: DeltaChatHandlers): Promise<void> {
    if (chatId <= 0) return;
    const prev = this.#knownAuthorizedChats.get(chatId);
    if (!prev || this.#revokedChats.has(chatId)) return;

    // Distinguish transient RPC errors from genuine membership violations so we never
    // permanently lock out a valid chat (or the primary DM) on a momentary RPC glitch.
    let chat: T.FullChat;
    try {
      chat = await this.#dc.rpc.getFullChatById(this.#accountId, chatId);
    } catch {
      return;
    }

    const idsToResolve = new Set<number>();
    for (const id of chat.contactIds) {
      if (id !== C.DC_CONTACT_ID_SELF) idsToResolve.add(id);
    }
    for (const id of chat.pastContactIds ?? []) {
      if (id !== C.DC_CONTACT_ID_SELF) idsToResolve.add(id);
    }

    const addrMap = new Map<number, string>();
    for (const id of idsToResolve) {
      try {
        const contact = await this.#dc.rpc.getContact(this.#accountId, id);
        addrMap.set(id, contact.address);
      } catch {
        // Transient contact lookup failure: bail without falsely quarantining.
        return;
      }
    }

    const current = evaluateChatMembership(
      chat,
      (id) => addrMap.get(id),
      this.#config.allowedContacts,
      this.#approvedGuestsForChat(chatId),
    );
    if (current) {
      this.#knownAuthorizedChats.set(chatId, current);
      if (current.pendingGuestContactIds.length > 0) {
        await this.#notifyPendingGuests(chatId, current.chatName, current.pendingGuestContactIds, handlers);
      }
      return;
    }

    // Owner or bot left the group; stop responding there.
    this.#knownAuthorizedChats.delete(chatId);
    this.#stopPresenceTimers(chatId);
    this.#activePresenceByChat.delete(chatId);
    const oldAnchor = this.#realtimeAnchorByChat.get(chatId);
    if (oldAnchor !== undefined) {
      this.#lastAdvertisedAtByMsgId.delete(oldAnchor);
      this.#realtimeAnchorByChat.delete(chatId);
    }
    this.#persistAnchors();
    if (handlers.onChatRevoked) {
      await handlers.onChatRevoked(chatId, prev.chatName || undefined, "left").catch(() => {});
    }
  }

  #enqueueForChat(chatId: number, work: () => Promise<void>): Promise<void> {
    const prev = this.#chatQueue.get(chatId) ?? Promise.resolve();
    const next = prev
      .then(work)
      .catch(() => {})
      .finally(() => {
        if (this.#chatQueue.get(chatId) === next) {
          this.#chatQueue.delete(chatId);
        }
      });
    this.#chatQueue.set(chatId, next);
    return next;
  }

  #rememberProcessedMsg(msgId: number): boolean {
    if (this.#processedMsgIds.has(msgId)) return false;
    this.#processedMsgIds.add(msgId);
    if (this.#processedMsgIds.size > 2000) {
      const oldest = this.#processedMsgIds.values().next().value;
      if (oldest !== undefined) this.#processedMsgIds.delete(oldest);
    }
    return true;
  }

  async #handleMsgsChanged(
    chatId: number,
    msgId: number,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    if (this.#pendingDownloadMsgs.size === 0) return;
    const now = Date.now();
    // Expire stale downloads (> 5 min) so a stuck transfer never loops forever.
    for (const [id, startedAt] of this.#pendingDownloadMsgs) {
      if (now - startedAt > 5 * 60_000) {
        this.#pendingDownloadMsgs.delete(id);
      }
    }
    if (this.#pendingDownloadMsgs.size === 0) return;

    let shouldScanFresh = false;
    if (msgId > 0 && this.#pendingDownloadMsgs.has(msgId)) {
      try {
        const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
        if (msg.downloadState !== "Available" && msg.downloadState !== "InProgress") {
          await this.#enqueueForChat(msg.chatId, () => this.#handleIncomingMsg(msg, handlers));
        }
        return;
      } catch {
        // Original pre-message was replaced by downloaded message(s).
        this.#pendingDownloadMsgs.delete(msgId);
        shouldScanFresh = true;
      }
    } else {
      const pendingSnapshot = Array.from(this.#pendingDownloadMsgs.keys());
      for (const pendingId of pendingSnapshot) {
        try {
          const msg = await this.#dc.rpc.getMessage(this.#accountId, pendingId);
          if (msg.downloadState !== "Available" && msg.downloadState !== "InProgress") {
            await this.#enqueueForChat(msg.chatId, () => this.#handleIncomingMsg(msg, handlers));
          }
        } catch {
          this.#pendingDownloadMsgs.delete(pendingId);
          shouldScanFresh = true;
        }
      }
    }

    if (!shouldScanFresh) return;
    try {
      const freshIds = [...(await this.#dc.rpc.getFreshMsgs(this.#accountId))].reverse();
      for (const freshId of freshIds) {
        if (this.#processedMsgIds.has(freshId) || this.#pendingDownloadMsgs.has(freshId)) continue;
        try {
          const msg = await this.#dc.rpc.getMessage(this.#accountId, freshId);
          if (chatId > 0 && msg.chatId !== chatId) continue;
          await this.#enqueueForChat(msg.chatId, () => this.#handleIncomingMsg(msg, handlers));
        } catch {
          // Ignore deleted or unreadable fresh messages.
        }
      }
    } catch {
      // Ignore catch-up errors on MsgsChanged.
    }
  }

  async #handleIncomingMsgId(
    chatId: number,
    msgId: number,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    try {
      const msg = await this.#dc.rpc.getMessage(this.#accountId, msgId);
      if (chatId > 0 && msg.chatId !== chatId) return;
      await this.#enqueueForChat(msg.chatId, () => this.#handleIncomingMsg(msg, handlers));
    } catch {
      // Ignore unreadable message events.
    }
  }

  async #handleIncomingMsg(
    msg: T.Message,
    handlers: DeltaChatHandlers,
  ): Promise<void> {
    if (msg.isInfo || msg.fromId === C.DC_CONTACT_ID_SELF) return;
    const chatAuth = await this.#authorizeChat(msg.chatId);
    if (!chatAuth) return;
    if (chatAuth.pendingGuestContactIds.length > 0) {
      await this.#notifyPendingGuests(msg.chatId, chatAuth.chatName, chatAuth.pendingGuestContactIds, handlers);
    }
    const isOwner = chatAuth.ownerContactIds.includes(msg.fromId);
    const isApprovedGuest = chatAuth.approvedGuestContactIds.includes(msg.fromId);
    if (!isOwner && !isApprovedGuest) {
      // Mark pending/ignored guest messages as seen so they don't replay on restart after later approval.
      await this.#dc.rpc.markseenMsgs(this.#accountId, [msg.id]).catch(() => {});
      return;
    }
    let senderAddr = chatAuth.addr;
    if (!isOwner) {
      try {
        const c = await this.#dc.rpc.getContact(this.#accountId, msg.fromId);
        senderAddr = c.address.trim().toLowerCase();
      } catch {
        return;
      }
    }
    const senderRole: "owner" | "guest" = isOwner ? "owner" : "guest";
    const auth = chatAuth;

    // Webxdc apps (ask cards, presence, config) have their own status-update protocol.
    if (msg.viewType === "Webxdc") return;

    const text = msg.text.trim();
    const isMediaView =
      msg.viewType === "Image" ||
      msg.viewType === "Gif" ||
      msg.viewType === "Sticker" ||
      msg.viewType === "Audio" ||
      msg.viewType === "Voice" ||
      msg.viewType === "Video" ||
      msg.viewType === "File" ||
      msg.viewType === "Vcard";
    const hasMedia = isMediaView || Boolean(msg.file);

    if (msg.downloadState === "Available") {
      if (!this.#pendingDownloadMsgs.has(msg.id)) {
        this.#pendingDownloadMsgs.set(msg.id, Date.now());
        void this.sendPresence(msg.chatId, "working", "Downloading…", 10000).catch(() => {});
        try {
          await this.#dc.rpc.downloadFullMessage(this.#accountId, msg.id);
        } catch {
          this.#pendingDownloadMsgs.delete(msg.id);
        }
      }
      return;
    }
    if (msg.downloadState === "InProgress") {
      if (!this.#pendingDownloadMsgs.has(msg.id)) {
        this.#pendingDownloadMsgs.set(msg.id, Date.now());
      }
      return;
    }
    this.#pendingDownloadMsgs.delete(msg.id);

    const hasVcard = Boolean(msg.vcardContact);
    if (!text && !hasMedia && !msg.hasLocation && !hasVcard) return;
    if (!this.#rememberProcessedMsg(msg.id)) return;

    this.#latestUserMsgIdByChat.set(msg.chatId, msg.id);

    const avatarPackPath = this.#resolveAvatarPackPath();
    // Only auto-publish `.avatar.xdc` in 1:1 DMs so topic groups display their own group profile photo in the header.
    if (auth.kind === "single" && avatarPackPath && !this.#avatarSentChats.has(msg.chatId)) {
      void this.sendBotAvatarPack(msg.chatId, avatarPackPath).catch(() => {});
    }

    let location: { latitude: number; longitude: number } | undefined;
    if (msg.hasLocation) {
      try {
        const begin = Math.max(0, msg.timestamp - 300);
        const end = msg.timestamp + 300;
        const locs = await this.#dc.rpc.getLocations(this.#accountId, msg.chatId, msg.fromId, begin, end);
        const matched = locs.find((l) => l.msgId === msg.id);
        if (matched) {
          location = { latitude: matched.latitude, longitude: matched.longitude };
        }
      } catch {
        // Best-effort location lookup.
      }
    }

    const vcard = msg.vcardContact
      ? { displayName: msg.vcardContact.displayName, addr: msg.vcardContact.addr }
      : undefined;

    const quoteText =
      msg.quote && "text" in msg.quote && typeof msg.quote.text === "string" && msg.quote.text.trim()
        ? msg.quote.text.trim().slice(0, 500)
        : undefined;

    const media: IncomingMedia | undefined = hasMedia
      ? {
          viewType: msg.viewType,
          filePath: msg.file ?? null,
          fileName: msg.fileName ?? null,
          fileMime: msg.fileMime ?? null,
          fileBytes: msg.fileBytes ?? 0,
          durationMs: msg.duration ?? 0,
          width: msg.dimensionsWidth ?? 0,
          height: msg.dimensionsHeight ?? 0,
          downloadState: msg.downloadState,
        }
      : undefined;

    if (handlers.onMessage) {
      await handlers.onMessage({
        accountId: this.#accountId,
        chatId: msg.chatId,
        msgId: msg.id,
        senderAddr,
        senderRole,
        text,
        viewType: msg.viewType,
        chatKind: auth.kind,
        ...(auth.chatName ? { chatName: auth.chatName } : {}),
        ...(media ? { media } : {}),
        ...(quoteText ? { quoteText } : {}),
        ...(location ? { location } : {}),
        ...(vcard ? { vcard } : {}),
      });
      await this.#dc.rpc.markseenMsgs(this.#accountId, [msg.id]);
      return;
    }

    if (text && handlers.onTextMessage) {
      await handlers.onTextMessage({
        accountId: this.#accountId,
        chatId: msg.chatId,
        msgId: msg.id,
        senderAddr,
        text,
      });
      await this.#dc.rpc.markseenMsgs(this.#accountId, [msg.id]);
    }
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
      const auth = await this.#authorizeChat(msg.chatId);
      // Never accept WebXDC card updates from groups containing >2 members (guests/pending outsiders
      // or multiple owners cannot be distinguished by getWebxdcStatusUpdates).
      if (!this.#supportsNativeBotUi(auth, msg.chatId)) {
        return;
      }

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
