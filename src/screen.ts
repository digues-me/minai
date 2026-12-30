import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildTerminalScreenSnapshot,
  buildWaitingScreenSnapshot,
  parseScreenAction,
  parseScreenInputEvent,
  parseScreenRealtimeEvent,
  type ScreenFocusRect,
  type ScreenInputEvent,
  type ScreenIntent,
  type ScreenMediaCap,
  type ScreenMode,
  type ScreenSnapshot,
  type ScreenTarget,
  type ScreenTerminalState,
} from "agent-chat-controls";
import {
  decodeControlFrame,
  encodeControlFrame,
  encodeJpegFrame,
  REALTIME_MAX_BODY_BYTES,
} from "webxdc-native";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_TTL_MS = 30 * 60 * 1000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_MS = 30_000;
const MAX_FRAMES_IN_FLIGHT = 2;
const MAX_INPUT_EVENTS_PER_SEC = 120;

export interface ScreenPageMeta {
  readonly origin?: string;
  readonly path?: string;
  readonly width: number;
  readonly height: number;
  readonly focus?: ScreenFocusRect;
}

export interface ScreenScreencastFrame {
  readonly jpegBytes: Uint8Array;
  readonly sessionId: number;
  readonly width: number;
  readonly height: number;
}

export interface ScreenTargetAdapter {
  readonly target: ScreenTarget;
  getPageMeta(): Promise<ScreenPageMeta>;
  startScreencast(
    opts: { maxWidth: number; maxHeight: number; quality: number },
    onFrame: (frame: ScreenScreencastFrame) => void,
  ): Promise<void>;
  ackScreencastFrame(sessionId: number): Promise<void>;
  stopScreencast(): Promise<void>;
  dispatchInput(event: ScreenInputEvent, viewport: { width: number; height: number }): Promise<void>;
  resetInput(): Promise<void>;
}

export interface ScreenTransportSink {
  sendSnapshot(chatId: number, msgId: number, snapshot: ScreenSnapshot, isOpening: boolean): Promise<void>;
  sendRealtimeData(msgId: number, frame: Uint8Array): Promise<void>;
}

export interface ScreenSignalResult {
  readonly outcome: "returned" | "released" | "cancelled" | "expired";
  readonly origin?: string;
  readonly path?: string;
}

export interface ScreenSessionRecord {
  readonly cardId: string;
  readonly chatId: number;
  readonly msgId: number;
  snapshot: ScreenSnapshot;
  readonly expiresAtMs: number;
  pendingConnectSid: string | null;
  pendingConnectMode: ScreenMode | null;
  pendingConnectAtMs: number;
  lastHeartbeatMs: number;
  outSeq: number;
  inSeqBySid: Map<string, number>;
  seenInputIds: Set<number>;
  metaGen: number;
  framesInFlight: Map<number, number>; // outSeq -> cdpSessionId
  selectedMedia: ScreenMediaCap;
  inputWindowStartMs: number;
  inputWindowCount: number;
  signalResolved: boolean;
  onSignal?: (result: ScreenSignalResult) => void;
}

function safeOriginAndPath(rawUrl: string | undefined): { origin?: string; path?: string } {
  if (!rawUrl) return {};
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return {};
    // Never include query strings, fragments, or userinfo.
    return { origin: u.host, path: u.pathname.slice(0, 120) };
  } catch {
    return {};
  }
}

