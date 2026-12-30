import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TerminalSnapshot } from "agent-chat-controls";
import {
  decodeControlFrame,
  decodeTerminalOutputFrame,
  encodeControlFrame,
  encodeTerminalInputFrame,
} from "webxdc-native";
import {
  TerminalManager,
  type TerminalPtyAdapter,
  type TerminalPtySession,
} from "../src/terminal.ts";

class FakePtyAdapter implements TerminalPtyAdapter {
  writes: string[] = [];
  resized: Array<{ cols: number; rows: number }> = [];
  closed = false;
  #onOutput: ((chunk: Uint8Array) => void) | null = null;
  #onExit: ((code: number) => void) | null = null;
  #cols = 120;
  #rows = 34;

  emitOutput(text: string): void {
    this.#onOutput?.(new TextEncoder().encode(text));
  }

  emitExit(code: number): void {
    this.#onExit?.(code);
  }

  async open(opts: { cols: number; rows: number }): Promise<TerminalPtySession> {
    this.#cols = opts.cols;
    this.#rows = opts.rows;
    const self = this;
    return {
      get cols() {
        return self.#cols;
      },
      get rows() {
        return self.#rows;
      },
      ownsProcess: true,
      onOutput(cb) {
        self.#onOutput = cb;
      },
      onExit(cb) {
        self.#onExit = cb;
      },
      write(chunk) {
        self.writes.push(new TextDecoder().decode(chunk));
      },
      resize(cols, rows) {
        self.#cols = cols;
        self.#rows = rows;
        self.resized.push({ cols, rows });
      },
      async captureRedraw() {
        return new TextEncoder().encode("redraw-screen\r\n");
      },
      async close() {
        self.closed = true;
      },
    };
  }
}

describe("TerminalManager", () => {
  it("handles waiting -> connect -> hello -> redraw -> control input -> packet-loss detach -> exit", async () => {
    let nowMs = 1_700_000_000_000;
    const snapshots: TerminalSnapshot[] = [];
    const realtimeFrames: Uint8Array[] = [];
    const pty = new FakePtyAdapter();

    const manager = new TerminalManager({
      adapter: pty,
      sink: {
        sendSnapshot: async (_chatId, _msgId, snapshot) => {
          snapshots.push(snapshot);
        },
        sendRealtimeData: async (_msgId, frame) => {
          realtimeFrames.push(frame);
        },
      },
      isControlAllowed: () => true,
      now: () => nowMs,
    });

    const opened = await manager.openSession(
      "term:1",
      10,
      { title: "Build", cwd: "/tmp/app", shell: "zsh", allowControl: true },
      async (snap) => {
        snapshots.push(snap);
        return 201;
      },
    );
    assert.equal(opened.ok, true);

    const sid = "0123456789abcdef0123456789abcdef";
    await manager.handleClientAction(10, 201, {
      v: 1,
      action: "connect",
      sid,
      mode: "control",
      cols: 100,
      rows: 30,
    });

    // Realtime hello activates session and sends reset + redraw
    await manager.handleRealtimeData(201, encodeControlFrame(sid, 0, { t: "hello" }));
    assert.equal(snapshots.at(-1)?.state, "active");
    assert.equal(snapshots.at(-1)?.mode, "control");
    assert.deepEqual(pty.resized, [{ cols: 100, rows: 30 }]);

    const resetCtrl = decodeControlFrame(realtimeFrames[0]!);
    assert.deepEqual(resetCtrl?.payload, { t: "reset", cols: 100, rows: 30 });
    const redrawOut = decodeTerminalOutputFrame(realtimeFrames[1]!);
    assert.equal(new TextDecoder().decode(redrawOut!.body), "redraw-screen\r\n");

    // In-order input writes to PTY and acks
    await manager.handleRealtimeData(201, encodeTerminalInputFrame(sid, 1, new TextEncoder().encode("ls\r")));
    assert.deepEqual(pty.writes, ["ls\r"]);
    const ackCtrl = decodeControlFrame(realtimeFrames.at(-1)!);
    assert.deepEqual(ackCtrl?.payload, { t: "ack", n: 1 });

    // Input sequence gap (1 -> 3) immediately detaches to waiting without writing
    await manager.handleRealtimeData(201, encodeTerminalInputFrame(sid, 3, new TextEncoder().encode("rm\r")));
    assert.deepEqual(pty.writes, ["ls\r"]);
    assert.equal(snapshots.at(-1)?.state, "waiting");

    // Process exit publishes closed with exitCode
    pty.emitExit(0);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(snapshots.at(-1)?.state, "closed");
    assert.equal(snapshots.at(-1)?.exitCode, 0);
  });

  it("refuses allowControl when remote shell permission is disabled", async () => {
    const manager = new TerminalManager({
      adapter: new FakePtyAdapter(),
      sink: {
        sendSnapshot: async () => {},
        sendRealtimeData: async () => {},
      },
      isControlAllowed: () => false,
    });
    const res = await manager.openSession(
      "term:2",
      10,
      { cwd: "/tmp", allowControl: true },
      async () => 202,
    );
    assert.equal(res.ok, false);
  });
});
