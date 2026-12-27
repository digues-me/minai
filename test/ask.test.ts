import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildStatusUpdateEnvelope,
  buildTerminalSnapshot,
  escapeControlAndBidi,
  getAskXdcBuffer,
  parseIncomingAction,
  reduceAskUpdates,
  validateSnapshot,
} from "../src/ask.ts";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "vendor",
  "ask",
  "v1",
  "fixtures",
);

describe("ask v1 conformance fixtures", () => {
  const files = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".json")).sort();

  it("loads all 11 official fixtures", () => {
    assert.equal(files.length, 11);
  });

  it("ships a valid webxdc-native v1 manifest using the `type` field", () => {
    const manifestPath = join(dirname(FIXTURES_DIR), "native.json");
    const raw = readFileSync(manifestPath, "utf8");
    assert.ok(Buffer.byteLength(raw, "utf8") <= 1024);
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.type, "ask");
    assert.equal(manifest.version, 1);
    assert.equal("profile" in manifest, false);
  });

  it("escapes control, bidi, and zero-width characters visibly for approvals", () => {
    const escaped = escapeControlAndBidi("echo \u202Ehello\u200B\u0007\nline2");
    assert.equal(escaped, "echo \\u202Ehello\\u200B\\u0007\nline2");
  });

  for (const file of files) {
    it(`passes fixture ${file}`, () => {
      const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8")) as {
        updates: unknown[];
        expected: { snapshot: unknown; pendingAction: unknown };
      };
      const result = reduceAskUpdates(fixture.updates);
      assert.deepEqual(result, fixture.expected);
    });
  }
});

describe("ask v1 builder and validation hardening", () => {
  it("omits empty options array on free-text terminal snapshot so reducer accepts it", () => {
    const opened = buildOpenQuestionSnapshot({
      title: "Custom note",
      prompt: "Pick an option or type your own",
      options: [{ id: "a", label: "Option A" }],
      allowFreeText: true,
    });
    assert.equal(opened.ok, true);

    const terminal = buildTerminalSnapshot(opened.snapshot, {
      state: "answered",
      options: [],
      text: "Custom free text",
    });
    const env = buildStatusUpdateEnvelope(terminal, { isOpening: false });
    assert.equal("options" in (env.payload.answer as Record<string, unknown>), false);
    assert.notEqual(validateSnapshot(env.payload), null);
  });

  it("rejects approval details longer than 500 code points without silent truncation", () => {
    const res = buildOpenApprovalSnapshot({
      title: "Send mail",
      prompt: "Send this email?",
      details: "x".repeat(501),
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "details_too_long");
  });

  it("ignores peer-injected snapshots when parsing incoming actions", () => {
    const opened = buildOpenApprovalSnapshot({
      title: "Delete draft",
      prompt: "Delete draft #42?",
      details: "Draft #42: Quarterly notes",
    });
    assert.equal(opened.ok, true);

    // Peer tries to inject a higher-seq snapshot
    const injected = parseIncomingAction(
      { v: 1, seq: 99, state: "answered", kind: "approval", prompt: "x", options: opened.snapshot.options, answer: { options: ["approve"] } },
      opened.snapshot,
    );
    assert.equal(injected, null);

    // Valid deny action is parsed
    const deny = parseIncomingAction(
      { v: 1, action: "answer", options: ["deny"] },
      opened.snapshot,
    );
    assert.deepEqual(deny, { action: "answer", options: ["deny"] });
  });

  it("packages a valid .ask.xdc zip containing native.json and index.html", () => {
    const buf = getAskXdcBuffer();
    assert.equal(buf.readUInt32LE(0), 0x04034b50); // ZIP local file header
    assert.equal(buf.includes(Buffer.from("native.json")), true);
    assert.equal(buf.includes(Buffer.from("index.html")), true);
    assert.equal(buf.includes(Buffer.from("reduce.js")), true);
    assert.equal(buf.includes(Buffer.from("manifest.toml")), true);
  });

  it("rejects batch cards whose worst-case UTF-8 terminal echo exceeds 8,192 bytes", () => {
    const oversized = buildOpenBatchQuestionSnapshot({
      title: "Too large",
      questions: [1, 2, 3, 4].map((i) => ({
        id: `q${i}`,
        prompt: "P".repeat(450),
        details: "D".repeat(450),
        allowFreeText: true,
        options: [1, 2, 3, 4].map((j) => ({ id: `o${j}`, label: "L".repeat(50) })),
      })),
    });
    assert.equal(oversized.ok, false);
  });
});