function mapModMask(mods?: readonly string[]): number {
  if (!mods) return 0;
  let mask = 0;
  for (const m of mods) {
    if (m === "alt") mask |= 1;
    else if (m === "ctrl") mask |= 2;
    else if (m === "meta") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

/**
 * Lightweight Chrome DevTools Protocol client over Node 22's built-in WebSocket.
 * Connects only to loopback (127.0.0.1 / localhost) so CDP is never exposed off-box.
 */
export class CdpBrowserAdapter implements ScreenTargetAdapter {
  readonly target: ScreenTarget;
  readonly #cdpBaseUrl: string;
  #ws: WebSocket | null = null;
  #nextId = 1;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #onFrame: ((frame: ScreenScreencastFrame) => void) | null = null;
  readonly #heldButtons = new Set<"left" | "middle" | "right">();
  readonly #heldKeys = new Set<string>();

  constructor(opts: { cdpUrl?: string; target?: ScreenTarget } = {}) {
    const rawUrl = (opts.cdpUrl ?? process.env.MINAI_CDP_URL ?? "http://127.0.0.1:9222").trim();
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new Error("MINAI_CDP_URL must point to loopback (127.0.0.1 or localhost)");
    }
    this.#cdpBaseUrl = rawUrl.replace(/\/$/, "");
    this.target = opts.target ?? { id: "tab-1", kind: "browser-tab", label: "Browser" };
  }

  async #ensureConnected(): Promise<WebSocket> {
    if (this.#ws && this.#ws.readyState === WebSocket.OPEN) return this.#ws;
    const res = await fetch(`${this.#cdpBaseUrl}/json`);
    if (!res.ok) throw new Error(`CDP target list failed (${res.status})`);
    const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) {
      throw new Error("No active Chrome page target found on CDP");
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error("CDP WebSocket connection failed"));
      };
      const cleanup = () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onErr);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onErr);
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === "number") {
          const p = this.#pending.get(msg.id);
          if (!p) return;
          this.#pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
          else p.resolve(msg.result);
        } else if (msg.method === "Page.screencastFrame" && msg.params && this.#onFrame) {
          const dataB64 = String(msg.params.data ?? "");
          const sessionId = Number(msg.params.sessionId ?? 0);
          const meta = (msg.params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
          const jpegBytes = new Uint8Array(Buffer.from(dataB64, "base64"));
          this.#onFrame({
            jpegBytes,
            sessionId,
            width: Math.round(meta.deviceWidth ?? 1280),
            height: Math.round(meta.deviceHeight ?? 800),
          });
        }
      } catch {
        // Ignore malformed CDP message.
      }
    });
    ws.addEventListener("close", () => {
      this.#ws = null;
      for (const [, p] of this.#pending) p.reject(new Error("CDP socket closed"));
      this.#pending.clear();
    });
    this.#ws = ws;
    return ws;
  }

  async #send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const ws = await this.#ensureConnected();
    const id = this.#nextId++;
    return await new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async getPageMeta(): Promise<ScreenPageMeta> {
    const res = (await this.#send("Runtime.evaluate", {
      expression: `(() => {
        const w = Math.max(160, window.innerWidth || 1280);
        const h = Math.max(160, window.innerHeight || 800);
        const el = document.activeElement;
        let focus = null;
        if (el && el !== document.body && el !== document.documentElement) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            focus = {
              x: Math.min(1, Math.max(0, r.left / w)),
              y: Math.min(1, Math.max(0, r.top / h)),
              w: Math.min(1, Math.max(0, r.width / w)),
              h: Math.min(1, Math.max(0, r.height / h)),
            };
          }
        }
        return { url: location.href, width: w, height: h, focus };
      })()`,
      returnByValue: true,
    })) as { result?: { value?: { url?: string; width?: number; height?: number; focus?: ScreenFocusRect | null } } };
    const val = res?.result?.value;
    const { origin, path } = safeOriginAndPath(val?.url);
    return {
      origin,
      path,
      width: Math.min(7680, Math.max(160, Math.round(val?.width ?? 1280))),
      height: Math.min(7680, Math.max(160, Math.round(val?.height ?? 800))),
      ...(val?.focus ? { focus: val.focus } : {}),
    };
  }

  async startScreencast(
    opts: { maxWidth: number; maxHeight: number; quality: number },
    onFrame: (frame: ScreenScreencastFrame) => void,
  ): Promise<void> {
    this.#onFrame = onFrame;
    await this.#send("Page.startScreencast", {
      format: "jpeg",
      quality: Math.min(80, Math.max(20, opts.quality)),
      maxWidth: Math.min(1920, Math.max(320, opts.maxWidth)),
      maxHeight: Math.min(1200, Math.max(240, opts.maxHeight)),
      everyNthFrame: 1,
    });
  }

  async ackScreencastFrame(sessionId: number): Promise<void> {
    await this.#send("Page.screencastFrameAck", { sessionId });
  }

  async stopScreencast(): Promise<void> {
    this.#onFrame = null;
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return;
    await this.#send("Page.stopScreencast").catch(() => {});
  }

  async dispatchInput(event: ScreenInputEvent, viewport: { width: number; height: number }): Promise<void> {
    switch (event.t) {
      case "down": {
        this.#heldButtons.add(event.button);
        await this.#send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: Math.round(event.x * viewport.width),
          y: Math.round(event.y * viewport.height),
          button: event.button,
          clickCount: 1,
        });
        break;
      }
      case "move": {
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.round(event.x * viewport.width),
          y: Math.round(event.y * viewport.height),
        });
        break;
      }
      case "up": {
        this.#heldButtons.delete(event.button);
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: Math.round(event.x * viewport.width),
          y: Math.round(event.y * viewport.height),
          button: event.button,
          clickCount: 1,
        });
        break;
      }
      case "click": {
        const x = Math.round(event.x * viewport.width);
        const y = Math.round(event.y * viewport.height);
        await this.#send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: event.button,
          clickCount: event.count,
        });
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: event.button,
          clickCount: event.count,
        });
        break;
      }
      case "wheel": {
        await this.#send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Math.round(event.x * viewport.width),
          y: Math.round(event.y * viewport.height),
          deltaX: event.dx,
          deltaY: event.dy,
        });
        break;
      }
      case "text": {
        await this.#send("Input.insertText", { text: event.s });
        break;
      }
      case "key": {
        const modifiers = mapModMask(event.mods);
        if (event.phase === "down" || event.phase === "press") {
          this.#heldKeys.add(event.k);
          await this.#send("Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            key: event.k,
            modifiers,
          });
        }
        if (event.phase === "up" || event.phase === "press") {
          this.#heldKeys.delete(event.k);
          await this.#send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: event.k,
            modifiers,
          });
        }
        break;
      }
      case "resetInput": {
        await this.resetInput();
        break;
      }
    }
  }

  async resetInput(): Promise<void> {
    for (const button of [...this.#heldButtons]) {
      this.#heldButtons.delete(button);
      await this.#send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 0,
        y: 0,
        button,
        clickCount: 1,
      }).catch(() => {});
    }
    for (const key of [...this.#heldKeys]) {
      this.#heldKeys.delete(key);
      await this.#send("Input.dispatchKeyEvent", { type: "keyUp", key }).catch(() => {});
    }
  }
}

