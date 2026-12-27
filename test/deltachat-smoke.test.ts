import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startDeltaChat } from "@deltachat/stdio-rpc-server";
import {
  buildOpenApprovalSnapshot,
  buildStatusUpdateEnvelope,
  buildTerminalSnapshot,
  getAskXdcBuffer,
  parseIncomingAction,
} from "../src/ask.ts";

describe("Delta Chat JSON-RPC real .ask.xdc smoke test", () => {
  it("sends a real .ask.xdc file and round-trips open, action, and terminal updates through deltachat-rpc-server 2.73.0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-bot-dc-smoke-"));
    const dc = startDeltaChat(join(dir, "accounts"), { muteStdErr: true });
    try {
      const accountId = await dc.rpc.addAccount();
      await dc.rpc.batchSetConfig(accountId, {
        bot: "1",
        displayname: "Ask Bot Smoke",
      });
      await dc.rpc.addTransportFromQr(accountId, "dcaccount:https://nine.testrun.org/new");

      const chatId = await dc.rpc.createChatByContactId(accountId, 1);

      const xdcPath = join(dir, "smoke.ask.xdc");
      writeFileSync(xdcPath, getAskXdcBuffer());

      const opened = buildOpenApprovalSnapshot({
        title: "Smoke approval",
        prompt: "Approve smoke test?",
        details: "Action: save_note(smoke.txt)",
      });
      assert.equal(opened.ok, true);

      const msgId = await dc.rpc.sendMsg(accountId, chatId, {
        text: null,
        html: null,
        viewtype: null,
        file: xdcPath,
        filename: "smoke.ask.xdc",
        location: null,
        overrideSenderName: null,
        quotedMessageId: null,
        quotedText: null,
      });

      const openEnv = buildStatusUpdateEnvelope(opened.snapshot, { isOpening: true });
      await dc.rpc.sendWebxdcStatusUpdate(
        accountId,
        msgId,
        JSON.stringify(openEnv),
        openEnv.summary,
      );

      // Simulate user tapping "Approve" in client
      await dc.rpc.sendWebxdcStatusUpdate(
        accountId,
        msgId,
        JSON.stringify({
          payload: { v: 1, action: "answer", options: ["approve"] },
          summary: "Answered",
        }),
        "Answered",
      );

      const rawUpdates = await dc.rpc.getWebxdcStatusUpdates(accountId, msgId, 0);
      const updates = JSON.parse(rawUpdates) as Array<{ serial: number; payload: unknown }>;
      assert.equal(updates.length, 2);

      const action = parseIncomingAction(updates[1]!.payload, opened.snapshot);
      assert.deepEqual(action, { action: "answer", options: ["approve"] });

      const terminal = buildTerminalSnapshot(opened.snapshot, {
        state: "answered",
        options: ["approve"],
      });
      const termEnv = buildStatusUpdateEnvelope(terminal, { isOpening: false });
      await dc.rpc.sendWebxdcStatusUpdate(
        accountId,
        msgId,
        JSON.stringify(termEnv),
        termEnv.summary,
      );

      const finalRaw = await dc.rpc.getWebxdcStatusUpdates(accountId, msgId, updates[1]!.serial);
      const finalUpdates = JSON.parse(finalRaw) as Array<{ serial: number; payload: Record<string, unknown> }>;
      assert.equal(finalUpdates.length, 1);
      assert.equal(finalUpdates[0]!.payload.state, "answered");
    } finally {
      try {
        await dc.rpc.stopIoForAllAccounts();
      } catch {
        // Ignore shutdown errors.
      }
      dc.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
