import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AskBotAgent } from "../src/agent.ts";
import type { BotConfigSnapshot } from "../src/bot-config.ts";
import { DeltaChatTransport, type BotMessenger } from "../src/deltachat.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  FRAME_TYPE_CONTROL,
  REALTIME_HEADER_BYTES,
} from "../src/presence.ts";

describe("minai presence v1 framing", () => {
  it("encodes valid presence events with a 21-byte header", () => {
    const built = buildPresenceEvent({
      kind: "thinking",
      label: "Reading notes...",
      ttlMs: 10000,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const frame = encodeControlFrame("abcdef0123456789abcdef0123456789", 7, built.event);
    assert.equal(frame[0], FRAME_TYPE_CONTROL);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert.equal(view.getUint32(17, false), 7);
    const decoded = JSON.parse(new TextDecoder().decode(frame.subarray(REALTIME_HEADER_BYTES)));
    assert.deepEqual(decoded, {
      v: 1,
      t: "presence",
      kind: "thinking",
      label: "Reading notes...",
      ttlMs: 10000,
    });
  });

  it("rejects out-of-range ttlMs and unknown kinds", () => {
    assert.equal(buildPresenceEvent({ kind: "invalid" }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 999 }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 15001 }).ok, false);
  });
});

describe("anchor recovery (republishAnchors + /sync /start)", () => {
  it("rotates .presence.xdc to a new msgId and switches subsequent presence frames to it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-reanchor-"));
    try {
      const tempDir = join(dir, "tmp");
      const sentMsgs: Array<{ chatId: number; filename: string | null; msgId: number }> = [];
      const realtimeData: Array<{ msgId: number; bytes: number }> = [];
      const advertisements: number[] = [];
      let nextMsgId = 500;

      const fakeDc = {
        rpc: {
          getFullChatById: async () => ({
            chatType: "Single",
            selfInGroup: false,
            contactIds: [10],
            pastContactIds: [],
            isContactRequest: false,
            isDeviceChat: false,
            isSelfTalk: false,
            name: "Marc",
          }),
          getContact: async () => ({ address: "marc@example.com" }),
          sendMsg: async (_acc: number, chatId: number, data: { filename: string | null }) => {
            const msgId = nextMsgId++;
            sentMsgs.push({ chatId, filename: data.filename, msgId });
            return msgId;
          },
          sendWebxdcRealtimeData: async (_acc: number, msgId: number, data: number[]) => {
            realtimeData.push({ msgId, bytes: data.length });
          },
          sendWebxdcRealtimeAdvertisement: async (_acc: number, msgId: number) => {
            advertisements.push(msgId);
          },
          setConfig: async () => {},
          stopIo: async () => {},
        },
        close: () => {},
      };

      const transport = new DeltaChatTransport(fakeDc as any, {
        accountsDir: join(dir, "accounts"),
        tempDir,
        botName: "Minai",
        allowedContacts: new Set(["marc@example.com"]),
      });

      // 1. Initial presence creates first anchor (msgId 500)
      await transport.sendPresence(10, "thinking", "Working...", 10000);
      assert.equal(sentMsgs.length, 1);
      assert.equal(sentMsgs[0]!.filename, "channel.presence.xdc");
      const firstAnchor = sentMsgs[0]!.msgId;
      assert.equal(realtimeData[0]!.msgId, firstAnchor);

      // 2. Rotate anchors -> creates a brand new .presence.xdc (msgId 501) and advertises it
      const res = await transport.republishAnchors(10);
      assert.notEqual(res.presenceMsgId, firstAnchor);
      assert.equal(res.avatarMsgId, null);
      assert.equal(sentMsgs.filter((m) => m.filename === "channel.presence.xdc").length, 2);
      assert.equal(advertisements.at(-1), res.presenceMsgId);

      // Persisted anchor file points to the new msgId
      const persisted = JSON.parse(readFileSync(join(dir, "presence-anchors.json"), "utf8"));
      assert.equal(persisted.anchors["10"], res.presenceMsgId);

      // 3. Subsequent presence publishes exclusively to the new anchor
      realtimeData.length = 0;
      await transport.sendPresence(10, "done", undefined, 4000);
      assert.equal(realtimeData.length, 1);
      assert.equal(realtimeData[0]!.msgId, res.presenceMsgId);

      await transport.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles /sync and /start with cooldown, rotating anchors and config card without calling the LLM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-sync-cmd-"));
    try {
      const workspaceDir = join(dir, "workspace");
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(workspaceDir, "SOUL.md"), "You are Minai.\n");

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let clock = 1_000_000;
      let nextMsgId = 200;
      const texts: string[] = [];
      const republishCalls: number[] = [];
      const configCards: Array<{ msgId: number; snap: BotConfigSnapshot }> = [];
      const configUpdates: Array<{ msgId: number; state: string }> = [];

      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async (_chatId, text) => {
          texts.push(text);
          return nextMsgId++;
        },
        sendAskCard: async () => nextMsgId++,
        sendAskUpdate: async () => {},
        fetchWebxdcUpdates: async () => [],
        republishAnchors: async (chatId) => {
          republishCalls.push(chatId);
          return { presenceMsgId: nextMsgId++, avatarMsgId: nextMsgId++ };
        },
        sendBotConfigCard: async (_chatId, snap) => {
          const msgId = nextMsgId++;
          configCards.push({ msgId, snap });
          return msgId;
        },
        sendBotConfigUpdate: async (_chatId, msgId, snap) => {
          configUpdates.push({ msgId, state: snap.state });
        },
      };

      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        workspaceDir,
        now: () => clock,
      });

      try {
        // First /sync restores presence, avatar, and settings
        await agent.handleIncomingText(10, 1, "/sync");
        assert.deepEqual(republishCalls, [10]);
        assert.equal(configCards.length, 1);
        assert.ok(configCards[0]!.snap.commands?.some((c) => c.name === "config"));
        assert.equal(configCards[0]!.snap.commands?.some((c) => c.name === "sync"), false);
        assert.equal(texts.at(-1), "Settings refreshed.");

        // Second call within 60s cooldown (/start is silent during cooldown, /sync reports wait)
        clock += 10_000;
        await agent.handleIncomingText(10, 2, "/start");
        assert.equal(republishCalls.length, 1);
        assert.equal(configCards.length, 1);
        assert.equal(texts.at(-1), "Settings refreshed.");

        await agent.handleIncomingText(10, 3, "/sync");
        assert.match(texts.at(-1)!, /Already refreshed recently\. Try again in 50s\./);

        // After cooldown expires, /start rotates silently and sends a friendly greeting
        clock += 55_000;
        await agent.handleIncomingText(10, 4, "/start");
        assert.equal(republishCalls.length, 2);
        assert.equal(configCards.length, 2);
        assert.equal(texts.at(-1), "Hi! How can I help you?");
        assert.equal(configUpdates.at(-1)?.msgId, configCards[0]!.msgId);
        assert.equal(configUpdates.at(-1)?.state, "closed");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
