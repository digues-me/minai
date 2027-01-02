import {
  parseFormAction,
  parseFormSnapshot,
  type FormField,
  type FormSnapshot,
  type FormValues,
} from "agent-chat-controls";
import { checkWorstCaseFormEnvelopeBytes } from "webxdc-native";

const DEFAULT_FORM_TTL_MS = 60 * 60 * 1000;
const MAX_FORM_TTL_MS = 24 * 60 * 60 * 1000;

export interface FormTransportSink {
  sendSnapshot(chatId: number, msgId: number, snapshot: FormSnapshot, isOpening: boolean): Promise<void>;
}

export interface FormSignalResult {
  readonly outcome: "submitted" | "cancelled" | "expired";
  readonly values?: FormValues;
}

export interface PendingFormRecord {
  readonly cardId: string;
  readonly chatId: number;
  readonly msgId: number;
  readonly conversationId?: number;
  snapshot: FormSnapshot;
  readonly expiresAtMs: number;
  onSignal?: (result: FormSignalResult) => void;
}

export interface CreateFormInput {
  readonly title?: string;
  readonly prompt?: string;
  readonly fields: ReadonlyArray<Record<string, unknown>>;
  readonly submitLabel?: string;
  readonly timeoutSec?: number;
}

export class FormManager {
  readonly #sink: FormTransportSink;
  readonly #now: () => number;
  readonly #byMsgId = new Map<number, PendingFormRecord>();
  readonly #byCardId = new Map<string, PendingFormRecord>();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: { sink: FormTransportSink; now?: () => number }) {
    this.#sink = opts.sink;
    this.#now = opts.now ?? (() => Date.now());
  }

  getByCardId(cardId: string): PendingFormRecord | undefined {
    return this.#byCardId.get(cardId);
  }

  getByMsgId(msgId: number): PendingFormRecord | undefined {
    return this.#byMsgId.get(msgId);
  }

  hasPendingForChat(chatId: number): boolean {
    for (const rec of this.#byCardId.values()) {
      if (rec.chatId === chatId && rec.snapshot.state === "open") return true;
    }
    return false;
  }

  async cancelPending(cardId: string, state: "cancelled" | "expired" = "cancelled"): Promise<boolean> {
    const rec = this.#byCardId.get(cardId);
    if (!rec || rec.snapshot.state !== "open") return false;
    await this.#finish(rec, state);
    return true;
  }

  async cancelPendingForConversation(conversationId: number): Promise<number[]> {
    const affectedChats: number[] = [];
    for (const rec of [...this.#byCardId.values()]) {
      if (rec.conversationId === conversationId && rec.snapshot.state === "open") {
        await this.#finish(rec, "cancelled");
        affectedChats.push(rec.chatId);
      }
    }
    return affectedChats;
  }

  createOpenSnapshot(
    input: CreateFormInput,
  ): { ok: true; snapshot: FormSnapshot; expiresAtMs: number } | { ok: false; error: string } {
    const ttlMs = Math.min(
      MAX_FORM_TTL_MS,
      Math.max(30_000, (input.timeoutSec ?? DEFAULT_FORM_TTL_MS / 1000) * 1000),
    );
    const expiresAtMs = this.#now() + ttlMs;
    const raw: Record<string, unknown> = {
      v: 1,
      seq: 1,
      state: "open",
      fields: input.fields,
      expiresAt: Math.floor(expiresAtMs / 1000),
    };
    if (input.title !== undefined) raw.title = input.title;
    if (input.prompt !== undefined) raw.prompt = input.prompt;
    if (input.submitLabel !== undefined) raw.submitLabel = input.submitLabel;

    const snapshot = parseFormSnapshot(raw);
    if (!snapshot) {
      return { ok: false, error: "Invalid form snapshot (check field kinds, limits, and unique IDs)" };
    }
    const sizeCheck = checkWorstCaseFormEnvelopeBytes(snapshot);
    if (!sizeCheck.ok) {
      return {
        ok: false,
        error: `Form worst-case reply exceeds 8,192 UTF-8 bytes (${sizeCheck.bytes} bytes)`,
      };
    }
    return { ok: true, snapshot, expiresAtMs };
  }

  registerPending(record: PendingFormRecord): void {
    this.#byMsgId.set(record.msgId, record);
    this.#byCardId.set(record.cardId, record);
  }

  async handleClientAction(chatId: number, msgId: number, payload: unknown): Promise<boolean> {
    const rec = this.#byMsgId.get(msgId);
    if (!rec || rec.chatId !== chatId || rec.snapshot.state !== "open") return false;

    const nowMs = this.#now();
    if (nowMs >= rec.expiresAtMs) {
      await this.#finish(rec, "expired");
      return true;
    }

    const action = parseFormAction(payload, rec.snapshot.fields);
    if (!action) return true;
    if (action.baseSeq !== undefined && action.baseSeq !== rec.snapshot.seq) {
      return true;
    }

    if (action.action === "dismiss") {
      await this.#finish(rec, "cancelled");
      return true;
    }

    await this.#finish(rec, "submitted", action.values);
    return true;
  }

  async rejectWithErrors(
    cardId: string,
    opts: { error?: string; fieldErrors?: Record<string, string> },
  ): Promise<boolean> {
    const rec = this.#byCardId.get(cardId);
    if (!rec || rec.snapshot.state !== "open") return false;
    const nextFields: FormField[] = rec.snapshot.fields.map((f) => {
      const next = { ...f };
      const err = opts.fieldErrors?.[f.id];
      if (err) next.error = err;
      else delete next.error;
      return next;
    });
    const nextRaw: Record<string, unknown> = {
      ...rec.snapshot,
      seq: rec.snapshot.seq + 1,
      state: "open",
      fields: nextFields,
    };
    if (opts.error !== undefined) nextRaw.error = opts.error;
    else delete nextRaw.error;

    const next = parseFormSnapshot(nextRaw);
    if (!next) return false;
    rec.snapshot = next;
    await this.#sink.sendSnapshot(rec.chatId, rec.msgId, next, false);
    return true;
  }

  async sweepExpired(): Promise<void> {
    const nowMs = this.#now();
    for (const rec of [...this.#byMsgId.values()]) {
      if (rec.snapshot.state === "open" && nowMs >= rec.expiresAtMs) {
        await this.#finish(rec, "expired");
      }
    }
  }

  startSweeper(intervalMs = 30_000): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      void this.sweepExpired().catch(() => {});
    }, intervalMs);
    this.#sweepTimer.unref();
  }

  stopSweeper(): void {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
  }

  async #finish(
    rec: PendingFormRecord,
    state: "submitted" | "cancelled" | "expired",
    values?: FormValues,
  ): Promise<void> {
    this.#byMsgId.delete(rec.msgId);
    this.#byCardId.delete(rec.cardId);

    const next: FormSnapshot = {
      v: 1,
      seq: rec.snapshot.seq + 1,
      state,
      fields: rec.snapshot.fields.map((f) => {
        const copy = { ...f };
        delete copy.error;
        return copy;
      }),
    };
    if (rec.snapshot.title !== undefined) next.title = rec.snapshot.title;
    if (rec.snapshot.prompt !== undefined) next.prompt = rec.snapshot.prompt;
    if (rec.snapshot.submitLabel !== undefined) next.submitLabel = rec.snapshot.submitLabel;
    if (rec.snapshot.expiresAt !== undefined) next.expiresAt = rec.snapshot.expiresAt;
    if (state === "submitted" && values !== undefined) next.values = values;

    rec.snapshot = next;
    await this.#sink.sendSnapshot(rec.chatId, rec.msgId, next, false);
    rec.onSignal?.(state === "submitted" ? { outcome: "submitted", values } : { outcome: state });
  }
}
