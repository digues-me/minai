import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildOpenApprovalSnapshot,
  buildOpenQuestionSnapshot,
  buildStatusUpdateEnvelope,
  buildTerminalSnapshot,
  getAskXdcBuffer,
  parseIncomingAction,
  utf8ByteLength,
} from "../src/ask.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  getPresenceXdcBuffer,
} from "../src/presence.ts";
import {
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
  parseIncomingBotConfigAction,
} from "../src/bot-config.ts";
import {
  buildAssistantTaskEnvelope,
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  getAssistantTaskXdcBuffer,
  isIncomingTaskStopAction,
} from "../src/assistant-task.ts";
import { alwaysAllowSettingId } from "../src/approvals.ts";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

test("wire goldens: vendored .xdc pack SHA-256 locks", () => {
  // presence-v1.presence.xdc MUST NEVER change bytes silently (rotates Iroh gossip topics).
  assert.equal(
    sha256Hex(getPresenceXdcBuffer()),
    "3e0f944be4e96f53f20a92141e36a96fc5ce23fa727b04594e29d19315bf7f57",
  );
  assert.equal(
    sha256Hex(getBotConfigXdcBuffer()),
    "2ad359e6dc5c881282574a67ca30ae5554608281a6a50d0c8ec4941a16c72bee",
  );
  assert.equal(
    sha256Hex(getAssistantTaskXdcBuffer()),
    "7a0811a82c20adce37a3612ef4ff75a16d37cd6908be9968b281e3f4c75ad9ff",
  );
  assert.equal(
    sha256Hex(getAskXdcBuffer()),
    "9ec4299f02c3f04c0986a7ad3d59536511ff749dbaf79017e0fafaef9e382ada",
  );
});

