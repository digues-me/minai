import assert from "node:assert/strict";
import test from "node:test";
import type { ScreenInputEvent, ScreenSnapshot } from "agent-chat-controls";
import { decodeControlFrame, decodeJpegFrame, encodeControlFrame } from "webxdc-native";
import {
  ScreenManager,
  type ScreenScreencastFrame,
  type ScreenSignalResult,
  type ScreenTargetAdapter,
} from "../src/screen.ts";

class FakeTargetAdapter implements ScreenTargetAdapter {
  readonly target = { id: "tab-1", kind: "browser-tab" as const, label: "GitHub" };
  onFrame: ((frame: ScreenScreencastFrame) => void) | null = null;
  acked: number[] = [];
  inputs: ScreenInputEvent[] = [];
  resetCount = 0;
  stoppedCount = 0;

  async getPageMeta() {
    return {
      origin: "github.com",
      path: "/login/two-factor",
      width: 1280,
      height: 800,
      focus: { x: 0.3, y: 0.4, w: 0.4, h: 0.06 },
    };
  }

  async startScreencast(
    _opts: { maxWidth: number; maxHeight: number; quality: number },
    onFrame: (frame: ScreenScreencastFrame) => void,
  ): Promise<void> {
    this.onFrame = onFrame;
  }

  async ackScreencastFrame(sessionId: number): Promise<void> {
    this.acked.push(sessionId);
  }

  async stopScreencast(): Promise<void> {
    this.onFrame = null;
    this.stoppedCount += 1;
  }

  async dispatchInput(event: ScreenInputEvent): Promise<void> {
    this.inputs.push(event);
  }

  async resetInput(): Promise<void> {
    this.resetCount += 1;
  }
}

test("ScreenManager lifecycle: connect -> control lock -> input -> returnControl keeps view open -> release", async () => {
  let now = 1_700_000_000_000;
  const adapter = new FakeTargetAdapter();
  const manager = new ScreenManager({ adapter, now: () => now });
  const snapshots: ScreenSnapshot[] = [];
  const rtFrames: Uint8Array[] = [];
  const signals: ScreenSignalResult[] = [];

  manager.attachSink({
    sendSnapshot: async (_chatId, _msgId, snap) => {
      snapshots.push(snap);
    },
    sendRealtimeData: async (_msgId, frame) => {
      rtFrames.push(frame);
    },
  });

  const created = manager.createWaitingSnapshot({
    title: "Sign in to GitHub",
    reason: "2FA prompt requires manual confirmation",
    timeoutSec: 600,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  manager.registerSession({
    cardId: "screen:1",
    chatId: 10,
    msgId: 100,
    snapshot: created.snapshot,
    expiresAtMs: created.expiresAtMs,
    onSignal: (res) => signals.push(res),
  });

  assert.equal(manager.isUserInControl(), false);

  const sid = "0123456789abcdef0123456789abcdef";
  assert.equal(
    await manager.handleClientAction(10, 100, { v: 1, action: "connect", sid, mode: "control" }),
    true,
  );
  // Handshake completes on hello
  assert.equal(
    await manager.handleRealtimeData(
      100,
      encodeControlFrame(sid, 1, { t: "hello", v: 1, caps: ["jpeg"], maxW: 1280, maxH: 800 }),
    ),
    true,
  );

  assert.equal(manager.isUserInControl(), true);
  assert.equal(snapshots.at(-1)?.state, "active");
  assert.equal(snapshots.at(-1)?.mode, "control");
  assert.equal(snapshots.at(-1)?.automation, "paused");

  // Meta frame sent with safe origin + focus
  const metaFrame = decodeControlFrame(rtFrames[0]!);
  assert.ok(metaFrame);
  assert.equal((metaFrame.payload as { origin?: string }).origin, "github.com");

  // Screencast emits a JPEG frame -> encoded as 0x04 -> client ack triggers CDP ack
  adapter.onFrame?.({
    jpegBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    sessionId: 7,
    width: 1280,
    height: 800,
  });
  const jpegFrame = decodeJpegFrame(rtFrames[1]!);
  assert.ok(jpegFrame);
  await manager.handleRealtimeData(100, encodeControlFrame(sid, 2, { t: "ack", n: jpegFrame.n }));
  assert.deepEqual(adapter.acked, [7]);

  // Input accepted in control mode, deduplicated by id
  await manager.handleRealtimeData(
    100,
    encodeControlFrame(sid, 3, { t: "click", x: 0.5, y: 0.5, button: "left", count: 1, gen: 2, id: 1 }),
  );
  await manager.handleRealtimeData(
    100,
    encodeControlFrame(sid, 4, { t: "click", x: 0.5, y: 0.5, button: "left", count: 1, gen: 2, id: 1 }),
  );
  assert.equal(adapter.inputs.length, 1);

  // B1: returnControl unlocks browser, resumes automation, resolves signal with safe origin/path, keeps view active
  assert.equal(await manager.handleClientAction(10, 100, { v: 1, action: "returnControl", sid }), true);
  assert.equal(manager.isUserInControl(), false);
  assert.equal(snapshots.at(-1)?.state, "active");
  assert.equal(snapshots.at(-1)?.mode, "view");
  assert.equal(snapshots.at(-1)?.automation, "running");
  assert.equal(adapter.resetCount, 1);
  assert.deepEqual(signals, [{ outcome: "returned", origin: "github.com", path: "/login/two-factor" }]);

  // Input dropped while in view mode
  await manager.handleRealtimeData(
    100,
    encodeControlFrame(sid, 5, { t: "text", s: "should-not-pass", id: 2 }),
  );
  assert.equal(adapter.inputs.length, 1);

  // Release terminates session cleanly
  assert.equal(await manager.handleClientAction(10, 100, { v: 1, action: "release", sid }), true);
  assert.equal(snapshots.at(-1)?.state, "released");
  assert.equal(manager.getByMsgId(100), undefined);

  // Heartbeat / expiry sweep check on a second session
  const created2 = manager.createWaitingSnapshot({ reason: "CAPTCHA", timeoutSec: 60 });
  assert.equal(created2.ok, true);
  if (!created2.ok) return;
  manager.registerSession({
    cardId: "screen:2",
    chatId: 10,
    msgId: 101,
    snapshot: created2.snapshot,
    expiresAtMs: created2.expiresAtMs,
  });
  await manager.handleClientAction(10, 101, { v: 1, action: "connect", sid, mode: "control" });
  await manager.handleRealtimeData(101, encodeControlFrame(sid, 1, { t: "hello", v: 1, caps: ["jpeg"] }));
  now += 20_000; // > 15 s heartbeat timeout
  await manager.sweep();
  assert.equal(snapshots.at(-1)?.state, "waiting");
  assert.equal(snapshots.at(-1)?.mode, "control");
  assert.equal(manager.isUserInControl(), true); // stays locked until returned/released/expired

  now += 60_000; // past expiresAt
  await manager.sweep();
  assert.equal(snapshots.at(-1)?.state, "expired");
  assert.equal(manager.isUserInControl(), false);
});
