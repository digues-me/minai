import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAssistantTaskEnvelope,
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  getAssistantTaskXdcBuffer,
  isIncomingTaskStopAction,
} from "../src/assistant-task.ts";
import { classifyToolCategory, createTaskNarrator, initialTaskPhrases, parsePhraseList } from "../src/narrator.ts";

describe("assistant-task v1 helpers", () => {
  it("loads the vendored assistant-task-v1.task.xdc pack", () => {
    const buf = getAssistantTaskXdcBuffer();
    assert.ok(buf.byteLength > 500, "expected valid zip archive");
    assert.equal(buf[0], 0x50);
    assert.equal(buf[1], 0x4b);
  });

  it("builds valid snapshots and clears canStop/phrases on terminal states", () => {
    const open = buildAssistantTaskSnapshot({
      seq: 1,
      state: "running",
      title: "Revisar login webclient",
      statusLine: "Obrint T3 Code",
      phrases: ["ostres, ara em fa obrir el Chrome", "llegint logs"],
      canStop: true,
    });
    assert.equal(open.v, 1);
    assert.equal(open.canStop, true);
    assert.equal(open.phrases?.length, 2);

    const env = buildAssistantTaskEnvelope(open, { isOpening: true });
    assert.equal(env.document, "Revisar login webclient");
    assert.ok(env.summary.includes("Obrint T3 Code"));

    const done = buildAssistantTaskSnapshot({
      seq: 2,
      state: "done",
      title: "Revisar login webclient",
      statusLine: "Fet",
      phrases: ["should be dropped"],
      canStop: true,
    });
    assert.equal(done.canStop, false);
    assert.equal(done.phrases, undefined);
  });

  it("validates task_tick frames and incoming stop actions", () => {
    const tick = buildAssistantTaskTick({
      seq: 1,
      phrases: ["frase 1", "frase 2"],
    });
    assert.ok(tick);
    assert.equal(tick.t, "task_tick");
    assert.deepEqual(tick.phrases, ["frase 1", "frase 2"]);
    assert.equal(buildAssistantTaskTick({ seq: 1 }), null);

    assert.equal(isIncomingTaskStopAction({ v: 1, action: "stop" }), true);
    assert.equal(isIncomingTaskStopAction({ v: 1, action: "other" }), false);
    assert.equal(isIncomingTaskStopAction(null), false);
  });
});

describe("task narrator", () => {
  it("falls back to sarcastic Catalan phrases when narrator model is unavailable and switches to serious on error/waiting", async () => {
    const fakeModels = { getModel: () => undefined } as any;
    const narrator = createTaskNarrator({
      models: fakeModels,
      narratorModel: { provider: "openai", modelId: "gpt-6-luna" },
    });

    assert.ok(initialTaskPhrases("local").length >= 2);
    assert.ok(initialTaskPhrases("image").length >= 2);
    const t3Initial = initialTaskPhrases("t3");
    assert.ok(t3Initial.length >= 2);
    assert.ok(
      [...initialTaskPhrases("local"), ...initialTaskPhrases("image"), ...t3Initial].every(
        (p) => !/repositori|\btest\b|\bgpu\b|\bt3\b|\bmcp\b|\bchrome\b|\bjson\b/i.test(p),
      ),
      "initial task phrases should stay plain and free of technical jargon",
    );

    const batch = await narrator.generateBatch({
      kind: "t3",
      toolCategory: "t3",
    });
    assert.ok(batch.length >= 2);
    assert.ok(batch.every((p) => p.length > 0 && p.length <= 160));

    const serious = await narrator.generateBatch({
      kind: "t3",
      serious: true,
      seriousReason: "waiting",
    });
    assert.ok(serious[0]?.includes("Esperant"));
    assert.equal(
      classifyToolCategory("mcp_call", { server: "t3-code", tool: "t3_thread_search" }),
      "t3",
    );
    assert.equal(classifyToolCategory("mcp_list_tools", { server: "t3-code" }), "t3");
    assert.equal(classifyToolCategory("send_file"), "media");

    // Truncated JSON arrays must never leak raw brackets/quotes into task card phrases.
    assert.deepEqual(
      parsePhraseList('["ostres, toca esbrinar què passa per aquí","vaig fent, que algú ho ha'),
      ["ostres, toca esbrinar què passa per aquí"],
    );
    assert.deepEqual(parsePhraseList('["sense tancar'), []);

    // Aborted/timed-out narrator responses (stopReason !== "stop") must return curated fallback.
    const abortedModels = {
      getModel: () => ({ id: "gpt-6-luna", provider: "openai" }),
      completeSimple: async () => ({
        stopReason: "aborted",
        content: [{ type: "text", text: '["ostres, tallat a mitges' }],
      }),
    } as any;
    const abortedNarrator = createTaskNarrator({
      models: abortedModels,
      narratorModel: { provider: "openai", modelId: "gpt-6-luna" },
    });
    const abortedBatch = await abortedNarrator.generateBatch({ kind: "t3", toolCategory: "t3" });
    assert.deepEqual(abortedBatch, initialTaskPhrases("t3"));
  });
});
