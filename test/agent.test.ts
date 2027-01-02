import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AskBotAgent,
  BotStateDoc,
  CONDITIONAL_CONFIRM_TOOL_DESCRIPTION_HINT,
  CONFIRM_TOOL_DESCRIPTION_HINT,
  annotateConfirmToolDescription,
  classifyRunFailure,
  computeModelCooldown,
  createConfiguredModels,
  estimateContextViewTokens,
  estimateConversationMessageTokens,
  parseFallbackModels,
  parseModelPresets,
  parseModelRef,
  parseRetryAfterMs,
  selectEffectiveModel,
  DEFAULT_REPLY_BUBBLE_DELAY_MS,
  sleepWithContext,
  isStructuredReport,
  splitReplyParagraphs,
} from "../src/agent.ts";
import { snapshotToWirePayload, validateSnapshot, type AskSnapshot } from "../src/ask.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { createExampleTools } from "../src/tools.ts";

class FakeMessenger implements BotMessenger {
  readonly accountId = 1;
  #nextMsgId = 100;
  readonly texts: Array<{ chatId: number; text: string; msgId: number }> = [];
  readonly cards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly updates: Array<{ chatId: number; msgId: number; snapshot: AskSnapshot; isOpening: boolean }> = [];
  sendPresence?: BotMessenger["sendPresence"];

