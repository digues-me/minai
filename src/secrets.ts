import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  buildOpenSecretSnapshot,
  buildRetrySecretSnapshot,
  buildTerminalSecretSnapshot,
  parseSecretAction,
  validateSecretPlaintextValues,
  type SecretCardInput,
  type SecretRetention,
  type SecretSnapshot,
} from "agent-chat-controls";
import {
  generateSecretHandoffKeyPair,
  unsealSecretValues,
} from "webxdc-native";

const execFileAsync = promisify(execFile);

const DEFAULT_EPHEMERAL_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_TASK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const OP_TIMEOUT_MS = 15_000;
const VAULT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_REF_PREFIX = "secret://";
const SECRET_PLACEHOLDER_RE = /\{\{secret:([A-Za-z0-9._-]+)\.([A-Za-z0-9_-]{1,32})\}\}/g;
const MIN_SCRUB_LEN = 4;

export type SecretsVaultBackend = "local" | "1password";
export type SecretSink = "http" | "mcp" | "browser" | "bash";

export interface SecretManagerConfig {
  /** Base directory for encrypted local vault (e.g. `data/secrets`). No plaintext secret files are ever written. */
  readonly secretsDir: string;
  /** Persistent vault backend: `"local"` (AES-256-GCM file) or `"1password"` (`op` CLI). */
  readonly backend?: SecretsVaultBackend;
  /** 1Password vault name when `backend === "1password"` (default `"Minai"`). */
  readonly opVault?: string;
  /** Path to `op` CLI binary (default `op`). */
  readonly opBin?: string;
  /** Optional 32-byte hex key override for the local encrypted vault. */
  readonly localVaultKeyHex?: string;
}

export interface InMemorySecretHandle {
  readonly ref: string;
  readonly id: string;
  readonly label: string;
  readonly values: Record<string, string>;
  readonly allowedHosts: string[];
  readonly retention: SecretRetention;
  readonly expiresAt: number;
  readonly taskId?: string;
  readonly conversationId?: string;
}

export interface VaultEntryMetadata {
  readonly name: string;
  readonly label: string;
  readonly fieldIds: string[];
  readonly allowedHosts: string[];
  readonly backend: SecretsVaultBackend;
  readonly updatedAt: number;
}

export interface PendingSecretCard {
  readonly cardId: string;
  readonly chatId: number;
  readonly msgId: number;
  readonly snapshot: SecretSnapshot;
  readonly privateKey: Buffer;
  readonly retention: SecretRetention;
  readonly allowedHosts: string[];
  readonly vaultName?: string;
  readonly ttlMs: number;
  readonly taskId?: string;
  readonly conversationId?: string;
  readonly expiresAtMs: number;
}

interface LocalVaultFile {
  v: 1;
  entries: Record<
    string,
    {
      label: string;
      fields: Record<string, string>;
      allowedHosts?: string[];
      updatedAt: number;
    }
  >;
}

function shredFile(filePath: string): void {
  try {
    if (!existsSync(filePath)) return;
    const size = statSync(filePath).size;
    if (size > 0 && size <= 1024 * 1024) {
      writeFileSync(filePath, Buffer.alloc(size, 0));
    }
    unlinkSync(filePath);
  } catch {
    // Best-effort cleanup of legacy ephemeral files.
  }
}

export function normalizeVaultName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[-._]+/, "")
    .slice(0, 64);
  if (!cleaned || !VAULT_NAME_RE.test(cleaned)) {
    throw new Error("Invalid vault entry name (must start with a letter or digit)");
  }
  return cleaned;
}

export function normalizeHostPattern(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    try {
      const u = new URL(trimmed);
      return u.origin.toLowerCase();
    } catch {
      return "";
    }
  }
  return trimmed.replace(/\/+$/, "");
}