test("wire goldens: ask v1 question, approval, terminal envelopes and inbound action parsing", () => {
  const built = buildOpenQuestionSnapshot({
    title: "Deploy check",
    prompt: "Proceed with release?",
    options: [
      { id: "yes", label: "Yes", style: "primary" },
      { id: "no", label: "No", style: "destructive" },
    ],
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const openEnv = buildStatusUpdateEnvelope(built.snapshot, { isOpening: true });
  assert.deepEqual(openEnv, {
    payload: {
      v: 1,
      seq: 1,
      state: "open",
      kind: "question",
      title: "Deploy check",
      prompt: "Proceed with release?",
      selection: "single",
      options: [
        { id: "yes", label: "Yes", style: "primary" },
        { id: "no", label: "No", style: "destructive" },
      ],
      allowFreeText: false,
    },
    summary: "Proceed with release?",
    document: "Deploy check",
    notify: { "*": "Proceed with release?" },
  });
  assert.ok(utf8ByteLength(openEnv) <= 8192);

  const action = parseIncomingAction({ v: 1, seq: 1, action: "answer", options: ["yes"] }, built.snapshot);
  assert.deepEqual(action, { action: "answer", seq: 1, options: ["yes"] });
  const term = buildTerminalSnapshot(built.snapshot, { state: "answered", options: ["yes"] });
  const termEnv = buildStatusUpdateEnvelope(term, { isOpening: false });
  assert.deepEqual(termEnv, {
    payload: {
      v: 1,
      seq: 2,
      state: "answered",
      kind: "question",
      title: "Deploy check",
      prompt: "Proceed with release?",
      selection: "single",
      options: [
        { id: "yes", label: "Yes", style: "primary" },
        { id: "no", label: "No", style: "destructive" },
      ],
      allowFreeText: false,
      answer: { options: ["yes"] },
    },
    summary: "Answered: Yes",
    document: "Deploy check",
  });

  const approval = buildOpenApprovalSnapshot({
    title: "Run shell",
    prompt: "Allow bash command?",
    details: "git status",
    approveLabel: "Allow",
    denyLabel: "Deny",
  });
  assert.equal(approval.ok, true);
  if (!approval.ok) return;
  const approvalEnv = buildStatusUpdateEnvelope(approval.snapshot, { isOpening: true });
  assert.equal(approvalEnv.payload.kind, "approval");
  assert.equal(approvalEnv.payload.details, "git status");
  assert.deepEqual(approvalEnv.notify, { "*": "Approval needed: Run shell" });
  assert.ok(utf8ByteLength(approvalEnv) <= 8192);
});

test("wire goldens: presence v1 21-byte binary control frame", () => {
  const built = buildPresenceEvent({ kind: "thinking", label: "Running tests", ttlMs: 10_000 });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.deepEqual(built.event, {
    v: 1,
    t: "presence",
    kind: "thinking",
    label: "Running tests",
    ttlMs: 10_000,
  });
  const sidHex = "0123456789abcdef0123456789abcdef";
  const frame = encodeControlFrame(sidHex, 7, built.event);
  assert.equal(frame[0], 0x01);
  assert.equal(Buffer.from(frame.subarray(1, 17)).toString("hex"), sidHex);
  assert.equal(Buffer.from(frame.subarray(17, 21)).readUInt32BE(0), 7);
  assert.deepEqual(JSON.parse(Buffer.from(frame.subarray(21)).toString("utf8")), built.event);
});

test("wire goldens: bot-config v1 full silent envelope, alwaysAllow ID parity, and inbound action", () => {
  const permId = alwaysAllowSettingId("bash:git status");
  assert.equal(permId, "allow_a05f265f9784");
  const snap = {
    v: 1 as const,
    seq: 1,
    state: "open" as const,
    title: "Minai settings",
    documents: [
      { id: "soul", name: "SOUL.md", rev: "r1", editable: true, content: "Be concise." },
    ],
    routines: [],
    permissions: [{ id: permId, label: "Bash: git status" }],
    settings: [],
    commands: [{ name: "status", description: "Show status" }],
  };
  const env = buildBotConfigEnvelope(snap);
  assert.deepEqual(env, {
    payload: snap,
    summary: "Minai settings",
    document: "Minai settings",
  });
  assert.equal("notify" in env, false);
  assert.ok(utf8ByteLength(env) <= 8192);

  const action = parseIncomingBotConfigAction(
    { v: 1, seq: 1, action: "revoke_permission", id: permId },
    snap,
  );
  assert.deepEqual(action, { action: "revoke_permission", seq: 1, id: permId });

  // Regression: multi-time daily schedule specs must preserve `times`
  const routineSnap = {
    ...snap,
    routines: [{ id: "check", label: "Check", enabled: true, canRunNow: true, canEdit: true }],
  };
  const multiTimeAction = parseIncomingBotConfigAction(
    {
      v: 1,
      seq: 1,
      action: "update_routine",
      id: "check",
      baseRev: "r1",
      spec: {
        kind: "daily",
        days: "weekdays",
        hour: 8,
        minute: 0,
        times: [
          { hour: 16, minute: 0 },
          { hour: 8, minute: 0 },
        ],
        tz: "Europe/Madrid",
      },
    },
    routineSnap,
  );
  assert.deepEqual(multiTimeAction, {
    action: "update_routine",
    seq: 1,
    id: "check",
    baseRev: "r1",
    spec: {
      kind: "daily",
      days: "weekdays",
      hour: 8,
      minute: 0,
      times: [
        { hour: 8, minute: 0 },
        { hour: 16, minute: 0 },
      ],
      tz: "Europe/Madrid",
    },
  });
});

test("wire goldens: assistant-task v1 minai defaults, stop action, and 8 KB multibyte cap", () => {
  const snap = buildAssistantTaskSnapshot({
    seq: 1,
    state: "running",
    title: "Build release",
    phrases: ["Compiling", "Linking"],
    progress: 0.25,
  });
  assert.equal(snap.canStop, true);
  const openingEnv = buildAssistantTaskEnvelope(snap, { isOpening: true });
  assert.deepEqual(openingEnv, {
    payload: {
      v: 1,
      seq: 1,
      state: "running",
      title: "Build release",
      phrases: ["Compiling", "Linking"],
      progress: 0.25,
      canStop: true,
    },
    summary: "Build release: Compiling",
    document: "Build release",
  });
  const updateEnv = buildAssistantTaskEnvelope(snap);
  assert.equal("document" in updateEnv, false);
  const tick = buildAssistantTaskTick({ seq: 1, statusLine: "Linking", progress: 0.75 });
  assert.deepEqual(tick, {
    v: 1,
    t: "task_tick",
    seq: 1,
    statusLine: "Linking",
    progress: 0.75,
  });
  assert.equal(isIncomingTaskStopAction({ v: 1, action: "stop" }), true);
  assert.equal(isIncomingTaskStopAction({ v: 1, action: "other" }), false);

  // Multibyte max-length fields must still fit within 8,192 UTF-8 bytes
  const heavy = buildAssistantTaskSnapshot({
    seq: 1,
    state: "running",
    title: "🚀".repeat(80),
    statusLine: "🚀".repeat(160),
    phrases: Array.from({ length: 8 }, (_, i) => `${i}${"🔥".repeat(159)}`),
    steps: Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      label: "✨".repeat(80),
      state: "running" as const,
    })),
    resultSummary: "🎉".repeat(500),
    canStop: true,
  });
  const heavyEnv = buildAssistantTaskEnvelope(heavy, { isOpening: true });
  assert.ok(
    utf8ByteLength(heavyEnv) <= 8192,
    `Expected assistant-task envelope <= 8192 bytes, got ${utf8ByteLength(heavyEnv)}`,
  );
});
