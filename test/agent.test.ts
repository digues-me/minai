import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AskBotAgent } from "../src/agent.ts";
import { snapshotToWirePayload, validateSnapshot, type AskSnapshot } from "../src/ask.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { createExampleTools } from "../src/tools.ts";

class FakeMessenger implements BotMessenger {
  readonly accountId = 1;
  #nextMsgId = 100;
  readonly texts: Array<{ chatId: number; text: string; msgId: number }> = [];
  readonly cards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly updates: Array<{ chatId: number; msgId: number; snapshot: AskSnapshot; isOpening: boolean }> = [];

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
});