export function hostMatchesAllowed(allowedHosts: readonly string[], targetUrlOrHost: string): boolean {
  if (allowedHosts.length === 0) return false;
  let targetHost = targetUrlOrHost.trim().toLowerCase();
  let targetOrigin: string | null = null;
  if (targetHost.startsWith("https://") || targetHost.startsWith("http://")) {
    try {
      const u = new URL(targetHost);
      targetHost = u.hostname.toLowerCase();
      targetOrigin = u.origin.toLowerCase();
    } catch {
      return false;
    }
  }
  for (const rawAllowed of allowedHosts) {
    const allowed = normalizeHostPattern(rawAllowed);
    if (!allowed) continue;
    if (allowed.startsWith("https://") || allowed.startsWith("http://")) {
      if (targetOrigin && targetOrigin === allowed) return true;
      continue;
    }
    if (targetHost === allowed) return true;
  }
  return false;
}

/**
 * Blocks `read` and `send_file` from accessing secret stores, `.env`, SQLite DB, OAuth tokens,
 * or 1Password config directories. Resolves symlinks when present.
 */
export function isSensitiveLocalPath(candidatePath: string, dataDir?: string): boolean {
  const resolved = (() => {
    try {
      return realpathSync(candidatePath);
    } catch {
      return resolve(candidatePath);
    }
  })();

  const base = basename(resolved).toLowerCase();
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === "vault.key" ||
    base === "vault.enc" ||
    base === "oauth.json" ||
    base === "bot.sqlite" ||
    base.startsWith("bot.sqlite-") ||
    base.endsWith(".secret")
  ) {
    return true;
  }

  const home = homedir();
  const blockedDirs = [
    resolve(home, ".config", "op"),
    resolve(home, ".ssh"),
    resolve(home, ".aws"),
  ];
  if (dataDir) {
    const absData = (() => {
      try {
        return realpathSync(dataDir);
      } catch {
        return resolve(dataDir);
      }
    })();
    blockedDirs.push(resolve(absData, "secrets"));
    blockedDirs.push(resolve(absData, "accounts"));
  }

  for (const dir of blockedDirs) {
    if (resolved === dir || resolved.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return false;
}

export class SecretManager {
  readonly #secretsDir: string;
  readonly #vaultPath: string;
  readonly #vaultKeyPath: string;
  readonly #backend: SecretsVaultBackend;
  readonly #opVault: string;
  readonly #opBin: string;
  readonly #localVaultKeyOverride?: Buffer;

  /** In-memory secret handles keyed by opaque id (the part after `secret://`). Never written to plaintext disk. */
  readonly #handles = new Map<string, InMemorySecretHandle>();
  readonly #pendingByMsgId = new Map<number, PendingSecretCard>();
  readonly #pendingByCardId = new Map<string, PendingSecretCard>();
  /** Exact values + encodings tracked for centralized output scrubbing. */
  readonly #scrubTokens = new Set<string>();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: SecretManagerConfig) {
    this.#secretsDir = config.secretsDir;
    this.#vaultPath = join(config.secretsDir, "vault.enc");
    this.#vaultKeyPath = join(config.secretsDir, "vault.key");
    this.#backend = config.backend ?? "local";
    this.#opVault = config.opVault?.trim() || "Minai";
    this.#opBin = config.opBin?.trim() || (existsSync("/opt/homebrew/bin/op") ? "/opt/homebrew/bin/op" : "op");
    if (config.localVaultKeyHex) {
      const buf = Buffer.from(config.localVaultKeyHex.trim(), "hex");
      if (buf.length !== 32) {
        throw new Error("MINAI_VAULT_KEY must be 64 hex characters (32 bytes)");
      }
      this.#localVaultKeyOverride = buf;
    }

    mkdirSync(this.#secretsDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.#secretsDir, 0o700);
    } catch {
      // Non-POSIX filesystems may ignore chmod.
    }

    // Shred any legacy ephemeral files left over from older versions.
    this.#shredLegacyEphemeralDir();
  }

  get backend(): SecretsVaultBackend {
    return this.#backend;
  }

  startSweeper(intervalMs = 60_000): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, intervalMs);
    this.#sweepTimer.unref?.();
  }

  stop(): void {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    for (const pending of this.#pendingByMsgId.values()) {
      pending.privateKey.fill(0);
    }
    this.#pendingByMsgId.clear();
    this.#pendingByCardId.clear();
    this.#handles.clear();
    this.#scrubTokens.clear();
  }

  /** Registers a secret value (raw, base64, base64url, URL-encoded) in the centralized scrubber. */
  registerForScrubbing(value: string): void {
    if (value.length < MIN_SCRUB_LEN) return;
    this.#scrubTokens.add(value);
    const b64 = Buffer.from(value, "utf8").toString("base64");
    if (b64.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(b64);
    const b64u = Buffer.from(value, "utf8").toString("base64url");
    if (b64u.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(b64u);
    const enc = encodeURIComponent(value);
    if (enc !== value && enc.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(enc);
  }

  /** Redacts any known secret value (and common encodings) from arbitrary text before inference or storage. */
  scrubText(text: string): string {
    if (!text || this.#scrubTokens.size === 0) return text;
    let out = text;
    // Longest tokens first so substrings do not leave fragments behind.
    const sorted = Array.from(this.#scrubTokens).sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      if (out.includes(token)) {
        out = out.split(token).join("[REDACTED_SECRET]");
      }
    }
    return out;
  }

  /** Returns true if a string contains any live secret value registered in this broker. */
  containsLiveSecret(text: string): boolean {
    if (!text || this.#scrubTokens.size === 0) return false;
    for (const token of this.#scrubTokens) {
      if (text.includes(token)) return true;
    }
    return false;
  }

  /** Creates a fresh X25519 handoff keypair and validated opening snapshot. */
  createCardRequest(input: Omit<SecretCardInput, "handoff_pk">): {
    ok: true;
    snapshot: SecretSnapshot;
    privateKey: Buffer;
  } | { ok: false; error: string } {
    const kp = generateSecretHandoffKeyPair();
    const built = buildOpenSecretSnapshot({
      ...input,
      handoff_pk: kp.publicKey,
    });
    if (!built.ok) {
      kp.privateKey.fill(0);
      return built;
    }
    return {
      ok: true,
      snapshot: built.snapshot,
      privateKey: kp.privateKey,
    };
  }

  registerPendingCard(card: PendingSecretCard): void {
    this.#pendingByMsgId.set(card.msgId, card);
    this.#pendingByCardId.set(card.cardId, card);
  }

  getPendingByMsgId(msgId: number): PendingSecretCard | undefined {
    return this.#pendingByMsgId.get(msgId);
  }

  getPendingByCardId(cardId: string): PendingSecretCard | undefined {
    return this.#pendingByCardId.get(cardId);
  }

  hasPendingForChat(chatId: number): boolean {
    for (const pending of this.#pendingByCardId.values()) {
      if (pending.chatId === chatId) return true;
    }
    return false;
  }

  closePendingCard(
    cardId: string,
    terminalState: "received" | "cancelled" | "expired",
  ): { msgId: number; chatId: number; terminalSnapshot: SecretSnapshot } | null {
    const card = this.#pendingByCardId.get(cardId);
    if (!card) return null;
    card.privateKey.fill(0);
    this.#pendingByCardId.delete(cardId);
    this.#pendingByMsgId.delete(card.msgId);
    return {
      msgId: card.msgId,
      chatId: card.chatId,
      terminalSnapshot: buildTerminalSecretSnapshot(card.snapshot, terminalState),
    };
  }

  /**
   * Unseals a client submission once, stores values strictly in-memory (plus encrypted vault if `retention === "vault"`),
   * registers values for output scrubbing, wipes the handoff key, and returns ONLY an opaque `secret://` ref.
   */
  async handleClientAction(
    chatId: number,
    msgId: number,
    payload: unknown,
    nowMs = Date.now(),
  ): Promise<
    | { status: "ignored" }
    | { status: "retry"; cardId: string; retrySnapshot: SecretSnapshot }
    | {
        status: "received";
        cardId: string;
        terminalSnapshot: SecretSnapshot;
        ref: string;
        fieldIds: string[];
        allowedHosts: string[];
        expiresAt: number;
        vaultName?: string;
      }
    | { status: "cancelled" | "expired"; cardId: string; terminalSnapshot: SecretSnapshot }
  > {
    const pending = this.#pendingByMsgId.get(msgId);
    if (!pending || pending.chatId !== chatId) return { status: "ignored" };

    const action = parseSecretAction(payload);
    if (!action) return { status: "ignored" };

    if (nowMs >= pending.expiresAtMs || Math.floor(nowMs / 1000) >= pending.snapshot.expiresAt) {
      const closed = this.closePendingCard(pending.cardId, "expired")!;
      return { status: "expired", cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
    }

    if (action.action === "dismiss") {
      const closed = this.closePendingCard(pending.cardId, "cancelled")!;
      return { status: "cancelled", cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
    }

    const rotateForRetry = (errorMessage: string) => {
      const nextKp = generateSecretHandoffKeyPair();
      const built = buildRetrySecretSnapshot(pending.snapshot, {
        handoff_pk: nextKp.publicKey,
        error: errorMessage,
      });
      if (!built.ok) {
        nextKp.privateKey.fill(0);
        const closed = this.closePendingCard(pending.cardId, "expired")!;
        return { status: "expired" as const, cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
      }
      pending.privateKey.fill(0);
      const updated: PendingSecretCard = {
        ...pending,
        snapshot: built.snapshot,
        privateKey: nextKp.privateKey,
      };
      this.#pendingByMsgId.set(msgId, updated);
      this.#pendingByCardId.set(pending.cardId, updated);
      return { status: "retry" as const, cardId: pending.cardId, retrySnapshot: built.snapshot };
    };

    let unsealed: Record<string, string>;
    try {
      unsealed = unsealSecretValues(pending.snapshot.handoff_pk, pending.privateKey, action.sealed);
    } catch {
      return rotateForRetry("Could not read what you sent, please try again");
    }

    const validated = validateSecretPlaintextValues(pending.snapshot, unsealed);
    if (!validated.ok) {
      return rotateForRetry("Some required fields are missing or invalid, please try again");
    }

    const label = pending.snapshot.title ?? pending.snapshot.prompt.slice(0, 60);
    const allowedHosts = pending.allowedHosts.map(normalizeHostPattern).filter(Boolean);
    let savedVaultName: string | undefined;
    try {
      if (pending.retention === "vault") {
        const name = normalizeVaultName(pending.vaultName ?? label);
        await this.saveToVault(name, label, validated.values, allowedHosts);
        savedVaultName = name;
      }
    } catch {
      return rotateForRetry("Could not save your credentials, please try again");
    }

    // Register values in memory behind an opaque handle and in the scrubber.
    const handle = this.#storeInMemoryHandle(validated.values, {
      label,
      allowedHosts,
      retention: pending.retention,
      ttlMs: pending.ttlMs,
      taskId: pending.taskId,
      conversationId: pending.conversationId,
      nowMs,
    });
    for (const val of Object.values(validated.values)) {
      this.registerForScrubbing(val);
    }

    const closed = this.closePendingCard(pending.cardId, "received")!;
    return {
      status: "received",
      cardId: pending.cardId,
      terminalSnapshot: closed.terminalSnapshot,
      ref: handle.ref,
      fieldIds: Object.keys(validated.values),
      allowedHosts,
      expiresAt: handle.expiresAt,
      ...(savedVaultName ? { vaultName: savedVaultName } : {}),
    };
  }

  #storeInMemoryHandle(
    values: Record<string, string>,
    opts: {
      label: string;
      allowedHosts: string[];
      retention: SecretRetention;
      ttlMs?: number;
      taskId?: string;
      conversationId?: string;
      nowMs?: number;
    },
  ): InMemorySecretHandle {
    const nowMs = opts.nowMs ?? Date.now();
    const defaultTtl = opts.retention === "task" ? DEFAULT_TASK_TTL_MS : DEFAULT_EPHEMERAL_TTL_MS;
    const ttlMs = Math.min(Math.max(opts.ttlMs ?? defaultTtl, 60_000), MAX_TTL_MS);
    const id = randomBytes(16).toString("hex");
    const ref = `${SECRET_REF_PREFIX}${id}`;
    const handle: InMemorySecretHandle = {
      ref,
      id,
      label: opts.label,
      values: { ...values },
      allowedHosts: [...opts.allowedHosts],
      retention: opts.retention,
      expiresAt: nowMs + ttlMs,
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    };
    this.#handles.set(id, handle);
    return handle;
  }

  /**
   * Resolves a single secret field in-process for a trusted sink (`http`, `mcp`, `browser`, `bash`).
   * Enforces host binding for `http` and `browser` sinks (fail closed if host is not allowed).
   */
  async resolveFieldForSink(
    refOrVaultName: string,
    fieldId: string,
    opts: { sink: SecretSink; host?: string; nowMs?: number },
  ): Promise<string> {
    const nowMs = opts.nowMs ?? Date.now();
    const rawKey = refOrVaultName.startsWith(SECRET_REF_PREFIX)
      ? refOrVaultName.slice(SECRET_REF_PREFIX.length)
      : refOrVaultName;

    let values: Record<string, string> | null = null;
    let allowedHosts: string[] = [];

    const inMem = this.#handles.get(rawKey);
    if (inMem) {
      if (nowMs >= inMem.expiresAt) {
        this.#handles.delete(rawKey);
        throw new Error(`Secret reference "${refOrVaultName}" has expired`);
      }
      values = inMem.values;
      allowedHosts = inMem.allowedHosts;
    } else if (!refOrVaultName.startsWith(SECRET_REF_PREFIX)) {
      const vaultEntry = await this.#readVaultEntryRaw(rawKey);
      if (vaultEntry) {
        values = vaultEntry.fields;
        allowedHosts = vaultEntry.allowedHosts;
      }
    }

    if (!values) {
      throw new Error(`Secret "${refOrVaultName}" not found or expired`);
    }

    if (opts.sink === "http" || opts.sink === "browser") {
      if (!opts.host) {
        throw new Error(`Destination host is required for ${opts.sink} secret injection`);
      }
      if (!hostMatchesAllowed(allowedHosts, opts.host)) {
        throw new Error(
          `Secret "${refOrVaultName}" is not authorized for destination "${opts.host}" (allowed: ${allowedHosts.join(", ") || "none"})`,
        );
      }
    }

    const val = values[fieldId];
    if (typeof val !== "string" || val.length === 0) {
      throw new Error(`Field "${fieldId}" not found in secret "${refOrVaultName}"`);
    }
    this.registerForScrubbing(val);
    return val;
  }

  /**
   * Resolves all `{{secret:<refOrVaultName>.<fieldId>}}` placeholders in a string in-process
   * for a trusted sink, enforcing host bindings on every referenced secret.
   */
  async interpolateForSink(
    template: string,
    opts: { sink: SecretSink; host?: string; nowMs?: number },
  ): Promise<string> {
    const matches = Array.from(template.matchAll(SECRET_PLACEHOLDER_RE));
    if (matches.length === 0) return template;

    let out = "";
    let lastIndex = 0;
    for (const match of matches) {
      const idx = match.index ?? 0;
      out += template.slice(lastIndex, idx);
      const refOrName = match[1]!;
      const fieldId = match[2]!;
      // Check both in-memory ref (`secret://<id>`) and named vault entry.
      const resolved = this.#handles.has(refOrName)
        ? await this.resolveFieldForSink(`${SECRET_REF_PREFIX}${refOrName}`, fieldId, opts)
        : await this.resolveFieldForSink(refOrName, fieldId, opts);
      out += resolved;
      lastIndex = idx + match[0].length;
    }
    out += template.slice(lastIndex);
    return out;
  }

  /** Checks whether a specific named credential is available (without enumerating the whole vault). */
  async checkAvailable(
    name: string,
    host?: string,
  ): Promise<{ available: boolean; fields: string[]; allowedHosts: string[]; hostAllowed?: boolean }> {
    const rawKey = name.startsWith(SECRET_REF_PREFIX) ? name.slice(SECRET_REF_PREFIX.length) : name;
    const inMem = this.#handles.get(rawKey);
    if (inMem && Date.now() < inMem.expiresAt) {
      return {
        available: true,
        fields: Object.keys(inMem.values),
        allowedHosts: inMem.allowedHosts,
        ...(host ? { hostAllowed: hostMatchesAllowed(inMem.allowedHosts, host) } : {}),
      };
    }
    if (!name.startsWith(SECRET_REF_PREFIX)) {
      const entry = await this.#readVaultEntryRaw(rawKey);
      if (entry) {
        return {
          available: true,
          fields: Object.keys(entry.fields),
          allowedHosts: entry.allowedHosts,
          ...(host ? { hostAllowed: hostMatchesAllowed(entry.allowedHosts, host) } : {}),
        };
      }
    }
    return { available: false, fields: [], allowedHosts: [] };
  }

  sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, handle] of this.#handles.entries()) {
      if (nowMs >= handle.expiresAt) {
        this.#handles.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  cleanupTask(taskId: string): number {
    let removed = 0;
    for (const [id, handle] of this.#handles.entries()) {
      if (handle.taskId === taskId) {
        this.#handles.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  cleanupConversation(conversationId: string): number {
    let removed = 0;
    for (const [id, handle] of this.#handles.entries()) {
      if (handle.conversationId === conversationId && handle.retention !== "vault") {
        this.#handles.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  // --- Persistent Vault (local AES-256-GCM or 1Password `op`) ---

  async saveToVault(
    name: string,
    label: string,
    fields: Record<string, string>,
    allowedHosts: string[] = [],
  ): Promise<void> {
    const safeName = normalizeVaultName(name);
    const hosts = allowedHosts.map(normalizeHostPattern).filter(Boolean);
    if (this.#backend === "1password") {
      await this.#saveToOnePassword(safeName, label, fields, hosts);
      return;
    }
    const vault = this.#readLocalVault();
    vault.entries[safeName] = {
      label,
      fields: { ...fields },
      ...(hosts.length > 0 ? { allowedHosts: hosts } : {}),
      updatedAt: Date.now(),
    };
    this.#writeLocalVault(vault);
  }

  /** Owner-only vault listing (for `/secrets` slash command, NOT exposed as a general LLM tool). */
  async listVault(): Promise<VaultEntryMetadata[]> {
    if (this.#backend === "1password") {
      return this.#listOnePassword();
    }
    const vault = this.#readLocalVault();
    return Object.entries(vault.entries)
      .map(([name, entry]) => ({
        name,
        label: entry.label,
        fieldIds: Object.keys(entry.fields),
        allowedHosts: entry.allowedHosts ?? [],
        backend: "local" as const,
        updatedAt: entry.updatedAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async deleteFromVault(name: string): Promise<boolean> {
    const safeName = normalizeVaultName(name);
    if (this.#backend === "1password") {
      return this.#deleteFromOnePassword(safeName);
    }
    const vault = this.#readLocalVault();
    if (!(safeName in vault.entries)) return false;
    delete vault.entries[safeName];
    this.#writeLocalVault(vault);
    return true;
  }

  async #readVaultEntryRaw(
    name: string,
  ): Promise<{ label: string; fields: Record<string, string>; allowedHosts: string[] } | null> {
    let safeName: string;
    try {
      safeName = normalizeVaultName(name);
    } catch {
      return null;
    }
    if (this.#backend === "1password") {
      return this.#readFromOnePassword(safeName);
    }
    const vault = this.#readLocalVault();
    const found = vault.entries[safeName];
    if (!found) return null;
    return {
      label: found.label,
      fields: found.fields,
      allowedHosts: found.allowedHosts ?? [],
    };
  }

  // --- Local AES-256-GCM Vault internals ---

  #getOrCreateLocalVaultKey(): Buffer {
    if (this.#localVaultKeyOverride) return this.#localVaultKeyOverride;
    if (existsSync(this.#vaultKeyPath)) {
      const hex = readFileSync(this.#vaultKeyPath, "utf8").trim();
      const key = Buffer.from(hex, "hex");
      if (key.length === 32) return key;
      throw new Error("Corrupted local vault key file; refusing to overwrite existing vault");
    }
    if (existsSync(this.#vaultPath)) {
      throw new Error("Local vault exists but vault.key is missing; refusing to generate a new key");
    }
    const key = randomBytes(32);
    writeFileSync(this.#vaultKeyPath, key.toString("hex"), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.#vaultKeyPath, 0o600);
    } catch {
      // Ignore on non-POSIX filesystems.
    }
    return key;
  }

  #readLocalVault(): LocalVaultFile {
    if (!existsSync(this.#vaultPath)) {
      return { v: 1, entries: {} };
    }
    const key = this.#getOrCreateLocalVaultKey();
    const raw = readFileSync(this.#vaultPath);
    if (raw.length < 1 + 12 + 16) {
      throw new Error("Corrupted local secret vault file");
    }
    const iv = raw.subarray(1, 13);
    const tag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(13, raw.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext) as LocalVaultFile;
    if (!parsed || parsed.v !== 1 || typeof parsed.entries !== "object") {
      throw new Error("Invalid local secret vault schema");
    }
    return parsed;
  }

  #writeLocalVault(vault: LocalVaultFile): void {
    const key = this.#getOrCreateLocalVaultKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const plaintext = Buffer.from(JSON.stringify(vault), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = Buffer.concat([Buffer.from([0x01]), iv, ciphertext, tag]);
    const tmpPath = `${this.#vaultPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, out);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, this.#vaultPath);
    try {
      chmodSync(this.#vaultPath, 0o600);
    } catch {
      // Ignore on non-POSIX filesystems.
    }
  }

  #shredLegacyEphemeralDir(): void {
    const legacyDir = join(this.#secretsDir, "ephemeral");
    if (!existsSync(legacyDir)) return;
    try {
      for (const name of readdirSync(legacyDir)) {
        if (name.endsWith(".secret")) {
          shredFile(join(legacyDir, name));
        }
      }
    } catch {
      // Best-effort cleanup of legacy directory.
    }
  }

  // --- 1Password (`op`) CLI backend internals ---

  async #findOnePasswordItemIds(name: string): Promise<string[]> {
    const { stdout } = await execFileAsync(
      this.#opBin,
      ["item", "list", "--vault", this.#opVault, "--format", "json"],
      { env: process.env, timeout: OP_TIMEOUT_MS },
    );
    const items = JSON.parse(stdout) as Array<{ id?: string; title?: string }>;
    return items
      .filter((i) => i.title === name && typeof i.id === "string" && i.id.length > 0)
      .map((i) => i.id!);
  }

  async #saveToOnePassword(
    name: string,
    label: string,
    fields: Record<string, string>,
    allowedHosts: string[],
  ): Promise<void> {
    const existingIds = await this.#findOnePasswordItemIds(name);
    const notesObj = { label, allowedHosts };
    const template = {
      title: name,
      category: "API_CREDENTIAL",
      notes: JSON.stringify(notesObj),
      fields: Object.entries(fields).map(([id, value]) => ({
        id,
        label: id,
        type: "CONCEALED",
        value,
      })),
    };
    // Create the new item FIRST so a failure never destroys the previous credential.
    await new Promise<void>((resolvePromise, reject) => {
      const child = execFile(
        this.#opBin,
        ["item", "create", "--vault", this.#opVault, "--format", "json", "-"],
        { env: process.env, timeout: OP_TIMEOUT_MS },
        (err) => {
          if (err) reject(new Error(`1Password save failed: ${err.message}`));
          else resolvePromise();
        },
      );
      child.stdin?.end(JSON.stringify(template));
    });
    for (const oldId of existingIds) {
      await execFileAsync(
        this.#opBin,
        ["item", "delete", "--vault", this.#opVault, "--", oldId],
        { env: process.env, timeout: OP_TIMEOUT_MS },
      ).catch(() => {});
    }
  }

  async #readFromOnePassword(
    name: string,
  ): Promise<{ label: string; fields: Record<string, string>; allowedHosts: string[] } | null> {
    try {
      const ids = await this.#findOnePasswordItemIds(name);
      const target = ids[0];
      if (!target) return null;
      const { stdout } = await execFileAsync(
        this.#opBin,
        ["item", "get", "--vault", this.#opVault, "--format", "json", "--", target],
        { env: process.env, timeout: OP_TIMEOUT_MS },
      );
      const item = JSON.parse(stdout) as {
        title?: string;
        fields?: Array<{ id?: string; label?: string; value?: string; purpose?: string }>;
      };
      const fields: Record<string, string> = Object.create(null);
      let allowedHosts: string[] = [];
      let label = item.title ?? name;
      for (const f of item.fields ?? []) {
        if (f.purpose === "NOTES" && typeof f.value === "string") {
          try {
            const parsed = JSON.parse(f.value) as { label?: string; allowedHosts?: string[] };
            if (typeof parsed.label === "string") label = parsed.label;
            if (Array.isArray(parsed.allowedHosts)) {
              allowedHosts = parsed.allowedHosts.map(normalizeHostPattern).filter(Boolean);
            }
          } catch {
            // Plain-text notes from manual 1Password entries.
          }
          continue;
        }
        const key = f.label || f.id;
        if (key && typeof f.value === "string" && f.value.length > 0) {
          fields[key] = f.value;
        }
      }
      return { label, fields, allowedHosts };
    } catch {
      return null;
    }
  }

  async #listOnePassword(): Promise<VaultEntryMetadata[]> {
    const { stdout } = await execFileAsync(
      this.#opBin,
      ["item", "list", "--vault", this.#opVault, "--format", "json"],
      { env: process.env, timeout: OP_TIMEOUT_MS },
    );
    const items = JSON.parse(stdout) as Array<{ title?: string; updated_at?: string }>;
    return items
      .filter((i) => typeof i.title === "string" && i.title.length > 0)
      .map((i) => ({
        name: i.title!,
        label: i.title!,
        fieldIds: [],
        allowedHosts: [],
        backend: "1password" as const,
        updatedAt: i.updated_at ? Date.parse(i.updated_at) || 0 : 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async #deleteFromOnePassword(name: string): Promise<boolean> {
    try {
      const ids = await this.#findOnePasswordItemIds(name);
      if (ids.length === 0) return false;
      for (const id of ids) {
        await execFileAsync(
          this.#opBin,
          ["item", "delete", "--vault", this.#opVault, "--", id],
          { env: process.env, timeout: OP_TIMEOUT_MS },
        );
      }
      return true;
    } catch {
      return false;
    }
  }
}
