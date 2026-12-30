import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FormSnapshot } from "agent-chat-controls";
import { FormManager, type FormSignalResult } from "../src/form.ts";

describe("FormManager", () => {
  it("opens a form, rejects stale baseSeq, accepts valid submit, and signals values", async () => {
    let nowMs = 1_700_000_000_000;
    const sent: Array<{ msgId: number; snapshot: FormSnapshot }> = [];
    const manager = new FormManager({
      sink: {
        sendSnapshot: async (_chatId, msgId, snapshot) => {
          sent.push({ msgId, snapshot });
        },
      },
      now: () => nowMs,
    });

    const created = manager.createOpenSnapshot({
      title: "Book a table",
      fields: [
        { id: "date", kind: "date", label: "Day", required: true },
        { id: "people", kind: "number", label: "People", min: 1, max: 12, step: 1, required: true },
        { id: "kids", kind: "toggle", label: "High chair" },
      ],
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    let signalResult: FormSignalResult | null = null;
    manager.registerPending({
      cardId: "form:1",
      chatId: 10,
      msgId: 101,
      snapshot: created.snapshot,
      expiresAtMs: created.expiresAtMs,
      onSignal: (res) => {
        signalResult = res;
      },
    });

    // Stale baseSeq is ignored (no terminal snapshot sent)
    await manager.handleClientAction(10, 101, {
      v: 1,
      action: "submit",
      baseSeq: 99,
      values: { date: "2028-02-29", people: 4, kids: true },
    });
    assert.equal(sent.length, 0);

    // Valid submit finishes the form
    await manager.handleClientAction(10, 101, {
      v: 1,
      action: "submit",
      baseSeq: 1,
      values: { date: "2028-02-29", people: 4, kids: true },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.snapshot.state, "submitted");
    assert.deepEqual(signalResult, {
      outcome: "submitted",
      values: { date: "2028-02-29", people: 4, kids: true },
    });
  });

  it("sweeps expired forms and publishes expired terminal snapshot", async () => {
    let nowMs = 1_700_000_000_000;
    const sent: FormSnapshot[] = [];
    const manager = new FormManager({
      sink: {
        sendSnapshot: async (_chatId, _msgId, snapshot) => {
          sent.push(snapshot);
        },
      },
      now: () => nowMs,
    });

    const created = manager.createOpenSnapshot({
      title: "Quick check",
      fields: [{ id: "note", kind: "text", label: "Note" }],
      timeoutSec: 60,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    let outcome = "";
    manager.registerPending({
      cardId: "form:2",
      chatId: 10,
      msgId: 102,
      snapshot: created.snapshot,
      expiresAtMs: created.expiresAtMs,
      onSignal: (res) => {
        outcome = res.outcome;
      },
    });

    nowMs += 61_000;
    await manager.sweepExpired();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.state, "expired");
    assert.equal(outcome, "expired");
  });
});