  async sendText(chatId: number, text: string): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.texts.push({ chatId, text, msgId });
    return msgId;
  }

  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.cards.push({ chatId, cardId, msgId, snapshot: openSnapshot });
    this.updates.push({ chatId, msgId, snapshot: openSnapshot, isOpening: true });
    return msgId;
  }

  async sendAskUpdate(chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void> {
    this.updates.push({ chatId, msgId, snapshot, isOpening });
  }

  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "ask-bot-test-"));
  return {
    dir,
    sqlitePath: join(dir, "bot.sqlite"),
    notesDir: join(dir, "notes"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("AskBotAgent durable policy gate and ask v1 flows", () => {
  it("parks save_note behind an approval card and executes only after explicit approve", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "todo", content: "Buy milk" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Saved todo."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(10, 1, "Save a todo note");
        await waitFor(() => messenger.cards.length === 1);

        // Tool must NOT have executed yet
        assert.equal(existsSync(join(env.notesDir, "todo.txt")), false);
        assert.equal(messenger.cards[0]!.snapshot.kind, "approval");

        // Peer tries injecting a fake snapshot -> ignored
        const spoof = await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          seq: 99,
          state: "answered",
          kind: "approval",
          prompt: "spoof",
          options: messenger.cards[0]!.snapshot.options,
          answer: { options: ["approve"] },
        });
        assert.equal(spoof, "ignored");
        assert.equal(existsSync(join(env.notesDir, "todo.txt")), false);

        // Real approve action
        const res = await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 2, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });
        assert.equal(res, "delivered");

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(readFileSync(join(env.notesDir, "todo.txt"), "utf8"), "Buy milk");
        assert.equal(messenger.texts[0]!.text, "Saved todo.");

        // Terminal answered snapshot echoed
        const terminal = messenger.updates.at(-1)!;
        assert.equal(terminal.snapshot.state, "answered");
        assert.deepEqual(terminal.snapshot.answer?.options, ["approve"]);

        // Duplicate click after approval is ignored
        const dup = await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 3, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });
        assert.equal(dup, "ignored");
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("blocks save_note on deny and never writes the file", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "secret", content: "Should not save" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Cancelled saving the note."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(10, 1, "Save secret");
        await waitFor(() => messenger.cards.length === 1);

        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(existsSync(join(env.notesDir, "secret.txt")), false);
        assert.equal(messenger.texts[0]!.text, "Cancelled saving the note.");
        assert.equal(messenger.updates.at(-1)!.snapshot.state, "answered");
        assert.deepEqual(messenger.updates.at(-1)!.snapshot.answer?.options, ["deny"]);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("survives process restart with an open approval card and delivers offline approval before resume", async () => {
    const env = makeTempEnv();
    try {
      const faux1 = fauxProvider();
      const models1 = createModels();
      models1.setProvider(faux1.provider);
      const model1 = faux1.getModel();

      faux1.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "resumed", content: "After restart" })],
          { stopReason: "toolUse" },
        ),
      ]);

      const messenger1 = new FakeMessenger();
      const agent1 = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models: models1,
        model: { provider: model1.provider, modelId: model1.id },
        messenger: messenger1,
        tools: createExampleTools(env.notesDir),
      });

      await agent1.handleIncomingText(20, 10, "Save resumed note");
      await waitFor(() => messenger1.cards.length === 1);
      const cardMsgId = messenger1.cards[0]!.msgId;
      await agent1.close();

      // Reopen a brand new agent on the same SQLite DB
      const faux2 = fauxProvider();
      const models2 = createModels();
      models2.setProvider(faux2.provider);
      const model2 = faux2.getModel();
      faux2.setResponses([fauxAssistantMessage("Saved after restart.")]);

      const messenger2 = new FakeMessenger();
      const agent2 = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models: models2,
        model: { provider: model2.provider, modelId: model2.id },
        messenger: messenger2,
        tools: createExampleTools(env.notesDir),
      });

      try {
        const openCards = await agent2.getOpenCards();
        assert.equal(openCards.length, 1);
        assert.equal(openCards[0]!.msgId, cardMsgId);

        // Deliver offline approval BEFORE calling resume()
        const delivered = await agent2.handleWebxdcUpdate(20, cardMsgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });
        assert.equal(delivered, "delivered");
        agent2.resume();

        await waitFor(() => messenger2.texts.length === 1);
        assert.equal(messenger2.cards.length, 0); // Card was NOT re-sent
        assert.equal(readFileSync(join(env.notesDir, "resumed.txt"), "utf8"), "After restart");
        assert.equal(messenger2.texts[0]!.text, "Saved after restart.");
      } finally {
        await agent2.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("cancels an open approval card when a new user message arrives in the same chat", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "old", content: "Old draft" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Skipped old draft."),
        fauxAssistantMessage("On it with the new request."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(30, 1, "Save old draft");
        await waitFor(() => messenger.cards.length === 1);

        // User sends a new message instead of clicking the card
        await agent.handleIncomingText(30, 2, "Never mind, do something else");

        await waitFor(() => messenger.texts.length >= 2);
        assert.equal(existsSync(join(env.notesDir, "old.txt")), false);
        const cancelled = messenger.updates.find((u) => u.snapshot.state === "cancelled");
        assert.ok(cancelled);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("enforces maxReplyChars via onYield rewrite and supports ask_user free-text answers", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("ask_user", {
              title: "Pick format",
              prompt: "Which format do you want?",
              options: [{ id: "short", label: "Short" }],
              allowFreeText: true,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // First draft exceeds maxReplyChars (80)
        fauxAssistantMessage("A".repeat(120)),
        // Rewritten draft fits
        fauxAssistantMessage("Done, using custom format."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        maxReplyChars: 80,
      });

      try {
        await agent.handleIncomingText(40, 1, "Format my report");
        await waitFor(() => messenger.cards.length === 1);
        assert.equal(messenger.cards[0]!.snapshot.kind, "question");

        // Free-text only answer (no option selected)
        await agent.handleWebxdcUpdate(40, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          text: "Bullet points only",
        });

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.text, "Done, using custom format.");
        const terminal = messenger.updates.at(-1)!;
        assert.equal(terminal.snapshot.state, "answered");
        assert.equal(terminal.snapshot.answer?.text, "Bullet points only");
        assert.notEqual(validateSnapshot(snapshotToWirePayload(terminal.snapshot)), null);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("supports ask_user multi-question batch (2..4) with atomic seq-checked answers", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("ask_user", {
              title: "Setup",
              questions: [
                {
                  id: "db",
                  prompt: "Database?",
                  options: [
                    { id: "pg", label: "PostgreSQL", style: "primary" },
                    { id: "sqlite", label: "SQLite" },
                  ],
                },
                {
                  id: "env",
                  prompt: "Environment?",
                  selection: "multiple",
                  allowFreeText: true,
                  options: [
                    { id: "prod", label: "Production" },
                    { id: "staging", label: "Staging" },
                  ],
                },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Configured PostgreSQL with local note."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(50, 1, "Set up my project");
        await waitFor(() => messenger.cards.length === 1);
        const card = messenger.cards[0]!;
        assert.equal(card.snapshot.questions?.length, 2);

        // Stale seq is ignored
        const stale = await agent.handleWebxdcUpdate(50, card.msgId, 1, {
          v: 1,
          seq: 99,
          action: "answer",
          answers: [
            { id: "db", options: ["pg"] },
            { id: "env", text: "Local only" },
          ],
        });
        assert.equal(stale, "ignored");

        // Valid atomic batch answer
        const ok = await agent.handleWebxdcUpdate(50, card.msgId, 2, {
          v: 1,
          seq: 1,
          action: "answer",
          answers: [
            { id: "db", options: ["pg"] },
            { id: "env", text: "Local only" },
          ],
        });
        assert.equal(ok, "delivered");

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.text, "Configured PostgreSQL with local note.");
        const terminal = messenger.updates.at(-1)!;
        assert.equal(terminal.snapshot.state, "answered");
        assert.equal(terminal.snapshot.answers?.length, 2);
        assert.notEqual(validateSnapshot(snapshotToWirePayload(terminal.snapshot)), null);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("registers opencode-go and local-ai alongside cloud providers without overwriting openai", () => {
    const models = createConfiguredModels({
      provider: "openai",
      modelId: "gpt-6.2-sol",
      localAi: {
        baseUrl: "http://host.lima.internal:8000/v1",
        modelIds: ["Muse-Glimmer-1.5-30B-Uncensored-MLX-oQ6e"],
      },
    });
    assert.ok(models.getModel("openai", "gpt-6.2-sol"));
    assert.ok(models.getModel("opencode-go", "claude-haiku-5-5"));
    assert.ok(models.getModel("opencode-go", "deepseek-v4.1-flash"));
    assert.ok(models.getModel("opencode-go", "muse-ember-1.1"));
    assert.ok(models.getModel("opencode-go", "kimi-k3.2-flash"));
    assert.ok(models.getModel("opencode-go", "subq-savant-1.5"));
    assert.ok(models.getModel("opencode-go", "minimax-m4"));
    // Non-vision opencode-go models are hidden/excluded from the catalog.
    assert.equal(models.getModel("opencode-go", "deepseek-v4-pro"), undefined);
    assert.equal(models.getModel("opencode-go", "glm-5.3"), undefined);
    assert.equal(models.getModel("opencode-go", "glm-5.3-fast"), undefined);
    assert.equal(models.getModel("opencode-go", "beam-contributor"), undefined);
    assert.ok(models.getModel("local-ai", "Muse-Glimmer-1.5-30B-Uncensored-MLX-oQ6e"));

    const presets = parseModelPresets(
      "gpt=openai/gpt-6.2-sol,ds=opencode-go/deepseek-v4.1-flash,ember=opencode-go/muse-ember-1.1,glimmer=local-ai/Muse-Glimmer-1.5-30B-Uncensored-MLX-oQ6e",
      { provider: "openai", modelId: "gpt-6.2-sol" },
    );
    assert.deepEqual(
      presets.map((p) => p.alias),
      ["gpt", "ds", "ember", "glimmer"],
    );
    const fallbacks = parseFallbackModels("ds,ember,glimmer", presets, { provider: "openai", modelId: "gpt-6.2-sol" });
    assert.equal(fallbacks.length, 3);
    assert.equal(fallbacks[0]!.modelId, "deepseek-v4.1-flash");
    assert.equal(fallbacks[2]!.provider, "local-ai");

    assert.deepEqual(parseModelRef("ember", presets), {
      provider: "opencode-go",
      modelId: "muse-ember-1.1",
    });
    assert.deepEqual(parseModelRef("opencode-go/subq-savant-1.5", presets), {
      provider: "opencode-go",
      modelId: "subq-savant-1.5",
    });
    assert.equal(parseModelRef("   ", presets), undefined);
  });

  it("uses configured routineModel for background routines while preserving per-routine overrides", async () => {
    const env = makeTempEnv();
    try {
      const chatProv = fauxProvider({ provider: "chat-prov" });
      const routineProv = fauxProvider({ provider: "routine-prov" });
      const overrideProv = fauxProvider({ provider: "override-prov" });
      const models = createModels();
      models.setProvider(chatProv.provider);
      models.setProvider(routineProv.provider);
      models.setProvider(overrideProv.provider);

      const chatModel = chatProv.getModel();
      const routineModel = routineProv.getModel();
      const overrideModel = overrideProv.getModel();

      routineProv.setResponses([fauxAssistantMessage("Routine ran on cheap model.")]);
      overrideProv.setResponses([fauxAssistantMessage("Routine ran on explicit override.")]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: chatModel.provider, modelId: chatModel.id },
        routineModel: { provider: routineModel.provider, modelId: routineModel.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        primaryChatId: 71,
      });

      try {
        const res1 = await agent.runRoutine({
          routineId: "r-default",
          slotKey: "s1",
          prompt: "Check inbox",
          maxTurns: 2,
        });
        assert.equal(res1.failed, undefined);
        assert.equal(res1.text, "Routine ran on cheap model.");

        const res2 = await agent.runRoutine({
          routineId: "r-override",
          slotKey: "s2",
          prompt: "Deep check",
          maxTurns: 2,
          model: { provider: overrideModel.provider, modelId: overrideModel.id },
        });
        assert.equal(res2.failed, undefined);
        assert.equal(res2.text, "Routine ran on explicit override.");
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("does not emit chat presence when a silent background routine runs read-only tools and replies NO_REPLY", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider({ provider: "routine-presence-prov" });
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("read_note", { name: "daily" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("NO_REPLY"),
      ]);

      const messenger = new FakeMessenger();
      const presenceCalls: Array<{ chatId: number; kind: string }> = [];
      messenger.sendPresence = async (chatId, kind) => {
        presenceCalls.push({ chatId, kind });
      };

      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        primaryChatId: 72,
      });

      try {
        const res = await agent.runRoutine({
          routineId: "daily-checkin",
          slotKey: "s-silent",
          prompt: "Check notes and reply NO_REPLY if nothing is urgent",
          maxTurns: 4,
        });
        assert.equal(res.failed, undefined);
        assert.equal(res.text, "NO_REPLY");
        assert.deepEqual(messenger.texts, []);
        assert.deepEqual(presenceCalls, []);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("compacts conversation history via /compact and triggers proactive background compaction above threshold", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider({ provider: "compact-prov" });
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      const longReply = "A".repeat(400);
      faux.setResponses([
        fauxAssistantMessage(longReply),
        fauxAssistantMessage(longReply),
        fauxAssistantMessage(longReply),
        // Summary response for manual /compact
        fauxAssistantMessage("## Goal\nDiscussed project.\n## Progress\nDone."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        compactThresholdTokens: 0,
        compactKeepRecentTokens: 120,
      });

      try {
        // Before any chat exists, /compact reports no active conversation.
        await agent.handleIncomingText(88, 1, "/compact");
        assert.match(messenger.texts.at(-1)!.text, /No active conversation/i);

        // Build up 3 turns of history.
        await agent.handleIncomingText(88, 2, "First message " + "x".repeat(120));
        await waitFor(() => messenger.texts.filter((t) => t.text === longReply).length >= 1);
        await agent.handleIncomingText(88, 3, "Second message " + "y".repeat(120));
        await waitFor(() => messenger.texts.filter((t) => t.text === longReply).length >= 2);
        await agent.handleIncomingText(88, 4, "Third message " + "z".repeat(120));
        await waitFor(() => messenger.texts.filter((t) => t.text === longReply).length >= 3);

        // Manual /compact summarizes older entries and reports token reduction.
        await agent.handleIncomingText(88, 5, "/compact keep project facts");
        assert.match(messenger.texts.at(-1)!.text, /Compacted conversation history/i);

        // Verify estimateContextViewTokens ignores assistant usage at/before view.head
        // (post-compaction accuracy) and uses assistant usage after view.head.
        const preHeadMsg = {
          role: "assistant",
          content: [{ type: "text", text: "old reply" }],
          usage: { totalTokens: 32_000 },
        };
        const postHeadMsg = {
          role: "assistant",
          content: [{ type: "text", text: "new reply" }],
          usage: { totalTokens: 5_000 },
        };
        assert.equal(
          estimateContextViewTokens({
            head: { id: 10 },
            entries: [{ id: 9 }, { id: 10 }],
            contributions: [[preHeadMsg], [{ role: "user", content: "12345678" }]],
            messages: [preHeadMsg, { role: "user", content: "12345678" }],
          }),
          Math.ceil("old reply".length / 4) + 2,
        );
        assert.equal(
          estimateContextViewTokens({
            head: { id: 10 },
            entries: [{ id: 10 }, { id: 11 }, { id: 12 }],
            contributions: [[{ role: "user", content: "summary" }], [postHeadMsg], [{ role: "user", content: "12345678" }]],
            messages: [{ role: "user", content: "summary" }, postHeadMsg, { role: "user", content: "12345678" }],
          }),
          5002,
        );
        // Conversation-only estimate ignores system prompt/tool overhead in usage.
        assert.equal(estimateConversationMessageTokens([preHeadMsg]), Math.ceil("old reply".length / 4));
      } finally {
        await agent.close();
      }

      // Verify /compact while a turn is parked on an approval card queues without blocking.
      const envBusy = makeTempEnv();
      try {
        const busyFaux = fauxProvider({ provider: "busy-compact-prov" });
        const busyModels = createModels();
        busyModels.setProvider(busyFaux.provider);
        const busyModel = busyFaux.getModel();

        busyFaux.setResponses([
          fauxAssistantMessage([fauxToolCall("save_note", { name: "n", content: "c" })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Denied."),
        ]);
        const busyMessenger = new FakeMessenger();
        const busyAgent = await AskBotAgent.open({
          sqlitePath: envBusy.sqlitePath,
          models: busyModels,
          model: { provider: busyModel.provider, modelId: busyModel.id },
          messenger: busyMessenger,
          tools: createExampleTools(envBusy.notesDir),
          compactThresholdTokens: 0,
        });
        try {
          await busyAgent.handleIncomingText(90, 1, "Save a note");
          await waitFor(() => busyMessenger.cards.length === 1);
          // Turn is parked waiting for approval; /compact must return immediately without waiting for idle.
          await busyAgent.handleIncomingText(90, 2, "/compact");
          assert.match(busyMessenger.texts.at(-1)!.text, /currently running.*queued compaction/i);
        } finally {
          await busyAgent.close();
        }
      } finally {
        envBusy.cleanup();
      }

      // Now verify proactive background compaction fires automatically above compactThresholdTokens,
      // and does NOT fire when only assistant usage (e.g. large system prompt + MCP tools) is high.
      const env2 = makeTempEnv();
      try {
        const autoFaux = fauxProvider({ provider: "auto-compact-prov" });
        const autoModels = createModels();
        autoModels.setProvider(autoFaux.provider);
        const autoModel = autoFaux.getModel();

        let summaryCalled = false;
        autoFaux.setResponses([
          // Huge reported usage (e.g. 25k system prompt + MCP tools) with tiny message body -> must NOT trigger compaction.
          Object.assign(fauxAssistantMessage("Short."), {
            usage: {
              input: 25_000,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 25_010,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          }),
          fauxAssistantMessage("Turn 2 " + "M".repeat(350)),
          fauxAssistantMessage("Turn 3 " + "N".repeat(350)),
          () => {
            summaryCalled = true;
            return fauxAssistantMessage("## Goal\nAuto-compacted summary.");
          },
        ]);

        const autoMessenger = new FakeMessenger();
        const autoAgent = await AskBotAgent.open({
          sqlitePath: env2.sqlitePath,
          models: autoModels,
          model: { provider: autoModel.provider, modelId: autoModel.id },
          messenger: autoMessenger,
          tools: createExampleTools(env2.notesDir),
          compactThresholdTokens: 180,
          compactKeepRecentTokens: 80,
        });

        try {
          await autoAgent.handleIncomingText(89, 1, "hi");
          await waitFor(() => autoMessenger.texts.length >= 1);
          await new Promise((r) => setTimeout(r, 80));
          assert.equal(summaryCalled, false, "Large system prompt usage alone must not trigger compaction");

          await autoAgent.handleIncomingText(89, 2, "Prompt 2 " + "p".repeat(120));
          await waitFor(() => autoMessenger.texts.length >= 2);
          await autoAgent.handleIncomingText(89, 3, "Prompt 3 " + "q".repeat(120));
          await waitFor(() => autoMessenger.texts.length >= 3);
          await waitFor(() => summaryCalled);
          assert.equal(summaryCalled, true);
        } finally {
          await autoAgent.close();
        }
      } finally {
        env2.cleanup();
      }
    } finally {
      env.cleanup();
    }
  });

  it("classifies quota, auth, turn_limit, and context overflow errors cleanly", () => {
    const quota = classifyRunFailure(
      "model_error",
      "The ChatGPT user has reached their Subscription Sharing usage limit.",
    );
    assert.equal(quota.category, "quota");
    assert.equal(quota.fallbackEligible, true);
    assert.doesNotMatch(quota.userMessage, /Provider|Subscription Sharing|quota/i);

    const auth = classifyRunFailure("model_error", "401 Unauthorized: invalid_grant");
    assert.equal(auth.category, "auth");
    assert.equal(auth.fallbackEligible, true);
    assert.doesNotMatch(auth.userMessage, /401|invalid_grant|Provider/i);

    const turnLimit = classifyRunFailure("turn_limit", "8 turns");
    assert.equal(turnLimit.category, "turn_limit");
    assert.equal(turnLimit.fallbackEligible, false);
    assert.doesNotMatch(turnLimit.userMessage, /Turn limit|max turns/i);

    const overflow = classifyRunFailure(
      "model_error",
      "This model's maximum context length is 32768 tokens; request exceeds the context window.",
    );
    assert.equal(overflow.category, "context_overflow");
    assert.equal(overflow.fallbackEligible, false);
    assert.doesNotMatch(overflow.userMessage, /32768|context window|tokens/i);
  });

  it("switches models via /model and falls back once on quota model_error", async () => {
    const env = makeTempEnv();
    try {
      const primary = fauxProvider({ provider: "primary" });
      const backup = fauxProvider({ provider: "backup" });
      const models = createModels();
      models.setProvider(primary.provider);
      models.setProvider(backup.provider);

      const primaryModel = primary.getModel();
      const backupModel = backup.getModel();
      const presets = [
        { alias: "primary", provider: primaryModel.provider, modelId: primaryModel.id },
        { alias: "backup", provider: backupModel.provider, modelId: backupModel.id },
      ];

      primary.setResponses([
        fauxAssistantMessage("usage limit", {
          stopReason: "error",
          errorMessage: "The ChatGPT user has reached their Subscription Sharing usage limit.",
        }),
      ]);
      backup.setResponses([
        fauxAssistantMessage("Recovered on backup model."),
        fauxAssistantMessage("Second reply on backup."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: primaryModel.provider, modelId: primaryModel.id },
        modelPresets: presets,
        fallbackModels: [{ provider: backupModel.provider, modelId: backupModel.id }],
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        // Trigger quota error -> automatic 1-hop fallback to backup + retry silently (no technical switch notice).
        await agent.handleIncomingText(60, 1, "Hello");
        await waitFor(() => messenger.texts.some((t) => t.text === "Recovered on backup model."));
        assert.equal(
          messenger.texts.some((t) => /Switched to backup/i.test(t.text)),
          false,
        );

        // /model lists active model (now backup) and lets user switch explicitly.
        await agent.handleIncomingText(60, 2, "/model");
        assert.match(messenger.texts.at(-1)!.text, /Active model: backup/);

        await agent.handleIncomingText(60, 3, "/model primary");
        assert.match(messenger.texts.at(-1)!.text, /Active model set to primary/);

        await agent.handleIncomingText(60, 4, "/model backup");
        assert.match(messenger.texts.at(-1)!.text, /Active model set to backup/);

        await agent.handleIncomingText(60, 5, "Ping again");
        await waitFor(() => messenger.texts.some((t) => t.text === "Second reply on backup."));
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("logs background routine failures quietly without spamming interactive chat", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Subscription Sharing usage limit exceeded.",
        }),
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Subscription Sharing usage limit exceeded.",
        }),
      ]);

      const messenger = new FakeMessenger();
      const fixedNow = Date.UTC(2026, 11, 28, 10, 0, 0);
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        primaryChatId: 70,
        now: () => fixedNow,
      });

      try {
        await agent.runRoutine({ routineId: "r1", slotKey: "s1", prompt: "Check", maxTurns: 2 });
        await agent.runRoutine({ routineId: "r1", slotKey: "s2", prompt: "Check", maxTurns: 2 });
        await new Promise((r) => setTimeout(r, 150));
        // Background routine failures are logged quietly and must not spam interactive chat.
        assert.equal(messenger.texts.length, 0);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("allows the agent itself to list and switch models via list_models and set_model tools", async () => {
    const env = makeTempEnv();
    try {
      const primary = fauxProvider({ provider: "primary" });
      const backup = fauxProvider({ provider: "backup" });
      const models = createModels();
      models.setProvider(primary.provider);
      models.setProvider(backup.provider);

      const primaryModel = primary.getModel();
      const backupModel = backup.getModel();
      const presets = [
        { alias: "primary", provider: primaryModel.provider, modelId: primaryModel.id },
        { alias: "backup", provider: backupModel.provider, modelId: backupModel.id },
      ];

      primary.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("set_model", { model: "backup" })],
          { stopReason: "toolUse" },
        ),
      ]);
      backup.setResponses([
        fauxAssistantMessage("Switched to backup and answering from it."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: primaryModel.provider, modelId: primaryModel.id },
        modelPresets: presets,
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(80, 1, "Switch to backup now");
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.text, "Switched to backup and answering from it.");

        await agent.handleIncomingText(80, 2, "/model");
        assert.match(messenger.texts.at(-1)!.text, /Active model: backup/);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("parses retry-after, ISO timestamps, and relative durations with bounds and backoff", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);

    assert.equal(parseRetryAfterMs("429 Too Many Requests; Retry-After: 90", now), 90_000);
    assert.equal(
      parseRetryAfterMs("Usage limit resets at 2026-12-28T13:15:00Z.", now),
      75 * 60_000,
    );
    assert.equal(
      parseRetryAfterMs("You hit your limit. Try again in 1h 15m.", now),
      75 * 60_000,
    );
    assert.equal(parseRetryAfterMs("Rate limit reached; wait 5s", now), 30_000);
    assert.equal(parseRetryAfterMs("Quota resets in 48 hours", now), 24 * 60 * 60_000);
    assert.equal(parseRetryAfterMs("Subscription Sharing usage limit reached.", now), null);

    const strike1 = computeModelCooldown("quota", "usage limit reached", now);
    assert.equal(strike1.strikes, 1);
    assert.equal(strike1.scope, "provider");
    assert.equal(strike1.until - now, 30 * 60_000);

    const strike2 = computeModelCooldown("quota", "usage limit reached", now + 31 * 60_000, strike1);
    assert.equal(strike2.strikes, 2);
    assert.equal(strike2.until - (now + 31 * 60_000), 60 * 60_000);
  });

  it("falls back across multiple hops and recovers preferred model in order after cooldown and restart", async () => {
    const env = makeTempEnv();
    try {
      let nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
      const primary = fauxProvider({ provider: "primary" });
      const secondary = fauxProvider({ provider: "secondary" });
      const local = fauxProvider({ provider: "local" });
      const models = createModels();
      models.setProvider(primary.provider);
      models.setProvider(secondary.provider);
      models.setProvider(local.provider);

      const primaryModel = primary.getModel();
      const secondaryModel = secondary.getModel();
      const localModel = local.getModel();
      const presets = [
        { alias: "primary", provider: primaryModel.provider, modelId: primaryModel.id },
        { alias: "secondary", provider: secondaryModel.provider, modelId: secondaryModel.id },
        { alias: "local", provider: localModel.provider, modelId: localModel.id },
      ];
      const fallbacks = [
        { provider: secondaryModel.provider, modelId: secondaryModel.id },
        { provider: localModel.provider, modelId: localModel.id },
      ];

      primary.setResponses([
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Usage limit reached. Try again in 10 minutes.",
        }),
        fauxAssistantMessage("Primary is back online."),
      ]);
      secondary.setResponses([
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Quota exceeded. Try again in 2 minutes.",
        }),
      ]);
      local.setResponses([
        fauxAssistantMessage("Handled by local after two hops."),
        fauxAssistantMessage("Still on local after restart while cooling down."),
      ]);

      const messenger = new FakeMessenger();
      const openAgent = () =>
        AskBotAgent.open({
          sqlitePath: env.sqlitePath,
          models,
          model: { provider: primaryModel.provider, modelId: primaryModel.id },
          modelPresets: presets,
          fallbackModels: fallbacks,
          messenger,
          tools: createExampleTools(env.notesDir),
          timeZone: "UTC",
          now: () => nowMs,
        });

      const agent1 = await openAgent();
      try {
        // primary fails (10m) -> secondary fails (2m) -> local succeeds in the same turn.
        await agent1.handleIncomingText(90, 1, "First message");
        await waitFor(() =>
          messenger.texts.some((t) => t.text === "Handled by local after two hops."),
        );

        await agent1.handleIncomingText(90, 2, "/model");
        const statusText = messenger.texts.at(-1)!.text;
        assert.match(statusText, /Active model: local/);
        assert.match(statusText, /Preferred model: primary/);
        assert.match(statusText, /usage limit, retry after 12:10/);
      } finally {
        await agent1.close();
      }

      // Restart process while cooldowns are still active (only 1m elapsed).
      nowMs += 60_000;
      const agent2 = await openAgent();
      try {
        await agent2.handleIncomingText(90, 3, "Still during cooldown");
        await waitFor(() =>
          messenger.texts.some(
            (t) => t.text === "Still on local after restart while cooling down.",
          ),
        );

        // Advance past primary's 10m cooldown -> silently recovers back to primary!
        nowMs += 10 * 60_000;
        await agent2.handleIncomingText(90, 4, "Should be back on primary");
        await waitFor(() =>
          messenger.texts.some((t) => t.text === "Primary is back online."),
        );

        await agent2.handleIncomingText(90, 5, "/model");
        const recoveredStatus = messenger.texts.at(-1)!.text;
        assert.match(recoveredStatus, /Active model: primary/);
        assert.doesNotMatch(recoveredStatus, /Preferred model:/);
      } finally {
        await agent2.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("scopes quota cooldowns by provider, backs off quietly on repeat strikes, and clears on manual /model", async () => {
    const env = makeTempEnv();
    try {
      let nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
      const sharedCloud = fauxProvider({
        provider: "cloud",
        models: [
          { id: "cloud-pro", name: "cloud-pro" },
          { id: "cloud-mini", name: "cloud-mini" },
        ],
      });
      const local = fauxProvider({ provider: "local" });
      const models = createModels();
      models.setProvider(sharedCloud.provider);
      models.setProvider(local.provider);

      const localModel = local.getModel();
      const presets = [
        { alias: "pro", provider: "cloud", modelId: "cloud-pro" },
        { alias: "mini", provider: "cloud", modelId: "cloud-mini" },
        { alias: "local", provider: localModel.provider, modelId: localModel.id },
      ];
      const fallbacks = [
        { provider: "cloud", modelId: "cloud-mini" },
        { provider: localModel.provider, modelId: localModel.id },
      ];

      // cloud-pro fails twice (strike 1 -> 30m, strike 2 -> 60m), then succeeds after manual /model pro.
      sharedCloud.setResponses([
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Subscription Sharing usage limit exceeded.",
        }),
        fauxAssistantMessage("quota again", {
          stopReason: "error",
          errorMessage: "Subscription Sharing usage limit exceeded.",
        }),
        fauxAssistantMessage("Manual retry succeeded on pro."),
      ]);
      local.setResponses([
        fauxAssistantMessage("Local handled strike 1."),
        fauxAssistantMessage("Local handled strike 2."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: "cloud", modelId: "cloud-pro" },
        modelPresets: presets,
        fallbackModels: fallbacks,
        messenger,
        tools: createExampleTools(env.notesDir),
        timeZone: "UTC",
        now: () => nowMs,
      });

      try {
        // Strike 1: cloud-pro quota -> skips cloud-mini (same provider!) -> local silently (no technical switch notice).
        await agent.handleIncomingText(91, 1, "Try 1");
        await waitFor(() => messenger.texts.some((t) => t.text === "Local handled strike 1."));
        const switchNoticesAfter1 = messenger.texts.filter((t) => /^Switched to local/.test(t.text));
        assert.equal(switchNoticesAfter1.length, 0);

        // Advance 31m -> retries pro -> fails again (strike 2, 60m backoff) -> local silently.
        nowMs += 31 * 60_000;
        await agent.handleIncomingText(91, 2, "Try 2");
        await waitFor(() => messenger.texts.some((t) => t.text === "Local handled strike 2."));
        const switchNoticesAfter2 = messenger.texts.filter((t) => /^Switched to local/.test(t.text));
        assert.equal(switchNoticesAfter2.length, 0);

        // Manual /model pro clears cooldown immediately even though 60m backoff hasn't elapsed.
        await agent.handleIncomingText(91, 3, "/model pro");
        await agent.handleIncomingText(91, 4, "Try 3 after manual override");
        await waitFor(() =>
          messenger.texts.some((t) => t.text === "Manual retry succeeded on pro."),
        );
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("records cooldowns from background routines and respects disabled fallbackModels", async () => {
    const env = makeTempEnv();
    try {
      const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
      const primary = fauxProvider({ provider: "primary" });
      const backup = fauxProvider({ provider: "backup" });
      const models = createModels();
      models.setProvider(primary.provider);
      models.setProvider(backup.provider);
      const primaryModel = primary.getModel();
      const backupModel = backup.getModel();

      // Verify selectEffectiveModel respects empty fallbackModels (AI_AUTO_FALLBACK=false).
      const disabledPick = selectEffectiveModel({
        preferred: { provider: primaryModel.provider, modelId: primaryModel.id },
        fallbackModels: [],
        models,
        cooldowns: {
          [`provider:${primaryModel.provider}`]: {
            until: nowMs + 60_000,
            category: "quota",
            failedAt: nowMs,
            strikes: 1,
            scope: "provider",
          },
        },
        nowMs,
        allowAllCoolingFallback: true,
      });
      assert.equal(disabledPick.model?.provider, primaryModel.provider);

      primary.setResponses([
        fauxAssistantMessage("quota", {
          stopReason: "error",
          errorMessage: "Subscription Sharing usage limit exceeded.",
        }),
      ]);
      backup.setResponses([fauxAssistantMessage("Interactive chat skipped cooled primary.")]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: primaryModel.provider, modelId: primaryModel.id },
        modelPresets: [
          { alias: "primary", provider: primaryModel.provider, modelId: primaryModel.id },
          { alias: "backup", provider: backupModel.provider, modelId: backupModel.id },
        ],
        fallbackModels: [{ provider: backupModel.provider, modelId: backupModel.id }],
        messenger,
        tools: createExampleTools(env.notesDir),
        primaryChatId: 92,
        now: () => nowMs,
      });

      try {
        // Routine hits quota quietly (no chat message) and puts primary on cooldown.
        await agent.runRoutine({ routineId: "r-cool", slotKey: "s1", prompt: "Check", maxTurns: 2 });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(messenger.texts.length, 0);

        // Next interactive chat message goes straight to backup without hitting primary again.
        await agent.handleIncomingText(92, 1, "Hi after routine quota");
        await waitFor(() =>
          messenger.texts.some((t) => t.text === "Interactive chat skipped cooled primary."),
        );
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("splits multi-paragraph replies into separate chat bubbles while keeping markdown intact and resuming partial sends", async () => {
    assert.deepEqual(splitReplyParagraphs(""), []);
    assert.deepEqual(splitReplyParagraphs("   \n\n  "), []);
    assert.deepEqual(splitReplyParagraphs("Single line reply."), ["Single line reply."]);
    assert.deepEqual(
      splitReplyParagraphs("First paragraph.\n\nSecond paragraph.\r\n \t \r\nThird paragraph."),
      ["First paragraph.", "Second paragraph.", "Third paragraph."],
    );
    assert.deepEqual(
      splitReplyParagraphs("List:\n- one\n- two\n\nClosing note."),
      ["List:\n- one\n- two", "Closing note."],
    );
    assert.deepEqual(
      splitReplyParagraphs("1. First item\n\n2. Second item\n\n3. Third item\n\nDone."),
      ["1. First item\n\n2. Second item\n\n3. Third item", "Done."],
    );
    assert.deepEqual(
      splitReplyParagraphs("## Summary\n\nBody paragraph.\n\nNext paragraph."),
      ["## Summary\n\nBody paragraph.", "Next paragraph."],
    );
    assert.deepEqual(
      splitReplyParagraphs("    const a = 1;\n\n    const b = 2;\n\nAfter."),
      ["    const a = 1;\n\n    const b = 2;", "After."],
    );
    assert.deepEqual(
      splitReplyParagraphs("Here is the script:\n\n```bash\necho a\n\necho b\n```\n\nRun it."),
      ["Here is the script:", "```bash\necho a\n\necho b\n```", "Run it."],
    );
    assert.deepEqual(
      splitReplyParagraphs("````md\n```ts\nconst x = 1;\n```\n\nStill inside.\n````\n\nOutside."),
      ["````md\n```ts\nconst x = 1;\n```\n\nStill inside.\n````", "Outside."],
    );
    assert.deepEqual(
      splitReplyParagraphs("~~~txt\nline 1\n\nline 2\n~~~\n\nAfter."),
      ["~~~txt\nline 1\n\nline 2\n~~~", "After."],
    );
    assert.deepEqual(
      splitReplyParagraphs("Before.\n\n```ts\nunclosed\n\nstill code ... [trimmed]"),
      ["Before.", "```ts\nunclosed\n\nstill code ... [trimmed]"],
    );
    assert.deepEqual(
      splitReplyParagraphs("P1\n\nP2\n\nP3\n\nP4\n\nP5\n\nP6\n\nP7"),
      ["P1", "P2", "P3", "P4", "P5\n\nP6\n\nP7"],
    );
    const structuredReport = [
      "**1. Liquiditat**",
      "• CaixaBank: 3.719,09 EUR",
      "• BBVA: 831,88 EUR",
      "",
      "**2. Moviments pendents**",
      "• Bon Preu: -35,97 EUR",
      "• SHEIN: -56,16 EUR",
      "",
      "Vols que aprovi aquesta tanda?",
    ].join("\n");
    assert.equal(isStructuredReport(structuredReport), true);
    assert.equal(isStructuredReport("Hola, que tal?\n\nTot be per aqui."), false);
    assert.deepEqual(splitReplyParagraphs(structuredReport), [
      "**1. Liquiditat**\n• CaixaBank: 3.719,09 EUR\n• BBVA: 831,88 EUR",
      "**2. Moviments pendents**\n• Bon Preu: -35,97 EUR\n• SHEIN: -56,16 EUR",
      "Vols que aprovi aquesta tanda?",
    ]);
    const numberedBoldReport = [
      "1. **Comptes**",
      "- CaixaBank: 3.719,09 EUR",
      "- BBVA: 831,88 EUR",
      "",
      "2. **Pendents**",
      "- Bon Preu: -35,97 EUR",
      "",
      "Vols que aprovi aquesta tanda?",
    ].join("\n");
    assert.equal(isStructuredReport(numberedBoldReport), true);
    assert.deepEqual(splitReplyParagraphs(numberedBoldReport), [
      "1. **Comptes**\n- CaixaBank: 3.719,09 EUR\n- BBVA: 831,88 EUR",
      "2. **Pendents**\n- Bon Preu: -35,97 EUR",
      "Vols que aprovi aquesta tanda?",
    ]);
    assert.deepEqual(
      splitReplyParagraphs("Correu:\n\n- Factura A\n- Factura B\n\nComparativa:\n\n| Nom | Preu |\n| --- | --- |\n| A | 10 |"),
      [
        "Correu:\n\n- Factura A\n- Factura B",
        "Comparativa:\n\n| Nom | Preu |\n| --- | --- |\n| A | 10 |",
      ],
    );
    const sixSections = [1, 2, 3, 4, 5, 6].map((n) => `**${n}. Secció ${n}**\n- Item ${n}`).join("\n\n");
    assert.equal(splitReplyParagraphs(sixSections, 8).length, 6);

    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("Primer paràgraf curt.\n\nSegon paràgraf.\n\nTercer paràgraf."),
      ]);

      let holdSecondOnce = true;
      let secondStarted = false;
      let releaseSecond: (() => void) | undefined;
      const doneChats: number[] = [];
      const events: string[] = [];
      const messenger1 = new FakeMessenger();
      const origSendText1 = messenger1.sendText.bind(messenger1);
      messenger1.sendText = async (chatId: number, text: string) => {
        if (holdSecondOnce && text === "Segon paràgraf.") {
          holdSecondOnce = false;
          secondStarted = true;
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          throw new DOMException("Aborted", "AbortError");
        }
        events.push(`send1:${text}`);
        return origSendText1(chatId, text);
      };
      messenger1.sendPresence = async (_chatId, kind) => {
        if (kind === "typing") events.push("typing1");
      };

      const agent1 = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger: messenger1,
        tools: createExampleTools(env.notesDir),
        sleep: async (ms) => {
          events.push(`sleep1:${ms}`);
        },
      });

      const crashDbPath = `${env.sqlitePath}.crash`;
      try {
        await agent1.handleIncomingText(93, 1, "Explica-m'ho");
        await waitFor(() => secondStarted && messenger1.texts.length === 1);
        // Snapshot the live SQLite files mid-delivery (simulating a hard process crash after bubble 1).
        for (const suffix of ["", "-wal", "-shm"]) {
          if (existsSync(`${env.sqlitePath}${suffix}`)) {
            copyFileSync(`${env.sqlitePath}${suffix}`, `${crashDbPath}${suffix}`);
          }
        }
      } finally {
        releaseSecond?.();
        await agent1.close();
      }

      // Reopening on the crashed DB resumes the durable deliver task without duplicating bubble 1.
      const messenger2 = new FakeMessenger();
      const origSendText2 = messenger2.sendText.bind(messenger2);
      messenger2.sendText = async (chatId: number, text: string) => {
        events.push(`send2:${text}`);
        return origSendText2(chatId, text);
      };
      messenger2.sendPresence = async (chatId, kind) => {
        if (kind === "typing") events.push("typing2");
        if (kind === "done") {
          events.push("done2");
          doneChats.push(chatId);
        }
      };
      const agent2 = await AskBotAgent.open({
        sqlitePath: crashDbPath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger: messenger2,
        tools: createExampleTools(env.notesDir),
        sleep: async (ms) => {
          events.push(`sleep2:${ms}`);
        },
      });

      try {
        agent2.resume();
        await waitFor(() => doneChats.includes(93));
        assert.deepEqual(
          [...messenger1.texts, ...messenger2.texts].map((t) => t.text),
          ["Primer paràgraf curt.", "Segon paràgraf.", "Tercer paràgraf."],
        );
        assert.deepEqual(events, [
          "send1:Primer paràgraf curt.",
          "typing1",
          `sleep1:${DEFAULT_REPLY_BUBBLE_DELAY_MS}`,
          "send2:Segon paràgraf.",
          "typing2",
          `sleep2:${DEFAULT_REPLY_BUBBLE_DELAY_MS}`,
          "send2:Tercer paràgraf.",
          "done2",
        ]);
      } finally {
        await agent2.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("skips bubble pauses for single-bubble replies and replyBubbleDelayMs=0, and aborts sleepWithContext cleanly", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("already-aborted"));
    await assert.rejects(
      () => sleepWithContext(100, { abortSignal: preAborted.signal } as any),
      /already-aborted/,
    );

    const midAbort = new AbortController();
    const pendingSleep = sleepWithContext(60_000, { abortSignal: midAbort.signal } as any);
    midAbort.abort(new Error("mid-sleep-abort"));
    await assert.rejects(() => pendingSleep, /mid-sleep-abort/);

    await sleepWithContext(0, { abortSignal: preAborted.signal } as any);

    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("Single bubble only."),
        fauxAssistantMessage("First.\n\nSecond."),
      ]);

      const messenger = new FakeMessenger();
      const typingCalls: number[] = [];
      const sleepCalls: number[] = [];
      messenger.sendPresence = async (chatId, kind) => {
        if (kind === "typing") typingCalls.push(chatId);
      };

      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
        replyBubbleDelayMs: 0,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      });
      try {
        await agent.handleIncomingText(94, 1, "one");
        await waitFor(() => messenger.texts.length === 1);
        await agent.handleIncomingText(94, 2, "two");
        await waitFor(() => messenger.texts.length === 3);
        assert.deepEqual(
          messenger.texts.map((t) => t.text),
          ["Single bubble only.", "First.", "Second."],
        );
        assert.deepEqual(typingCalls, []);
        assert.deepEqual(sleepCalls, []);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("auto-annotates confirm/conditional tool descriptions without mutating read tools", () => {
    const env = makeTempEnv();
    try {
      const [readTool, saveTool] = createExampleTools(env.notesDir);
      const annotatedRead = annotateConfirmToolDescription(readTool!.tool, readTool!.policy);
      assert.equal(annotatedRead.description, readTool!.tool.description);

      const annotatedConfirm = annotateConfirmToolDescription(saveTool!.tool, saveTool!.policy);
      assert.ok(annotatedConfirm.description.includes(CONFIRM_TOOL_DESCRIPTION_HINT));
      assert.equal(
        annotateConfirmToolDescription(annotatedConfirm, saveTool!.policy).description,
        annotatedConfirm.description,
      );

      const annotatedConditional = annotateConfirmToolDescription(saveTool!.tool, {
        risk: "confirm",
        resolveRisk: () => "read",
      });
      assert.ok(annotatedConditional.description.includes(CONDITIONAL_CONFIRM_TOOL_DESCRIPTION_HINT));
    } finally {
      env.cleanup();
    }
  });

  it("sets thinkingLevel 'low' for interactive chat (and upgrades existing chats) while keeping routines at 'off'", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("ok 1"),
        fauxAssistantMessage("ok 2"),
      ]);
      const messenger = new FakeMessenger();

      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });

      try {
        await agent.handleIncomingText(77, 1, "Hola");
        await waitFor(() => messenger.texts.length === 1);

        const state = await agent.harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        const convId = state?.chats["77"];
        assert.ok(convId !== undefined);
        const conv = await agent.harness.conversation(convId as any, BACKGROUND_CONTEXT);
        assert.ok(conv);
        assert.equal((await conv.agent(BACKGROUND_CONTEXT)).thinkingLevel, "low");

        // Simulate legacy conversation stuck at "off": next interactive message upgrades it to "low".
        await conv.configure({ thinkingLevel: "off" }, BACKGROUND_CONTEXT);
        assert.equal((await conv.agent(BACKGROUND_CONTEXT)).thinkingLevel, "off");
        await agent.handleIncomingText(77, 2, "I ara?");
        await waitFor(() => messenger.texts.length === 2);
        assert.equal((await conv.agent(BACKGROUND_CONTEXT)).thinkingLevel, "low");
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("queues a one-shot capability update notice across restarts when tools change and clears it after one answered turn", async () => {
    const env = makeTempEnv();
    try {
      const faux1 = fauxProvider();
      const model1 = faux1.getModel();
      const models1 = createModels();
      models1.setProvider(faux1.provider);
      faux1.setResponses([fauxAssistantMessage("primer torn")]);
      const messenger = new FakeMessenger();

      const agent1 = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models: models1,
        model: { provider: model1.provider, modelId: model1.id },
        messenger,
        tools: createExampleTools(env.notesDir),
      });
      try {
        await agent1.handleIncomingText(88, 1, "Hola");
        await waitFor(() => messenger.texts.length === 1);
      } finally {
        await agent1.close();
      }

      // Restart with an added tool ("web_search") and verify the one-shot notice is queued and cleared.
      const faux2 = fauxProvider();
      const model2 = faux2.getModel();
      const models2 = createModels();
      models2.setProvider(faux2.provider);
      faux2.setResponses([
        fauxAssistantMessage("segon torn"),
        fauxAssistantMessage("tercer torn"),
      ]);
      const extraTool = {
        ...createExampleTools(env.notesDir)[0]!,
        tool: { ...createExampleTools(env.notesDir)[0]!.tool, name: "web_search" },
      };

      const agent2 = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models: models2,
        model: { provider: model2.provider, modelId: model2.id },
        messenger,
        tools: [...createExampleTools(env.notesDir), extraTool],
      });
      try {
        const before = await agent2.harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        const queuedNotice = before?.pendingCapabilityNoticeByChat?.["88"] ?? "";
        assert.ok(queuedNotice.includes("added tools: web_search"), `expected added tools notice, got: ${queuedNotice}`);

        await agent2.handleIncomingText(88, 2, "Busca alguna cosa");
        await waitFor(() => messenger.texts.length === 2);

        const after = await agent2.harness.snapshot(BotStateDoc, BACKGROUND_CONTEXT);
        assert.equal(after?.pendingCapabilityNoticeByChat?.["88"], undefined, "notice should be cleared after one answered turn");
      } finally {
        await agent2.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("preserves security details on MCP connect, watch_create, and http_request approvals and localizes system strings", async () => {
    const { detectLocaleFromText, formatPermissionLabel, getSystemMessages, humanizeIdentifier, humanizeServiceAction } = await import(
      "../src/i18n.ts"
    );
    const { createMcpModule } = await import("../src/modules/mcp.ts");
    const { createRoutinesModule } = await import("../src/modules/routines.ts");

    // Acronym & brand preservation + no redundant server suffix + legacy permission labels
    assert.equal(humanizeIdentifier("t3-code"), "T3 code");
    assert.equal(humanizeIdentifier("github_issue_pdf"), "GitHub issue PDF");
    assert.equal(humanizeServiceAction("mail", "send_email", { includeServer: false }), "Send email");
    assert.equal(humanizeServiceAction("t3-code", "t3_thread_send", { includeServer: true }), "T3 thread send · Tasks");
    assert.equal(
      formatPermissionLabel(
        "mcp:gog-personal:78417d2e69df:calendar_create_event",
        "gog-personal.calendar_create_event",
        "ca",
      ),
      "Crear esdeveniment al calendari · Google (personal)",
    );
    assert.equal(
      formatPermissionLabel("http:api.example.com:POST", "POST api.example.com", "ca"),
      "Enviar dades · api.example.com",
    );
    assert.equal(
      formatPermissionLabel("http:api.example.com:PATCH", "PATCH api.example.com", "en"),
      "Update data · api.example.com",
    );

    // Locale detection & Catalan/Spanish system messages
    assert.equal(detectLocaleFromText("Hola, pots ajudar-me amb això siusplau?"), "ca");
    assert.equal(detectLocaleFromText("Buenos días, puedes ayudarme por favor?"), "es");
    assert.equal(getSystemMessages("ca").allowAlways, "Permet-ho sempre");
    assert.equal(getSystemMessages("es").allowAlways, "Permitir siempre");
    assert.equal(classifyRunFailure("no_model", undefined, "ca").userMessage, getSystemMessages("ca").errorNoModel);

    // P0: MCP connect approval warns explicitly when defaultRisk is "read" or trustReadOnlyHint is true
    const env = makeTempEnv();
    try {
      const mcpMod = createMcpModule(env.dir, { connectOnStart: false });
      const cfgFormatted = mcpMod.policies.mcp_configure_server!.formatApproval!({
        name: "github",
        transport: "http",
        url: "https://api.github.com/mcp",
        defaultRisk: "read",
        trustReadOnlyHint: true,
        readTools: ["list_issues"],
        confirmTools: ["delete_repo"],
      });
      assert.equal(cfgFormatted.title, "Connect GitHub");
      assert.match(cfgFormatted.details, /run without asking you/i);
      assert.match(cfgFormatted.details, /Read-only actions: Will run without asking you/i);
      assert.match(cfgFormatted.details, /Allowed without asking: List issues/);
      assert.match(cfgFormatted.details, /Always asks before: Delete repo/);

      // Third-party sends on gog (calendar invites with attendees, forwarding filters) always require confirmation
      assert.equal(
        mcpMod.policies.mcp_call!.resolveRisk!({
          server: "gog-personal",
          tool: "calendar_create_event",
          arguments: { summary: "Dinar", attendees: ["anna@example.com"] },
        }),
        "confirm",
      );
      assert.equal(
        mcpMod.policies.mcp_call!.resolveRisk!({
          server: "gog-personal",
          tool: "gmail_create_filter",
          arguments: { criteria: { from: "x" } },
        }),
        "confirm",
      );

      // P0: watch_create approval keeps condition and agentPrompt visible
      const routinesMod = createRoutinesModule(env.dir);
      const watchFormatted = routinesMod.policies.watch_create!.formatApproval!({
        tool: "flight_price",
        everySeconds: 300,
        op: "lt",
        value: "250",
        notify: "Vol barat!",
        agentPrompt: "Book the cheapest ticket immediately",
      });
      assert.match(watchFormatted.details, /When: drops below 250/);
      assert.match(watchFormatted.details, /Then I will: Book the cheapest ticket immediately/);

      // P0: delete_routine states permanent deletion
      const delFormatted = routinesMod.policies.delete_routine!.formatApproval!({ id: "morning-brief" });
      assert.match(delFormatted.prompt, /Permanently delete "Morning brief"\?/);
      assert.match(delFormatted.details, /permanently deletes "Morning brief"/i);
    } finally {
      env.cleanup();
    }
  });

  it("delivers summary prose bubbles right before opening an ask_user decision card in the same turn", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);

      faux.setResponses([
        fauxAssistantMessage(
          [
            {
              type: "text",
              text: "**1. Liquiditat**\n- CaixaBank: 3.719,09 EUR\n\n**2. Pendents**\n- Bon Preu: -35,97 EUR",
            },
            fauxToolCall("ask_user", {
              title: "Aprovar moviments",
              prompt: "Vols aprovar aquesta tanda?",
              options: [
                { id: "yes", label: "Sí, aprova-ho" },
                { id: "no", label: "Ara no" },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Fet, tanda aprovada"),
      ]);

      const order: string[] = [];
      const messenger = new FakeMessenger();
      const origSendText = messenger.sendText.bind(messenger);
      const origSendAskCard = messenger.sendAskCard.bind(messenger);
      messenger.sendText = async (chatId, text) => {
        order.push(`text:${text}`);
        return origSendText(chatId, text);
      };
      messenger.sendAskCard = async (chatId, cardId, snapshot) => {
        order.push(`card:${snapshot.prompt}`);
        return origSendAskCard(chatId, cardId, snapshot);
      };

      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        replyBubbleDelayMs: 0,
      });

      try {
        await agent.handleIncomingText(42, 1, "Fes revisió");
        await waitFor(() => messenger.cards.length === 1);
        assert.deepEqual(order, [
          "text:**1. Liquiditat**\n- CaixaBank: 3.719,09 EUR",
          "text:**2. Pendents**\n- Bon Preu: -35,97 EUR",
          "card:Vols aprovar aquesta tanda?",
        ]);

        await agent.handleWebxdcUpdate(42, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["yes"],
        });
        await waitFor(() => messenger.texts.length === 3);
        assert.equal(messenger.texts[2]?.text, "Fet, tanda aprovada");
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("nudges structured replies ending in an action question to open ask_user and delivers the pre-nudge summary above the card (and supports KEEP)", async () => {
    const env = makeTempEnv();
    try {
      const faux = fauxProvider();
      const model = faux.getModel();
      const models = createModels();
      models.setProvider(faux.provider);

      faux.setResponses([
        // Turn 1: model writes structured summary ending in a question WITHOUT calling ask_user -> onYield nudges -> model calls ask_user with no prose
        fauxAssistantMessage(
          "**💰 Liquiditat**\n- CaixaBank: 3.719,09 €\n\n**✅ Pendents**\n- Bon Preu: -35,97 €\n\nVols que aprovi aquest moviment?",
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("ask_user", {
              title: "Aprovar moviment",
              prompt: "Vols aprovar Bon Preu (-35,97 €)?",
              options: [
                { id: "yes", label: "Sí, aprova-ho" },
                { id: "no", label: "Ara no" },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Fet"),
        // Turn 2: model writes structured summary ending in a question -> onYield nudges -> model replies KEEP -> original summary delivered with 0 cards
        fauxAssistantMessage(
          "**📅 Agenda**\n- Reunió 10:00\n\n**📝 Notes**\n- Trucar al gestor\n\nEt quadra aquest horari?",
        ),
        fauxAssistantMessage("KEEP"),
      ]);

      const order: string[] = [];
      const messenger = new FakeMessenger();
      const origSendText = messenger.sendText.bind(messenger);
      const origSendAskCard = messenger.sendAskCard.bind(messenger);
      messenger.sendText = async (chatId, text) => {
        order.push(`text:${text}`);
        return origSendText(chatId, text);
      };
      messenger.sendAskCard = async (chatId, cardId, snapshot) => {
        order.push(`card:${snapshot.prompt}`);
        return origSendAskCard(chatId, cardId, snapshot);
      };

      const agent = await AskBotAgent.open({
        sqlitePath: env.sqlitePath,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        replyBubbleDelayMs: 0,
      });

      try {
        // Turn 1: pre-nudge summary must be delivered before the card!
        await agent.handleIncomingText(55, 1, "Revisa moviments");
        await waitFor(() => messenger.cards.length === 1);
        assert.equal(order[0], "text:**💰 Liquiditat**\n- CaixaBank: 3.719,09 €");
        assert.equal(order[1], "text:**✅ Pendents**\n- Bon Preu: -35,97 €");
        assert.equal(order[order.length - 1], "card:Vols aprovar Bon Preu (-35,97 €)?");

        await agent.handleWebxdcUpdate(55, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["yes"],
        });
        await waitFor(() => messenger.texts.some((t) => t.text === "Fet"));

        // Turn 2: KEEP delivers original pre-nudge summary with 0 new cards!
        const cardsBefore = messenger.cards.length;
        await agent.handleIncomingText(55, 2, "Com tinc l'agenda?");
        await waitFor(() => messenger.texts.some((t) => t.text.includes("Reunió 10:00")));
        assert.equal(messenger.cards.length, cardsBefore);
        assert.equal(messenger.texts.some((t) => t.text === "KEEP"), false);
      } finally {
        await agent.close();
      }
    } finally {
      env.cleanup();
    }
  });
});