const execFileAsync = promisify(execFile);

function mapXdotoolKey(k: string): string {
  switch (k) {
    case "Enter":
      return "Return";
    case "Escape":
      return "Escape";
    case "Backspace":
      return "BackSpace";
    case "Tab":
      return "Tab";
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    case " ":
      return "space";
    default:
      return k;
  }
}

/**
 * X11 virtual desktop adapter over Xvfb (e.g. DISPLAY=:99) using `scrot` for JPEG frames
 * and `xdotool` for pointer/keyboard injection.
 */
export class XvfbDesktopAdapter implements ScreenTargetAdapter {
  readonly target: ScreenTarget;
  readonly #display: string;
  readonly #width: number;
  readonly #height: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlight = false;
  #frameId = 0;
  #tmpDir: string | null = null;

  constructor(opts: { display?: string; width?: number; height?: number; target?: ScreenTarget } = {}) {
    this.#display = (opts.display ?? process.env.MINAI_DESKTOP_DISPLAY ?? ":99").trim();
    this.#width = opts.width ?? 1280;
    this.#height = opts.height ?? 800;
    this.target = opts.target ?? { id: "desktop-99", kind: "desktop", label: "Desktop" };
  }

  #env(): NodeJS.ProcessEnv {
    return { ...process.env, DISPLAY: this.#display };
  }

  async getPageMeta(): Promise<ScreenPageMeta> {
    return {
      origin: `desktop ${this.#display}`,
      width: this.#width,
      height: this.#height,
    };
  }

