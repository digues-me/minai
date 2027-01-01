import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendBundledWebxdcCard, type BundledWebxdcCardRpc } from "../src/deltachat.ts";

describe("sendBundledWebxdcCard", () => {
  it("sets a Webxdc draft, attaches the opening status update to the draft id, and sends the draft in one message", async () => {
    const calls: string[] = [];
    const draftIds: number[] = [];
    let currentDraftId: number | null = null;
    let nextId = 100;

    const rpc: BundledWebxdcCardRpc = {
      async miscSetDraft(_accountId, chatId, text, file, filename, quotedMessageId, viewType) {
        calls.push(`setDraft:${chatId}:${filename ?? "clear"}:${viewType ?? "null"}`);
        assert.equal(text, null);
        assert.equal(quotedMessageId, null);
        currentDraftId = file ? ++nextId : null;
        return null;
      },
      async getDraft(_accountId, chatId) {
        calls.push(`getDraft:${chatId}`);
        return currentDraftId === null ? null : { id: currentDraftId };
      },
      async sendWebxdcStatusUpdate(_accountId, msgId, update, descr) {
        calls.push(`statusUpdate:${msgId}:${descr}:${update}`);
        return null;
      },
      async miscSendDraft(_accountId, chatId) {
        calls.push(`sendDraft:${chatId}:${currentDraftId}`);
        const sentId = currentDraftId!;
        currentDraftId = null;
        return sentId;
      },
    };

    const queues = new Map<number, Promise<void>>();
    const msgId = await sendBundledWebxdcCard(rpc, {
      accountId: 1,
      chatId: 42,
      file: "/tmp/card.ask.xdc",
      filename: "card.ask.xdc",
      serializedUpdate: '{"payload":{"seq":1}}',
      summary: "Confirm?",
      draftQueues: queues,
      onDraftId: (id) => draftIds.push(id),
    });

    assert.equal(msgId, 101);
    assert.deepEqual(draftIds, [101]);
    assert.deepEqual(calls, [
      "setDraft:42:card.ask.xdc:Webxdc",
      "getDraft:42",
      'statusUpdate:101:Confirm?:{"payload":{"seq":1}}',
      "sendDraft:42:101",
    ]);
    assert.equal(queues.size, 0);
  });

  it("serializes concurrent card sends to the same chat so draft slots never collide", async () => {
    const events: string[] = [];
    let currentDraft: { id: number; filename: string } | null = null;
    let nextId = 200;

    const rpc: BundledWebxdcCardRpc = {
      async miscSetDraft(_accountId, _chatId, _text, file, filename) {
        if (file && currentDraft !== null) {
          throw new Error(`Draft collision: overwriting ${currentDraft.filename} with ${filename}`);
        }
        currentDraft = file ? { id: ++nextId, filename: filename ?? "" } : null;
        events.push(`set:${filename ?? "clear"}`);
        await new Promise((r) => setTimeout(r, 15));
        return null;
      },
      async getDraft() {
        return currentDraft ? { id: currentDraft.id } : null;
      },
      async sendWebxdcStatusUpdate(_accountId, msgId) {
        events.push(`update:${msgId}`);
        await new Promise((r) => setTimeout(r, 10));
        return null;
      },
      async miscSendDraft() {
        const sent = currentDraft!;
        currentDraft = null;
        events.push(`send:${sent.id}:${sent.filename}`);
        return sent.id;
      },
    };

    const queues = new Map<number, Promise<void>>();
    const [id1, id2] = await Promise.all([
      sendBundledWebxdcCard(rpc, {
        accountId: 1,
        chatId: 7,
        file: "/tmp/a.ask.xdc",
        filename: "a.ask.xdc",
        serializedUpdate: "{}",
        summary: "A",
        draftQueues: queues,
      }),
      sendBundledWebxdcCard(rpc, {
        accountId: 1,
        chatId: 7,
        file: "/tmp/b.form.xdc",
        filename: "b.form.xdc",
        serializedUpdate: "{}",
        summary: "B",
        draftQueues: queues,
      }),
    ]);

    assert.deepEqual([id1, id2], [201, 202]);
    assert.deepEqual(events, [
      "set:a.ask.xdc",
      "update:201",
      "send:201:a.ask.xdc",
      "set:b.form.xdc",
      "update:202",
      "send:202:b.form.xdc",
    ]);
    assert.equal(queues.size, 0);
  });

  it("clears the dangling draft and invokes onDraftAborted when status update fails", async () => {
    const aborted: number[] = [];
    let cleared = false;

    const rpc: BundledWebxdcCardRpc = {
      async miscSetDraft(_accountId, _chatId, _text, file) {
        if (file === null) cleared = true;
        return null;
      },
      async getDraft() {
        return { id: 301 };
      },
      async sendWebxdcStatusUpdate() {
        throw new Error("boom");
      },
      async miscSendDraft() {
        throw new Error("should not send");
      },
    };

    const queues = new Map<number, Promise<void>>();
    await assert.rejects(
      sendBundledWebxdcCard(rpc, {
        accountId: 1,
        chatId: 9,
        file: "/tmp/c.secret.xdc",
        filename: "c.secret.xdc",
        serializedUpdate: "{}",
        summary: "C",
        draftQueues: queues,
        onDraftAborted: (id) => aborted.push(id),
      }),
      /boom/,
    );

    assert.equal(cleared, true);
    assert.deepEqual(aborted, [301]);
    assert.equal(queues.size, 0);
  });
});
