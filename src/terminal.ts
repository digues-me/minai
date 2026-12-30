import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
  buildTerminalClosedSnapshot,
  buildWaitingTerminalSnapshot,
  parseTerminalAction,
  parseTerminalRealtimeEvent,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalMode,
  type TerminalSnapshot,
  type TerminalTerminalState,
} from "agent-chat-controls";
import {
  decodeBinaryFrame,
  decodeControlFrame,
  encodeControlFrame,
  encodeTerminalOutputFrame,
  FRAME_TYPE_CONTROL,
  FRAME_TYPE_TERMINAL_IN,
  REALTIME_RECOMMENDED_CHUNK_BYTES,
} from "webxdc-native";

const execFileAsync = promisify(execFile);

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_TTL_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_SEC = 900;
const HELLO_TIMEOUT_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const KILL_GRACE_MS = 1_000;

const TERMINAL_ENV_BLOCKLIST = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "DC_BOT_PASSWORD",
  "MINAI_VAULT_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

export function sanitizeTerminalEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: baseEnv.LANG ?? "en_US.UTF-8",
  };
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (TERMINAL_ENV_BLOCKLIST.has(k)) continue;
    if (/(?:_TOKEN|_SECRET|_PASSWORD|_API_KEY)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function shortenCwd(cwd: string, homeDir = process.env.HOME ?? ""): string {
  if (homeDir && (cwd === homeDir || cwd.startsWith(`${homeDir}/`))) {
    return `~${cwd.slice(homeDir.length)}`;
  }
  return cwd;
}

export interface TerminalPtySession {
  readonly cols: number;
  readonly rows: number;
  readonly ownsProcess: boolean;
  onOutput(cb: (chunk: Uint8Array) => void): void;
  onExit(cb: (code: number) => void): void;
  write(chunk: Uint8Array): void;
  resize(cols: number, rows: number): void;
  captureRedraw(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface TerminalPtyAdapter {
  open(opts: {
    cwd: string;
    shell: string;
    command?: string;
    cols: number;
    rows: number;
    tmuxSession?: string;
  }): Promise<TerminalPtySession>;
}

/**
 * Production PTY adapter backed by `tmux` in the workspace (zero native C++ addons).
 * Supports clean full-screen redraw via `tmux capture-pane -e -p` on late join or packet loss.
 */
export class TmuxTerminalAdapter implements TerminalPtyAdapter {
  async open(opts: {
    cwd: string;
    shell: string;
    command?: string;
    cols: number;
    rows: number;
    tmuxSession?: string;
  }): Promise<TerminalPtySession> {
    const ownsProcess = !opts.tmuxSession;
    const sessionName = opts.tmuxSession ?? `minai-${randomBytes(6).toString("hex")}`;
    const env = sanitizeTerminalEnv();
    let cols = opts.cols;
    let rows = opts.rows;
    let outputCb: ((chunk: Uint8Array) => void) | null = null;
    let exitCb: ((code: number) => void) | null = null;
    let closed = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let lastSnapshot = "";
    let proc: ChildProcess | null = null;

    if (ownsProcess) {
      const shellCmd = opts.command
        ? [opts.shell, "-lc", opts.command]
        : [opts.shell, "-l"];
      await execFileAsync(
        "tmux",
        [
          "new-session",
          "-d",
          "-s",
          sessionName,
          "-x",
          String(cols),
          "-y",
          String(rows),
          "-c",
          opts.cwd,
          ...shellCmd,
        ],
        { env },
      );
      await execFileAsync("tmux", ["set-option", "-t", sessionName, "remain-on-exit", "on"], { env }).catch(() => {});
    }

    // Stream live output via a small python3 PTY/FIFO bridge when available, falling back to pane diff polling.
    const startPolling = () => {
      pollTimer = setInterval(() => {
        if (closed) return;
        void (async () => {
          try {
            const { stdout: deadOut } = await execFileAsync(
              "tmux",
              ["display-message", "-p", "-t", sessionName, "#{pane_dead} #{pane_dead_status}"],
              { env },
            );
            const [deadFlag, statusStr] = deadOut.trim().split(" ");
            const { stdout } = await execFileAsync(
              "tmux",
              ["capture-pane", "-e", "-p", "-t", sessionName],
              { env, maxBuffer: 2 * 1024 * 1024 },
            );
            if (stdout !== lastSnapshot) {
              lastSnapshot = stdout;
              const normalized = `\x1b[H\x1b[2J${stdout.replace(/\n/g, "\r\n")}`;
              outputCb?.(new TextEncoder().encode(normalized));
            }
            if (deadFlag === "1") {
              const code = Number.parseInt(statusStr ?? "0", 10);
              closed = true;
              if (pollTimer) clearInterval(pollTimer);
              exitCb?.(Number.isFinite(code) ? Math.max(-128, Math.min(255, code)) : 0);
            }
          } catch {
            if (!closed) {
              closed = true;
              if (pollTimer) clearInterval(pollTimer);
              exitCb?.(0);
            }
          }
        })();
      }, 200);
      pollTimer.unref();
    };

    startPolling();

    return {
      get cols() {
        return cols;
      },
      get rows() {
        return rows;
      },
      ownsProcess,
      onOutput(cb) {
        outputCb = cb;
      },
      onExit(cb) {
        exitCb = cb;
      },
      write(chunk) {
        if (closed || chunk.byteLength === 0) return;
        const hexArgs = Array.from(chunk, (b) => b.toString(16).padStart(2, "0"));
        proc = spawn("tmux", ["send-keys", "-t", sessionName, "-H", ...hexArgs], {
          env,
          stdio: "ignore",
        });
        proc.on("error", () => {});
      },
      resize(nextCols, nextRows) {
        cols = Math.max(TERMINAL_MIN_COLS, Math.min(TERMINAL_MAX_COLS, Math.trunc(nextCols)));
        rows = Math.max(TERMINAL_MIN_ROWS, Math.min(TERMINAL_MAX_ROWS, Math.trunc(nextRows)));
        void execFileAsync(
          "tmux",
          ["resize-window", "-t", sessionName, "-x", String(cols), "-y", String(rows)],
          { env },
        ).catch(() => {});
      },
      async captureRedraw() {
        const { stdout } = await execFileAsync(
          "tmux",
          ["capture-pane", "-e", "-p", "-t", sessionName],
          { env, maxBuffer: 2 * 1024 * 1024 },
        );
        lastSnapshot = stdout;
        const normalized = `\x1b[H\x1b[2J${stdout.replace(/\n/g, "\r\n")}`;
        return new TextEncoder().encode(normalized);
      },
      async close() {
        if (closed) return;
        closed = true;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (ownsProcess) {
          await execFileAsync("tmux", ["send-keys", "-t", sessionName, "C-c"], { env }).catch(() => {});
          await new Promise((r) => setTimeout(r, Math.min(200, KILL_GRACE_MS)));
          await execFileAsync("tmux", ["kill-session", "-t", sessionName], { env }).catch(() => {});
        }
      },
    };
  }
}

export interface TerminalTransportSink {
  sendSnapshot(chatId: number, msgId: number, snapshot: TerminalSnapshot, isOpening: boolean): Promise<void>;
  sendRealtimeData(msgId: number, frame: Uint8Array): Promise<void>;
}

export interface TerminalSignalResult {
  readonly outcome: "closed" | "cancelled" | "expired";
  readonly exitCode?: number;
}

export interface TerminalSessionRecord {
  readonly cardId: string;
  readonly chatId: number;
  readonly msgId: number;
  readonly pty: TerminalPtySession;
  snapshot: TerminalSnapshot;
  readonly expiresAtMs: number;
  readonly idleTimeoutMs: number;
  lastActivityMs: number;
  pendingConnectSid: string | null;
  pendingConnectMode: TerminalMode | null;
  pendingConnectCols: number;
  pendingConnectRows: number;
  pendingConnectAtMs: number;
  lastHeartbeatMs: number;
  outSeq: number;
  lastInputSeq: number | null;
  onSignal?: (result: TerminalSignalResult) => void;
}

export interface OpenTerminalInput {
  readonly title?: string;
  readonly cwd: string;
  readonly shell?: string;
  readonly command?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly allowControl?: boolean;
  readonly timeoutSec?: number;
  readonly idleTimeoutSec?: number;
  readonly tmuxSession?: string;
}

export class TerminalManager {
  readonly #adapter: TerminalPtyAdapter;
  readonly #sink: TerminalTransportSink;
  readonly #isControlAllowed: () => boolean;
  readonly #now: () => number;
  readonly #byMsgId = new Map<number, TerminalSessionRecord>();
  readonly #byCardId = new Map<string, TerminalSessionRecord>();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    adapter: TerminalPtyAdapter;
    sink: TerminalTransportSink;
    isControlAllowed?: () => boolean;
    now?: () => number;
  }) {
    this.#adapter = opts.adapter;
    this.#sink = opts.sink;
    this.#isControlAllowed = opts.isControlAllowed ?? (() => false);
    this.#now = opts.now ?? (() => Date.now());
  }

  getByCardId(cardId: string): TerminalSessionRecord | undefined {
    return this.#byCardId.get(cardId);
  }

  getByMsgId(msgId: number): TerminalSessionRecord | undefined {
    return this.#byMsgId.get(msgId);
  }

  async openSession(
    cardId: string,
    chatId: number,
    input: OpenTerminalInput,
    sendCard: (snapshot: TerminalSnapshot) => Promise<number>,
    onSignal?: (result: TerminalSignalResult) => void,
  ): Promise<{ ok: true; msgId: number; snapshot: TerminalSnapshot } | { ok: false; error: string }> {
    const allowControl = Boolean(input.allowControl && this.#isControlAllowed());
    if (input.allowControl && !allowControl) {
      return { ok: false, error: "Remote shell control is disabled in bot-config permissions" };
    }

    const cols = Math.max(TERMINAL_MIN_COLS, Math.min(TERMINAL_MAX_COLS, Math.trunc(input.cols ?? 120)));
    const rows = Math.max(TERMINAL_MIN_ROWS, Math.min(TERMINAL_MAX_ROWS, Math.trunc(input.rows ?? 34)));
    const ttlMs = Math.min(MAX_TTL_MS, Math.max(60_000, (input.timeoutSec ?? DEFAULT_TTL_MS / 1000) * 1000));
    const idleTimeoutSec = Math.max(30, Math.min(86400, Math.trunc(input.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC)));
    const expiresAtMs = this.#now() + ttlMs;
    const shell = (input.shell ?? process.env.SHELL?.split("/").pop() ?? "zsh").slice(0, 32);

    const built = buildWaitingTerminalSnapshot({
      mode: "view",
      allowControl,
      title: input.title ?? `Terminal · ${shell}`,
      cwd: shortenCwd(input.cwd),
      shell,
      cols,
      rows,
      transport: "iroh",
      idleTimeoutSec,
      expiresAt: Math.floor(expiresAtMs / 1000),
    });
    if (!built.ok) return { ok: false, error: built.error };

    const pty = await this.#adapter.open({
      cwd: input.cwd,
      shell,
      command: input.command,
      cols,
      rows,
      tmuxSession: input.tmuxSession,
    });

    const msgId = await sendCard(built.snapshot);
    const nowMs = this.#now();
    const rec: TerminalSessionRecord = {
      cardId,
      chatId,
      msgId,
      pty,
      snapshot: built.snapshot,
      expiresAtMs,
      idleTimeoutMs: idleTimeoutSec * 1000,
      lastActivityMs: nowMs,
      pendingConnectSid: null,
      pendingConnectMode: null,
      pendingConnectCols: cols,
      pendingConnectRows: rows,
      pendingConnectAtMs: 0,
      lastHeartbeatMs: 0,
      outSeq: 0,
      lastInputSeq: null,
      onSignal,
    };

    this.#byMsgId.set(msgId, rec);
    this.#byCardId.set(cardId, rec);

    pty.onOutput((chunk) => {
      rec.lastActivityMs = this.#now();
      if (rec.snapshot.state !== "active" || !rec.snapshot.sid) return;
      void this.#sendOutputChunked(rec, chunk);
    });

    pty.onExit((code) => {
      void this.#terminate(rec, "closed", code);
    });

    return { ok: true, msgId, snapshot: built.snapshot };
  }

  async handleClientAction(chatId: number, msgId: number, payload: unknown): Promise<boolean> {
    const rec = this.#byMsgId.get(msgId);
    if (!rec || rec.chatId !== chatId) return false;
    if (rec.snapshot.state === "closed" || rec.snapshot.state === "cancelled" || rec.snapshot.state === "expired") {
      return true;
    }

    const action = parseTerminalAction(payload);
    if (!action) return true;
    rec.lastActivityMs = this.#now();

    switch (action.action) {
      case "connect": {
        const mode: TerminalMode =
          action.mode === "control" && rec.snapshot.allowControl && this.#isControlAllowed()
            ? "control"
            : "view";
        rec.pendingConnectSid = action.sid;
        rec.pendingConnectMode = mode;
        rec.pendingConnectCols = action.cols;
        rec.pendingConnectRows = action.rows;
        rec.pendingConnectAtMs = this.#now();
        return true;
      }
      case "requestControl": {
        if (
          rec.snapshot.state === "active" &&
          rec.snapshot.sid === action.sid &&
          rec.snapshot.allowControl &&
          this.#isControlAllowed() &&
          rec.snapshot.mode === "view"
        ) {
          rec.snapshot = { ...rec.snapshot, seq: rec.snapshot.seq + 1, mode: "control" };
          rec.lastInputSeq = null;
          await this.#sink.sendSnapshot(rec.chatId, rec.msgId, rec.snapshot, false);
        }
        return true;
      }
      case "returnControl": {
        if (
          rec.snapshot.state === "active" &&
          rec.snapshot.sid === action.sid &&
          rec.snapshot.mode === "control"
        ) {
          rec.snapshot = { ...rec.snapshot, seq: rec.snapshot.seq + 1, mode: "view" };
          rec.lastInputSeq = null;
          await this.#sink.sendSnapshot(rec.chatId, rec.msgId, rec.snapshot, false);
        }
        return true;
      }
      case "disconnect": {
        if (rec.snapshot.state === "active" && rec.snapshot.sid === action.sid) {
          await this.#detachToWaiting(rec);
        }
        return true;
      }
      case "dismiss": {
        await this.#terminate(rec, "cancelled");
        return true;
      }
    }
  }

  async handleRealtimeData(msgId: number, frame: Uint8Array): Promise<boolean> {
    const rec = this.#byMsgId.get(msgId);
    if (!rec) return false;
    if (rec.snapshot.state === "closed" || rec.snapshot.state === "cancelled" || rec.snapshot.state === "expired") {
      return true;
    }

    const decoded = decodeBinaryFrame(frame);
    if (!decoded) return true;

    const nowMs = this.#now();

    if (decoded.type === FRAME_TYPE_CONTROL) {
      const ctrl = decodeControlFrame(frame);
      if (!ctrl) return true;
      const ev = parseTerminalRealtimeEvent(ctrl.payload);
      if (!ev) return true;

      if (ev.t === "hello") {
        if (
          rec.pendingConnectSid === ctrl.sidHex &&
          nowMs - rec.pendingConnectAtMs <= HELLO_TIMEOUT_MS
        ) {
          const grantedMode: TerminalMode =
            rec.pendingConnectMode === "control" && rec.snapshot.allowControl && this.#isControlAllowed()
              ? "control"
              : "view";
          rec.pty.resize(rec.pendingConnectCols, rec.pendingConnectRows);
          rec.snapshot = {
            ...rec.snapshot,
            seq: rec.snapshot.seq + 1,
            state: "active",
            mode: grantedMode,
            sid: ctrl.sidHex,
            cols: rec.pty.cols,
            rows: rec.pty.rows,
          };
          rec.pendingConnectSid = null;
          rec.pendingConnectMode = null;
          rec.lastHeartbeatMs = nowMs;
          rec.lastActivityMs = nowMs;
          rec.outSeq = 0;
          rec.lastInputSeq = null;
          await this.#sink.sendSnapshot(rec.chatId, rec.msgId, rec.snapshot, false);
          await this.#sendFullRedraw(rec);
        }
        return true;
      }

      if (rec.snapshot.state !== "active" || rec.snapshot.sid !== ctrl.sidHex) return true;
      rec.lastHeartbeatMs = nowMs;
      rec.lastActivityMs = nowMs;

      switch (ev.t) {
        case "ping": {
          const pong = encodeControlFrame(ctrl.sidHex, rec.outSeq++, { t: "pong" });
          await this.#sink.sendRealtimeData(rec.msgId, pong);
          return true;
        }
        case "pong":
          return true;
        case "redraw":
          await this.#sendFullRedraw(rec);
          return true;
        case "resize": {
          rec.pty.resize(ev.cols, ev.rows);
          rec.snapshot = { ...rec.snapshot, cols: rec.pty.cols, rows: rec.pty.rows };
          const sizeFrame = encodeControlFrame(ctrl.sidHex, rec.outSeq++, {
            t: "size",
            cols: rec.pty.cols,
            rows: rec.pty.rows,
          });
          await this.#sink.sendRealtimeData(rec.msgId, sizeFrame);
          return true;
        }
        case "mode": {
          if (ev.mode === "control" && rec.snapshot.allowControl && this.#isControlAllowed()) {
            if (rec.snapshot.mode !== "control") {
              rec.snapshot = { ...rec.snapshot, seq: rec.snapshot.seq + 1, mode: "control" };
              rec.lastInputSeq = null;
              await this.#sink.sendSnapshot(rec.chatId, rec.msgId, rec.snapshot, false);
            }
          } else if (ev.mode === "view" && rec.snapshot.mode !== "view") {
            rec.snapshot = { ...rec.snapshot, seq: rec.snapshot.seq + 1, mode: "view" };
            rec.lastInputSeq = null;
            await this.#sink.sendSnapshot(rec.chatId, rec.msgId, rec.snapshot, false);
          }
          return true;
        }
        default:
          return true;
      }
    }

    if (decoded.type === FRAME_TYPE_TERMINAL_IN) {
      if (rec.snapshot.state !== "active" || rec.snapshot.sid !== decoded.sidHex) return true;
      if (rec.snapshot.mode !== "control" || !rec.snapshot.allowControl || !this.#isControlAllowed()) {
        return true;
      }
      rec.lastHeartbeatMs = nowMs;
      rec.lastActivityMs = nowMs;

      // Spec safety rule: if an input sequence gap occurs, stop accepting input immediately and detach.
      if (rec.lastInputSeq !== null) {
        if (decoded.n <= rec.lastInputSeq) {
          return true; // duplicate
        }
        if (decoded.n > rec.lastInputSeq + 1) {
          await this.#detachToWaiting(rec);
          return true;
        }
      }
      rec.lastInputSeq = decoded.n;
      rec.pty.write(decoded.body);
      const ack = encodeControlFrame(decoded.sidHex, rec.outSeq++, { t: "ack", n: decoded.n });
      await this.#sink.sendRealtimeData(rec.msgId, ack);
      return true;
    }

    return true;
  }

  async sweep(): Promise<void> {
    const nowMs = this.#now();
    for (const rec of [...this.#byMsgId.values()]) {
      if (nowMs >= rec.expiresAtMs || nowMs - rec.lastActivityMs >= rec.idleTimeoutMs) {
        await this.#terminate(rec, "expired");
        continue;
      }
      if (rec.snapshot.state === "active" && nowMs - rec.lastHeartbeatMs >= HEARTBEAT_TIMEOUT_MS) {
        await this.#detachToWaiting(rec);
      }
    }
  }

  startSweeper(): void {
    if (!this.#sweepTimer) {
      this.#sweepTimer = setInterval(() => {
        void this.sweep().catch(() => {});
      }, 5_000);
      this.#sweepTimer.unref();
    }
    if (!this.#pingTimer) {
      this.#pingTimer = setInterval(() => {
        for (const rec of this.#byMsgId.values()) {
          if (rec.snapshot.state === "active" && rec.snapshot.sid) {
            const ping = encodeControlFrame(rec.snapshot.sid, rec.outSeq++, { t: "ping" });
            void this.#sink.sendRealtimeData(rec.msgId, ping).catch(() => {});
          }
        }
      }, HEARTBEAT_INTERVAL_MS);
      this.#pingTimer.unref();
    }
  }

  async stopAll(): Promise<void> {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
    for (const rec of [...this.#byMsgId.values()]) {
      await rec.pty.close().catch(() => {});
    }
    this.#byMsgId.clear();
    this.#byCardId.clear();
  }

  async #sendFullRedraw(rec: TerminalSessionRecord): Promise<void> {
    if (rec.snapshot.state !== "active" || !rec.snapshot.sid) return;
    const reset = encodeControlFrame(rec.snapshot.sid, rec.outSeq++, {
      t: "reset",
      cols: rec.pty.cols,
      rows: rec.pty.rows,
    });
    await this.#sink.sendRealtimeData(rec.msgId, reset);
    const bytes = await rec.pty.captureRedraw();
    if (bytes.byteLength > 0) {
      await this.#sendOutputChunked(rec, bytes);
    }
  }

  async #sendOutputChunked(rec: TerminalSessionRecord, bytes: Uint8Array): Promise<void> {
    const sid = rec.snapshot.sid;
    if (rec.snapshot.state !== "active" || !sid) return;
    for (let offset = 0; offset < bytes.byteLength; offset += REALTIME_RECOMMENDED_CHUNK_BYTES) {
      const slice = bytes.subarray(offset, offset + REALTIME_RECOMMENDED_CHUNK_BYTES);
      if (slice.byteLength === 0) continue;
      const frame = encodeTerminalOutputFrame(sid, rec.outSeq++, slice);
      await this.#sink.sendRealtimeData(rec.msgId, frame);
    }
  }

  async #detachToWaiting(rec: TerminalSessionRecord): Promise<void> {
    if (rec.snapshot.state !== "active") return;
    const next: TerminalSnapshot = {
      ...rec.snapshot,
      seq: rec.snapshot.seq + 1,
      state: "waiting",
      mode: "view",
    };
    delete next.sid;
    rec.snapshot = next;
    rec.lastInputSeq = null;
    await this.#sink.sendSnapshot(rec.chatId, rec.msgId, next, false);
  }

  async #terminate(
    rec: TerminalSessionRecord,
    state: TerminalTerminalState,
    exitCode?: number,
  ): Promise<void> {
    if (!this.#byMsgId.has(rec.msgId)) return;
    this.#byMsgId.delete(rec.msgId);
    this.#byCardId.delete(rec.cardId);

    const sid = rec.snapshot.sid;
    if (state === "closed" && sid && exitCode !== undefined) {
      const exitFrame = encodeControlFrame(sid, rec.outSeq++, { t: "exit", code: exitCode });
      await this.#sink.sendRealtimeData(rec.msgId, exitFrame).catch(() => {});
    }

    await rec.pty.close().catch(() => {});
    const closedSnap = buildTerminalClosedSnapshot(rec.snapshot, state, exitCode);
    rec.snapshot = closedSnap;
    await this.#sink.sendSnapshot(rec.chatId, rec.msgId, closedSnap, false);
    rec.onSignal?.(state === "closed" ? { outcome: "closed", exitCode } : { outcome: state });
  }
}