  async startScreencast(
    opts: { maxWidth: number; maxHeight: number; quality: number },
    onFrame: (frame: ScreenScreencastFrame) => void,
  ): Promise<void> {
    await this.stopScreencast();
    this.#tmpDir = mkdtempSync(join(tmpdir(), "minai-xvfb-"));
    const outPath = join(this.#tmpDir, "frame.jpg");
    const quality = String(Math.min(75, Math.max(25, opts.quality)));
    const captureOnce = async () => {
      if (this.#inFlight || !this.#tmpDir) return;
      this.#inFlight = true;
      try {
        await execFileAsync("scrot", ["-o", "-q", quality, outPath], { env: this.#env(), timeout: 3000 });
        const bytes = new Uint8Array(readFileSync(outPath));
        onFrame({
          jpegBytes: bytes,
          sessionId: ++this.#frameId,
          width: this.#width,
          height: this.#height,
        });
      } catch {
        // Ignore transient capture failure.
      } finally {
        this.#inFlight = false;
      }
    };
    void captureOnce();
    this.#timer = setInterval(() => void captureOnce(), 350);
  }

  async ackScreencastFrame(_sessionId: number): Promise<void> {
    // Polling-based capture; no CDP ack needed.
  }

  async stopScreencast(): Promise<void> {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#tmpDir) {
      try {
        rmSync(this.#tmpDir, { recursive: true, force: true });
      } catch {}
      this.#tmpDir = null;
    }
  }

  async dispatchInput(event: ScreenInputEvent, viewport: { width: number; height: number }): Promise<void> {
    const env = this.#env();
    const x = String(Math.round(("x" in event ? event.x : 0) * viewport.width));
    const y = String(Math.round(("y" in event ? event.y : 0) * viewport.height));
    const btn = (b: "left" | "middle" | "right") => (b === "left" ? "1" : b === "middle" ? "2" : "3");

    switch (event.t) {
      case "down":
        await execFileAsync("xdotool", ["mousemove", "--sync", x, y, "mousedown", btn(event.button)], { env }).catch(() => {});
        break;
      case "move":
        await execFileAsync("xdotool", ["mousemove", x, y], { env }).catch(() => {});
        break;
      case "up":
        await execFileAsync("xdotool", ["mousemove", "--sync", x, y, "mouseup", btn(event.button)], { env }).catch(() => {});
        break;
      case "click":
        await execFileAsync(
          "xdotool",
          ["mousemove", "--sync", x, y, "click", "--repeat", String(event.count), btn(event.button)],
          { env },
        ).catch(() => {});
        break;
      case "wheel": {
        const scrollBtn = event.dy >= 0 ? "5" : "4";
        const clicks = String(Math.min(8, Math.max(1, Math.round(Math.abs(event.dy) / 40))));
        await execFileAsync("xdotool", ["mousemove", x, y, "click", "--repeat", clicks, scrollBtn], { env }).catch(() => {});
        break;
      }
      case "text":
        await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--", event.s], { env }).catch(() => {});
        break;
      case "key": {
        const parts = [...(event.mods ?? []).map((m) => (m === "meta" ? "super" : m)), mapXdotoolKey(event.k)];
        const combo = parts.join("+");
        const cmd = event.phase === "down" ? "keydown" : event.phase === "up" ? "keyup" : "key";
        await execFileAsync("xdotool", [cmd, combo], { env }).catch(() => {});
        break;
      }
      case "resetInput":
        await this.resetInput();
        break;
    }
  }

  async resetInput(): Promise<void> {
    const env = this.#env();
    await execFileAsync("xdotool", ["mouseup", "1", "mouseup", "2", "mouseup", "3"], { env }).catch(() => {});
  }
}

export class ScreenManager {
  readonly #browserAdapter: ScreenTargetAdapter;
  readonly #desktopAdapter: ScreenTargetAdapter;
  readonly #now: () => number;
  readonly #sessionsByMsgId = new Map<number, ScreenSessionRecord>();
  readonly #sessionsByCardId = new Map<string, ScreenSessionRecord>();
  #sweepTimer: ReturnType<typeof setInterval> | null = null;
  #sink: ScreenTransportSink | null = null;

  constructor(opts: { adapter?: ScreenTargetAdapter; desktopAdapter?: ScreenTargetAdapter; now?: () => number } = {}) {
    this.#browserAdapter = opts.adapter ?? new CdpBrowserAdapter();
    this.#desktopAdapter = opts.desktopAdapter ?? new XvfbDesktopAdapter();
    this.#now = opts.now ?? (() => Date.now());
  }

  #adapterFor(kind: ScreenTarget["kind"]): ScreenTargetAdapter {
    return kind === "desktop" ? this.#desktopAdapter : this.#browserAdapter;
  }

  attachSink(sink: ScreenTransportSink): void {
    this.#sink = sink;
  }

  startSweeper(): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      void this.sweep();
    }, 5_000);
    this.#sweepTimer.unref?.();
  }

