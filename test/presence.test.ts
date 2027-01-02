import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AskBotAgent } from "../src/agent.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { AssistantTaskSnapshot } from "../src/assistant-task.ts";
import type { BotConfigSnapshot } from "../src/bot-config.ts";
import { DeltaChatTransport, type BotMessenger } from "../src/deltachat.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  FRAME_TYPE_CONTROL,
  REALTIME_HEADER_BYTES,
  type PresenceKind,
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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("waiting_for_user presence clearing", () => {
  it("retransmits terminal idle once after 500ms in DeltaChatTransport unless superseded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-idle-retransmit-"));
    try {
      const realtimeFrames: Array<{ msgId: number; kind: string }> = [];
      let nextMsgId = 600;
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
          sendMsg: async () => nextMsgId++,
          sendWebxdcRealtimeData: async (_acc: number, msgId: number, data: number[]) => {
            const payload = JSON.parse(
              new TextDecoder().decode(Uint8Array.from(data).subarray(REALTIME_HEADER_BYTES)),
            ) as { kind: string };
            realtimeFrames.push({ msgId, kind: payload.kind });
          },
          sendWebxdcRealtimeAdvertisement: async () => {},
          setConfig: async () => {},
          stopIo: async () => {},
        },
        close: () => {},
      };

      const transport = new DeltaChatTransport(fakeDc as any, {
        accountsDir: join(dir, "accounts"),
        tempDir: join(dir, "tmp"),
        botName: "Minai",
        allowedContacts: new Set(["marc@example.com"]),
      });

      try {
        await transport.sendPresence(10, "waiting_for_user", "Waiting...", 15000);
        realtimeFrames.length = 0;

        await transport.sendPresence(10, "idle");
        assert.equal(realtimeFrames.filter((f) => f.kind === "idle").length, 1);

        await waitFor(() => realtimeFrames.filter((f) => f.kind === "idle").length === 2, 1_500);
        assert.equal(realtimeFrames.filter((f) => f.kind === "idle").length, 2);

        // Superseding an idle with a new presence cancels the pending 500ms idle retransmit.
        realtimeFrames.length = 0;
        await transport.sendPresence(10, "idle");
        assert.equal(realtimeFrames.filter((f) => f.kind === "idle").length, 1);

        await transport.sendPresence(10, "thinking", "Thinking...", 10000);
        await new Promise((r) => setTimeout(r, 700));
        assert.equal(
          realtimeFrames.filter((f) => f.kind === "idle").length,
          1,
          "superseded idle must not retransmit after 500ms",
        );
        assert.ok(realtimeFrames.some((f) => f.kind === "thinking"));
      } finally {
        await transport.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears waiting_for_user to idle when cancelling an ask_user card in a background task that replies NO_REPLY", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-presence-bg-cancel-"));
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let mainTurn = 0;
      let bgTurn = 0;
      const responder = (ctx: { messages: unknown[] }) => {
        const isBg = JSON.stringify(ctx.messages).includes("[Background task");
        if (!isBg) {
          mainTurn += 1;
          if (mainTurn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("spawn_task", {
                  kind: "local",
                  title: "Comprovar servidor",
                  brief: "Pregunta a l'usuari abans de continuar.",
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("NO_REPLY");
        }
        bgTurn += 1;
        if (bgTurn === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ask_user", {
                prompt: "Vols continuar?",
                options: [{ id: "yes", label: "Sí" }, { id: "no", label: "No" }],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("NO_REPLY");
      };
      faux.setResponses(Array.from({ length: 8 }, () => responder));

      let nextMsgId = 300;
      const askCards: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const askUpdates: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const taskUpdates: Array<{ msgId: number; chatId: number; snapshot: AssistantTaskSnapshot }> = [];
      const presences: Array<{ chatId: number; kind: PresenceKind; label?: string }> = [];

      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async () => nextMsgId++,
        sendAskCard: async (chatId, _cardId, snapshot) => {
          const msgId = nextMsgId++;
          askCards.push({ msgId, chatId, snapshot });
          return msgId;
        },
        sendAskUpdate: async (chatId, msgId, snapshot) => {
          askUpdates.push({ msgId, chatId, snapshot });
        },
        sendAssistantTaskCard: async () => nextMsgId++,
        sendAssistantTaskUpdate: async (chatId, msgId, snapshot) => {
          taskUpdates.push({ msgId, chatId, snapshot });
        },
        sendPresence: async (chatId, kind, label) => {
          presences.push({ chatId, kind, ...(label !== undefined ? { label } : {}) });
        },
        fetchWebxdcUpdates: async () => [],
      };

      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
      });

      try {
        await agent.handleIncomingText(10, 1, "comprova el servidor");
        await waitFor(() => askCards.length === 1);
        await waitFor(() => presences.some((p) => p.kind === "waiting_for_user"));

        const card = askCards[0]!;
        const beforeCancelCount = presences.length;
        const res = await agent.handleWebxdcUpdate(10, card.msgId, 2, {
          v: 1,
          action: "dismiss",
          baseSeq: card.snapshot.seq,
        });
        assert.equal(res, "delivered");

        await waitFor(() => taskUpdates.some((u) => u.snapshot.state === "done"));
        assert.ok(askUpdates.some((u) => u.msgId === card.msgId && u.snapshot.state === "cancelled"));

        const afterCancel = presences.slice(beforeCancelCount);
        assert.ok(afterCancel.some((p) => p.kind === "idle"));
        assert.equal(presences.at(-1)?.kind, "idle");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears waiting_for_user to idle and cancels open child-conversation cards when stopping a background task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-presence-bg-stop-"));
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let mainTurn = 0;
      const responder = (ctx: { messages: unknown[] }) => {
        const isBg = JSON.stringify(ctx.messages).includes("[Background task");
        if (!isBg) {
          mainTurn += 1;
          if (mainTurn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("spawn_task", {
                  kind: "local",
                  title: "Tasca llarga",
                  brief: "Demana confirmació a l'usuari.",
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("NO_REPLY");
        }
        return fauxAssistantMessage(
          [
            fauxToolCall("ask_user", {
              prompt: "Quina opció vols?",
              options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
            }),
          ],
          { stopReason: "toolUse" },
        );
      };
      faux.setResponses(Array.from({ length: 8 }, () => responder));

      let nextMsgId = 400;
      const askCards: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const askUpdates: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const taskCards: Array<{ msgId: number; chatId: number; snapshot: AssistantTaskSnapshot }> = [];
      const taskUpdates: Array<{ msgId: number; chatId: number; snapshot: AssistantTaskSnapshot }> = [];
      const presences: Array<{ chatId: number; kind: PresenceKind }> = [];

      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async () => nextMsgId++,
        sendAskCard: async (chatId, _cardId, snapshot) => {
          const msgId = nextMsgId++;
          askCards.push({ msgId, chatId, snapshot });
          return msgId;
        },
        sendAskUpdate: async (chatId, msgId, snapshot) => {
          askUpdates.push({ msgId, chatId, snapshot });
        },
        sendAssistantTaskCard: async (chatId, _taskId, snapshot) => {
          const msgId = nextMsgId++;
          taskCards.push({ msgId, chatId, snapshot });
          return msgId;
        },
        sendAssistantTaskUpdate: async (chatId, msgId, snapshot) => {
          taskUpdates.push({ msgId, chatId, snapshot });
        },
        sendPresence: async (chatId, kind) => {
          presences.push({ chatId, kind });
        },
        fetchWebxdcUpdates: async () => [],
      };

      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
      });

      try {
        await agent.handleIncomingText(10, 1, "engega la tasca llarga");
        await waitFor(() => askCards.length === 1 && taskCards.length === 1);
        await waitFor(() => presences.some((p) => p.kind === "waiting_for_user"));

        const beforeStopCount = presences.length;
        const stopRes = await agent.handleWebxdcUpdate(10, taskCards[0]!.msgId, 2, {
          v: 1,
          action: "stop",
        });
        assert.equal(stopRes, "delivered");

        assert.ok(askUpdates.some((u) => u.msgId === askCards[0]!.msgId && u.snapshot.state === "cancelled"));
        assert.ok(taskUpdates.some((u) => u.msgId === taskCards[0]!.msgId && u.snapshot.state === "stopped"));

        const afterStop = presences.slice(beforeStopCount);
        assert.ok(afterStop.some((p) => p.kind === "idle"));
        assert.equal(presences.at(-1)?.kind, "idle");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT prematurely clear waiting_for_user when cancelling one card while another card remains open in the same chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-presence-multi-card-"));
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let mainTurn = 0;
      let bg1Turn = 0;
      let bg2Turn = 0;
      const responder = (ctx: { messages: unknown[] }) => {
        const serialized = JSON.stringify(ctx.messages);
        if (serialized.includes("Brief U")) {
          bg1Turn += 1;
          if (bg1Turn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("ask_user", {
                  prompt: "Pregunta 1",
                  options: [{ id: "a", label: "A" }],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("NO_REPLY");
        }
        if (serialized.includes("Brief Dos")) {
          bg2Turn += 1;
          if (bg2Turn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("ask_user", {
                  prompt: "Pregunta 2",
                  options: [{ id: "b", label: "B" }],
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("NO_REPLY");
        }
        mainTurn += 1;
        if (mainTurn === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("spawn_task", {
                kind: "local",
                title: "Tasca 1",
                brief: "Brief U",
              }),
              fauxToolCall("spawn_task", {
                kind: "local",
                title: "Tasca 2",
                brief: "Brief Dos",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("NO_REPLY");
      };
      faux.setResponses(Array.from({ length: 12 }, () => responder));

      let nextMsgId = 500;
      const askCards: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const askUpdates: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
      const taskUpdates: Array<{ msgId: number; chatId: number; snapshot: AssistantTaskSnapshot }> = [];
      const presences: Array<{ chatId: number; kind: PresenceKind }> = [];

      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async () => nextMsgId++,
        sendAskCard: async (chatId, _cardId, snapshot) => {
          const msgId = nextMsgId++;
          askCards.push({ msgId, chatId, snapshot });
          return msgId;
        },
        sendAskUpdate: async (chatId, msgId, snapshot) => {
          askUpdates.push({ msgId, chatId, snapshot });
        },
        sendAssistantTaskCard: async () => nextMsgId++,
        sendAssistantTaskUpdate: async (chatId, msgId, snapshot) => {
          taskUpdates.push({ msgId, chatId, snapshot });
        },
        sendPresence: async (chatId, kind) => {
          presences.push({ chatId, kind });
        },
        fetchWebxdcUpdates: async () => [],
      };

      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
      });

      try {
        await agent.handleIncomingText(10, 1, "llança dues tasques");
        await waitFor(() => askCards.length === 2);

        const firstCard = askCards[0]!;
        const secondCard = askCards[1]!;

        // Cancel only the first card while the second card is still open.
        const beforeFirstCancel = presences.length;
        const res1 = await agent.handleWebxdcUpdate(10, firstCard.msgId, 2, {
          v: 1,
          action: "dismiss",
          baseSeq: firstCard.snapshot.seq,
        });
        assert.equal(res1, "delivered");
        await waitFor(() => taskUpdates.some((u) => u.snapshot.state === "done"));

        const afterFirstCancel = presences.slice(beforeFirstCancel);
        assert.equal(
          afterFirstCancel.some((p) => p.kind === "idle"),
          false,
          "must not emit idle while second card is still open",
        );

        // Now cancel the second card -> all cards closed, presence clears to idle.
        const beforeSecondCancel = presences.length;
        const res2 = await agent.handleWebxdcUpdate(10, secondCard.msgId, 2, {
          v: 1,
          action: "dismiss",
          baseSeq: secondCard.snapshot.seq,
        });
        assert.equal(res2, "delivered");
        await waitFor(() => presences.slice(beforeSecondCancel).some((p) => p.kind === "idle"));
        assert.equal(presences.at(-1)?.kind, "idle");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
