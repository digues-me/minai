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
  formatApprovalArgs,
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

  it("loads all 12 official fixtures", () => {
    assert.equal(files.length, 12);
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

  it("accepts long approval details up to 4000 code points inside the card and rejects > 4000 without silent truncation", () => {
    const inside = buildOpenApprovalSnapshot({
      title: "Update bot rules",
      prompt: "Update RULES.md?",
      details: "x".repeat(1500),
    });
    assert.equal(inside.ok, true);

    const res = buildOpenApprovalSnapshot({
      title: "Send mail",
      prompt: "Send this email?",
      details: "x".repeat(4001),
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

  it("formats approval arguments cleanly without raw JSON syntax", () => {
    assert.equal(formatApprovalArgs(undefined), "(no arguments)");
    assert.equal(formatApprovalArgs({}), "(no arguments)");

    const formatted = formatApprovalArgs({
      scratch: true,
      title: "El Llop i la Guineu",
      clientRequestId: "minai-123",
      modelSelection: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        options: { reasoningEffort: "low" },
      },
      tags: ["a", "b"],
      recipients: [
        { name: "Marc", email: "marc@ondori.dev" },
        { name: "Anna", email: "anna@example.com" },
      ],
      message: "Line one\nLine two",
    });

    assert.equal(
      formatted,
      [
        "Scratch: true",
        "Title: El Llop i la Guineu",
        "Client request id: minai-123",
        "Model selection:",
        "  Instance id: codex",
        "  Model: gpt-6.3-astra",
        "  Options:",
        "    Reasoning effort: low",
        "Tags: a, b",
        "Recipients:",
        "  - Name: Marc",
        "    Email: marc@ondori.dev",
        "  - Name: Anna",
        "    Email: anna@example.com",
        "Message:",
        "  | Line one",
        "  | Line two",
      ].join("\n"),
    );
  });

  it("prevents key/value spoofing, distinguishes ambiguous types, and handles deep/cyclic/bigint inputs", () => {
    // Key newline & delimiter injection are escaped as quoted keys
    const spoofedKey = formatApprovalArgs({ "To: Alice\nBcc": "Bob" });
    assert.equal(spoofedKey, '"To: Alice\\nBcc": Bob');

    // Multiline string cannot spoof nested key/value fields thanks to `| ` gutter
    const spoofedVal = formatApprovalArgs({ command: "ls\nDry run: true" });
    assert.equal(spoofedVal, "Command:\n  | ls\n  | Dry run: true");

    // String vs boolean/null/number/empty/whitespace lookalikes are quoted
    const types = formatApprovalArgs({
      boolStr: "false",
      boolVal: false,
      nullStr: "null",
      nullVal: null,
      numStr: "42",
      numVal: 42,
      emptyStr: "",
      emptyArr: [],
      emptyObj: {},
      padded: " hi ",
      commaStr: "a, b",
      arrVal: ["a", "b"],
    });
    assert.equal(
      types,
      [
        'Bool str: "false"',
        "Bool val: false",
        'Null str: "null"',
        "Null val: null",
        'Num str: "42"',
        "Num val: 42",
        'Empty str: ""',
        "Empty arr: (empty list)",
        "Empty obj: (empty object)",
        'Padded: " hi "',
        'Comma str: "a, b"',
        "Arr val: a, b",
      ].join("\n"),
    );

    // Key label collisions preserve raw keys
    const colliding = formatApprovalArgs({ threadId: "a", thread_id: "b" });
    assert.equal(colliding, "threadId: a\nthread_id: b");

    // Deep nesting (>6 levels) with cycle, bigint, and toJSON never throws, calls toJSON, or dumps raw JSON
    let toJsonCalled = false;
    const root: Record<string, unknown> = { big: 123n };
    let cursor = root;
    for (let i = 0; i < 8; i++) {
      const next: Record<string, unknown> = {
        level: i,
        toJSON: () => {
          toJsonCalled = true;
          return { spoofed: true };
        },
      };
      cursor.child = next;
      cursor = next;
    }
    cursor.back = root;
    const deepOut = formatApprovalArgs(root);
    assert.equal(toJsonCalled, false);
    assert.ok(deepOut.includes("Big: 123n"));
    assert.ok(deepOut.includes("Back: (circular)"));
    assert.ok(!deepOut.includes("spoofed"));
    assert.ok(!deepOut.includes('{"'));

    // Lone CR and bidi chars inside multiline values are escaped by escapeControlAndBidi
    const bidiOut = escapeControlAndBidi(formatApprovalArgs({ note: "safe\r\u202Eevil\nline2" }));
    assert.ok(bidiOut.includes("\\u000D\\u202Eevil"));
  });
});