  stopSweeper(): void {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
  }

  /**
   * Hard exclusive lock: returns true whenever any non-terminal session has `mode === "control"`
   * (including while temporarily disconnected in `waiting`). Agent browser/desktop tools MUST check this.
   */
  isUserInControl(): boolean {
    for (const session of this.#sessionsByMsgId.values()) {
      const s = session.snapshot.state;
      if ((s === "waiting" || s === "active") && session.snapshot.mode === "control") {
        return true;
      }
    }
    return false;
  }

  getByMsgId(msgId: number): ScreenSessionRecord | undefined {
    return this.#sessionsByMsgId.get(msgId);
  }

  getByCardId(cardId: string): ScreenSessionRecord | undefined {
    return this.#sessionsByCardId.get(cardId);
  }

  createWaitingSnapshot(opts: {
    intent?: ScreenIntent;
    allowControl?: boolean;
    targetKind?: ScreenTarget["kind"];
    title?: string;
    reason: string;
    taskId?: string;
    timeoutSec?: number;
    viewport?: { width: number; height: number };
  }): { ok: true; snapshot: ScreenSnapshot; expiresAtMs: number } | { ok: false; error: string } {
    const adapter = this.#adapterFor(opts.targetKind ?? "browser-tab");
    const ttlMs = Math.min(
      MAX_TTL_MS,
      Math.max(30_000, (opts.timeoutSec ?? DEFAULT_TTL_MS / 1000) * 1000),
    );
    const expiresAtMs = this.#now() + ttlMs;
    const built = buildWaitingScreenSnapshot({
      intent: opts.intent ?? "intervention",
      mode: "view",
      allowControl: opts.allowControl ?? true,
      automation: (opts.intent ?? "intervention") === "intervention" ? "paused" : "running",
      target: adapter.target,
      title: opts.title,
      reason: opts.reason,
      viewport: opts.viewport ?? { width: 1280, height: 800 },
      taskId: opts.taskId,
      expiresAt: Math.floor(expiresAtMs / 1000),
    });
    if (!built.ok) return built;
    return { ok: true, snapshot: built.snapshot, expiresAtMs };
  }

  registerSession(opts: {
    cardId: string;
    chatId: number;
    msgId: number;
    snapshot: ScreenSnapshot;
    expiresAtMs: number;
    onSignal?: (result: ScreenSignalResult) => void;
  }): ScreenSessionRecord {
    const rec: ScreenSessionRecord = {
      cardId: opts.cardId,
      chatId: opts.chatId,
      msgId: opts.msgId,
      snapshot: opts.snapshot,
      expiresAtMs: opts.expiresAtMs,
      pendingConnectSid: null,
      pendingConnectMode: null,
      pendingConnectAtMs: 0,
      lastHeartbeatMs: 0,
      outSeq: 0,
      inSeqBySid: new Map(),
      seenInputIds: new Set(),
      metaGen: 1,
      framesInFlight: new Map(),
      selectedMedia: "jpeg",
      inputWindowStartMs: 0,
      inputWindowCount: 0,
      signalResolved: false,
      onSignal: opts.onSignal,
    };
    this.#sessionsByMsgId.set(opts.msgId, rec);
    this.#sessionsByCardId.set(opts.cardId, rec);
    return rec;
  }

  async #publishSnapshot(session: ScreenSessionRecord, next: ScreenSnapshot): Promise<void> {
    session.snapshot = next;
    await this.#sink?.sendSnapshot(session.chatId, session.msgId, next, false);
  }

  async #resolveSignalOnce(session: ScreenSessionRecord, outcome: ScreenSignalResult["outcome"]): Promise<void> {
    if (session.signalResolved) return;
    session.signalResolved = true;
    let origin: string | undefined;
    let path: string | undefined;
    if (outcome === "returned" || outcome === "released") {
      try {
        const meta = await this.#adapterFor(session.snapshot.target.kind).getPageMeta();
        origin = meta.origin;
        path = meta.path;
      } catch {
        // Page metadata is best-effort on resume.
      }
    }
    session.onSignal?.({ outcome, origin, path });
  }

  async #terminateSession(session: ScreenSessionRecord, state: ScreenTerminalState): Promise<void> {
    const adapter = this.#adapterFor(session.snapshot.target.kind);
    await adapter.resetInput().catch(() => {});
    await adapter.stopScreencast().catch(() => {});
    session.framesInFlight.clear();
    session.pendingConnectSid = null;
    session.pendingConnectMode = null;
    const terminal = buildTerminalScreenSnapshot(session.snapshot, state);
    await this.#publishSnapshot(session, terminal);
    this.#sessionsByMsgId.delete(session.msgId);
    this.#sessionsByCardId.delete(session.cardId);
    const outcome = state === "released" ? "released" : state === "cancelled" ? "cancelled" : "expired";
    await this.#resolveSignalOnce(session, outcome);
  }

  async #pauseToWaiting(session: ScreenSessionRecord): Promise<void> {
    const adapter = this.#adapterFor(session.snapshot.target.kind);
    await adapter.resetInput().catch(() => {});
    await adapter.stopScreencast().catch(() => {});
    session.framesInFlight.clear();
    const keepControl = session.snapshot.mode === "control";
    const next: ScreenSnapshot = {
      ...session.snapshot,
      seq: session.snapshot.seq + 1,
      state: "waiting",
      mode: keepControl ? "control" : "view",
      automation: keepControl ? "paused" : session.snapshot.automation,
    };
    delete next.sid;
    await this.#publishSnapshot(session, next);
  }

  async #sendMeta(session: ScreenSessionRecord): Promise<void> {
    if (!session.snapshot.sid || !this.#sink) return;
    try {
      const meta = await this.#adapterFor(session.snapshot.target.kind).getPageMeta();
      session.metaGen += 1;
      const frame = encodeControlFrame(session.snapshot.sid, ++session.outSeq, {
        t: "meta",
        gen: session.metaGen,
        w: meta.width,
        h: meta.height,
        ...(meta.origin ? { origin: meta.origin } : {}),
        ...(meta.focus ? { focus: meta.focus } : {}),
      });
      await this.#sink.sendRealtimeData(session.msgId, frame);
    } catch {
      // Best-effort meta update.
    }
  }

  async #startStreaming(session: ScreenSessionRecord, maxW = 1280, maxH = 800): Promise<void> {
    if (!session.snapshot.sid || !this.#sink) return;
    const activeSid = session.snapshot.sid;
    const adapter = this.#adapterFor(session.snapshot.target.kind);
    let quality = 55;
    await adapter.startScreencast(
      { maxWidth: maxW, maxHeight: maxH, quality },
      (frame) => {
        if (session.snapshot.state !== "active" || session.snapshot.sid !== activeSid) return;
        if (session.framesInFlight.size >= MAX_FRAMES_IN_FLIGHT) {
          void adapter.ackScreencastFrame(frame.sessionId).catch(() => {});
          return;
        }
        if (frame.jpegBytes.byteLength > REALTIME_MAX_BODY_BYTES) {
          // Drop oversize frame and lower quality for next capture.
          quality = Math.max(25, quality - 10);
          void adapter.ackScreencastFrame(frame.sessionId).catch(() => {});
          return;
        }
        const seq = ++session.outSeq;
        session.framesInFlight.set(seq, frame.sessionId);
        const packet = encodeJpegFrame(activeSid, seq, frame.jpegBytes);
        void this.#sink?.sendRealtimeData(session.msgId, packet).catch(() => {
          session.framesInFlight.delete(seq);
          void adapter.ackScreencastFrame(frame.sessionId).catch(() => {});
        });
      },
    );
    await this.#sendMeta(session);
  }

  async handleClientAction(chatId: number, msgId: number, payload: unknown): Promise<boolean> {
    const session = this.#sessionsByMsgId.get(msgId);
    if (!session || session.chatId !== chatId) return false;
    if (session.snapshot.state === "released" || session.snapshot.state === "cancelled" || session.snapshot.state === "expired") {
      return false;
    }

    const action = parseScreenAction(payload);
    if (!action) return false;

    if (this.#now() >= session.expiresAtMs) {
      await this.#terminateSession(session, "expired");
      return true;
    }

    switch (action.action) {
      case "connect": {
        if (action.mode === "control" && !session.snapshot.allowControl) return false;
        session.pendingConnectSid = action.sid;
        session.pendingConnectMode = action.mode;
        session.pendingConnectAtMs = this.#now();
        return true;
      }
      case "requestControl": {
        if (
          session.snapshot.state !== "active" ||
          !session.snapshot.allowControl ||
          session.snapshot.sid !== action.sid
        ) {
          return false;
        }
        await this.#publishSnapshot(session, {
          ...session.snapshot,
          seq: session.snapshot.seq + 1,
          mode: "control",
          automation: "paused",
        });
        return true;
      }
      case "returnControl": {
        if (session.snapshot.mode !== "control") return false;
        if (session.snapshot.sid && session.snapshot.sid !== action.sid) return false;
        await this.#adapterFor(session.snapshot.target.kind).resetInput().catch(() => {});
        // B1: returning control resumes automation while keeping the live view open.
        await this.#publishSnapshot(session, {
          ...session.snapshot,
          seq: session.snapshot.seq + 1,
          mode: "view",
          automation: "running",
        });
        await this.#resolveSignalOnce(session, "returned");
        return true;
      }
      case "disconnect": {
        if (session.snapshot.state !== "active" || session.snapshot.sid !== action.sid) return false;
        await this.#pauseToWaiting(session);
        return true;
      }
      case "release": {
        if (session.snapshot.sid && session.snapshot.sid !== action.sid) return false;
        await this.#terminateSession(session, "released");
        return true;
      }
      case "dismiss": {
        await this.#terminateSession(session, "cancelled");
        return true;
      }
    }
  }

  async handleRealtimeData(msgId: number, raw: Uint8Array): Promise<boolean> {
    const session = this.#sessionsByMsgId.get(msgId);
    if (!session) return false;

    const decoded = decodeControlFrame(raw);
    if (!decoded) return false;

    const prevIn = session.inSeqBySid.get(decoded.sidHex);
    if (prevIn !== undefined && decoded.n <= prevIn) return false;
    session.inSeqBySid.set(decoded.sidHex, decoded.n);

    const now = this.#now();
    if (now >= session.expiresAtMs) {
      await this.#terminateSession(session, "expired");
      return true;
    }

    const rtEvent = parseScreenRealtimeEvent(decoded.payload);
    if (rtEvent) {
      switch (rtEvent.t) {
        case "hello": {
          const matchesPending =
            session.pendingConnectSid === decoded.sidHex &&
            now - session.pendingConnectAtMs <= HELLO_TIMEOUT_MS;
          const matchesActive = session.snapshot.state === "active" && session.snapshot.sid === decoded.sidHex;
          if (!matchesPending && !matchesActive) return false;

          const grantedMode: ScreenMode =
            matchesPending && session.pendingConnectMode
              ? session.pendingConnectMode
              : session.snapshot.mode;
          session.pendingConnectSid = null;
          session.pendingConnectMode = null;
          session.lastHeartbeatMs = now;
          session.selectedMedia = rtEvent.caps.includes("jpeg") ? "jpeg" : "webrtc";

          const next: ScreenSnapshot = {
            ...session.snapshot,
            seq: session.snapshot.seq + 1,
            state: "active",
            sid: decoded.sidHex,
            mode: grantedMode,
            automation: grantedMode === "control" ? "paused" : session.snapshot.automation,
          };
          await this.#publishSnapshot(session, next);
          await this.#startStreaming(session, rtEvent.maxW ?? 1280, rtEvent.maxH ?? 800);
          return true;
        }
        case "ping": {
          if (session.snapshot.state !== "active" || session.snapshot.sid !== decoded.sidHex) return false;
          session.lastHeartbeatMs = now;
          if (this.#sink) {
            const pong = encodeControlFrame(decoded.sidHex, ++session.outSeq, { t: "pong" });
            await this.#sink.sendRealtimeData(session.msgId, pong);
          }
          return true;
        }
        case "bye": {
          if (session.snapshot.state !== "active" || session.snapshot.sid !== decoded.sidHex) return false;
          await this.#pauseToWaiting(session);
          return true;
        }
        case "ack": {
          if (session.snapshot.state !== "active" || session.snapshot.sid !== decoded.sidHex) return false;
          session.lastHeartbeatMs = now;
          const cdpSid = session.framesInFlight.get(rtEvent.n);
          if (cdpSid !== undefined) {
            session.framesInFlight.delete(rtEvent.n);
            await this.#adapterFor(session.snapshot.target.kind).ackScreencastFrame(cdpSid).catch(() => {});
          }
          return true;
        }
        case "mode": {
          if (session.snapshot.state !== "active" || session.snapshot.sid !== decoded.sidHex) return false;
          session.lastHeartbeatMs = now;
          if (rtEvent.mode === "control") {
            if (!session.snapshot.allowControl) return false;
            await this.#publishSnapshot(session, {
              ...session.snapshot,
              seq: session.snapshot.seq + 1,
              mode: "control",
              automation: "paused",
            });
          } else {
            await this.#adapterFor(session.snapshot.target.kind).resetInput().catch(() => {});
            await this.#publishSnapshot(session, {
              ...session.snapshot,
              seq: session.snapshot.seq + 1,
              mode: "view",
              automation: "running",
            });
            await this.#resolveSignalOnce(session, "returned");
          }
          return true;
        }
        default:
          return true;
      }
    }

    const inputEvent = parseScreenInputEvent(decoded.payload);
    if (!inputEvent) return false;
    if (
      session.snapshot.state !== "active" ||
      session.snapshot.mode !== "control" ||
      session.snapshot.sid !== decoded.sidHex
    ) {
      return false;
    }

    session.lastHeartbeatMs = now;

    // Rate-limit incoming input events.
    if (now - session.inputWindowStartMs >= 1_000) {
      session.inputWindowStartMs = now;
      session.inputWindowCount = 0;
    }
    session.inputWindowCount += 1;
    if (session.inputWindowCount > MAX_INPUT_EVENTS_PER_SEC) return false;

    // Drop stale viewport generation pointer events.
    if ("gen" in inputEvent && inputEvent.gen !== undefined && inputEvent.gen < session.metaGen) {
      return false;
    }
    // Deduplicate discrete input events with an id.
    if ("id" in inputEvent && inputEvent.id !== undefined) {
      if (session.seenInputIds.has(inputEvent.id)) return false;
      session.seenInputIds.add(inputEvent.id);
      if (session.seenInputIds.size > 500) {
        const first = session.seenInputIds.values().next().value;
        if (first !== undefined) session.seenInputIds.delete(first);
      }
    }

    await this.#adapterFor(session.snapshot.target.kind).dispatchInput(inputEvent, session.snapshot.viewport);
    return true;
  }

  async sweep(): Promise<void> {
    const now = this.#now();
    for (const session of [...this.#sessionsByMsgId.values()]) {
      if (now >= session.expiresAtMs) {
        await this.#terminateSession(session, "expired");
        continue;
      }
      if (
        session.snapshot.state === "active" &&
        session.lastHeartbeatMs > 0 &&
        now - session.lastHeartbeatMs > HEARTBEAT_TIMEOUT_MS
      ) {
        await this.#pauseToWaiting(session);
      }
    }
  }
}
