import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import type { AskSnapshot } from "../src/ask.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { createRoutinesModule } from "../src/modules/routines.ts";
import {
  createTopicsModule,
  loadTopics,
  parseTopicMarkdown,
  serializeTopicMarkdown,
  slugifyTopicName,
} from "../src/modules/topics.ts";

class FakeTopicMessenger implements BotMessenger {
  readonly accountId = 1;
  #nextMsgId = 100;
  #nextChatId = 200;
  readonly texts: Array<{ chatId: number; text: string; msgId: number }> = [];
  readonly askCards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly createdTopics: Array<{ chatId: number; name: string; ownerAddr: string; imagePath?: string }> = [];
  readonly renamedChats: Array<{ chatId: number; name: string }> = [];
  readonly archivedChats: Array<{ chatId: number; archived: boolean }> = [];
  readonly approvedGuests: Array<{ chatId: number; guestAddr: string; scope: "chat" | "global" }> = [];
  readonly ignoredGuests: Array<{ chatId: number; guestAddr: string }> = [];

  async sendText(chatId: number, text: string): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.texts.push({ chatId, text, msgId });
    return msgId;
  }

  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.askCards.push({ chatId, cardId, msgId, snapshot: openSnapshot });
    return msgId;
  }

  async sendAskUpdate(): Promise<void> {}

  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }

  async createTopicChat(name: string, ownerAddr: string, imagePath?: string): Promise<number> {
    const chatId = this.#nextChatId++;
    this.createdTopics.push({ chatId, name, ownerAddr, imagePath });
    return chatId;
  }

  async renameChat(chatId: number, name: string): Promise<void> {
    this.renamedChats.push({ chatId, name });
  }

  async archiveChat(chatId: number, archived: boolean): Promise<void> {
    this.archivedChats.push({ chatId, archived });
  }

  async getChatOwnerAddr(): Promise<string | null> {
    return "marc@example.org";
  }

  async approveGroupGuest(chatId: number, guestAddr: string, scope: "chat" | "global"): Promise<void> {
    this.approvedGuests.push({ chatId, guestAddr, scope });
  }

  async ignoreGroupGuest(chatId: number, guestAddr: string): Promise<void> {
    this.ignoredGuests.push({ chatId, guestAddr });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("topic markdown and slug helpers", () => {
  it("normalizes accents, punctuation, and slug collisions", () => {
    assert.equal(slugifyTopicName("Comptabilitat"), "comptabilitat");
    assert.equal(slugifyTopicName("Casa i jardí!"), "casa-i-jardi");
    const existing = new Set(["feina", "feina-2"]);
    assert.equal(slugifyTopicName("Feina", existing), "feina-3");
  });

  it("round-trips TOPIC.md frontmatter and body", () => {
    const serialized = serializeTopicMarkdown({
      chatId: 205,
      name: "Comptabilitat",
      createdAt: "2027-01-01T10:00:00.000Z",
      model: "fast",
      archived: false,
      brief: "Factures trimestrals i despeses.",
    });
    const parsed = parseTopicMarkdown(serialized, "comptabilitat", "/tmp/topics/comptabilitat");
    assert.ok(parsed);
    assert.equal(parsed.chatId, 205);
    assert.equal(parsed.name, "Comptabilitat");
    assert.equal(parsed.model, "fast");
    assert.equal(parsed.archived, undefined);
    assert.equal(parsed.brief, "Factures trimestrals i despeses.");
  });
});

describe("topic channels integration", () => {
  it("creates, updates, reads, and archives a topic channel with zero approval cards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-topics-"));
    const workspaceDir = join(dir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const rulesPath = join(dir, "rules.md");
    writeFileSync(rulesPath, "Be concise.\n", "utf8");

    const messenger = new FakeTopicMessenger();
    const faux = fauxProvider({
      models: [{ id: "main-model" }, { id: "fast-model" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("topic_create", {
            name: "Comptabilitat",
            brief: "Factures i impostos.",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Fet, ja tens el canal de Comptabilitat obert."),
      fauxAssistantMessage(
        [
          fauxToolCall("topic_update", {
            topic: "comptabilitat",
            name: "Comptabilitat 2027",
            memoryAppend: "El gestor és en Joan.",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Actualitzat."),
      fauxAssistantMessage([fauxToolCall("topic_read", { topic: "comptabilitat" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Ho tinc present."),
      fauxAssistantMessage(
        [fauxToolCall("topic_archive", { topic: "comptabilitat", archived: true })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Arxivat."),
    ]);

    const agent = await AskBotAgent.open({
      sqlitePath: join(dir, "bot.sqlite"),
      models,
      model: { provider: faux.provider.id, modelId: "main-model" },
      modelPresets: [
        { alias: "main", provider: faux.provider.id, modelId: "main-model" },
        { alias: "fast", provider: faux.provider.id, modelId: "fast-model" },
      ],
      messenger,
      tools: [],
      modules: [
        createTopicsModule(workspaceDir, messenger, { defaultOwnerAddr: "marc@example.org" }),
        createRoutinesModule(workspaceDir),
      ],
      workspaceDir,
      rulesPath,
      askTimeoutMs: 5000,
    });
    await agent.startModules();

    try {
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 1,
        senderAddr: "marc@example.org",
        text: "crea un canal de Comptabilitat",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() =>
        messenger.texts.some((m) => m.chatId === 10 && m.text.includes("Comptabilitat obert")),
      );

      assert.equal(messenger.askCards.length, 0, "topic_create must not open an approval card");
      assert.equal(messenger.createdTopics.length, 1);
      const createdChatId = messenger.createdTopics[0]!.chatId;
      assert.ok(
        messenger.texts.some((m) => m.chatId === createdChatId && m.text.includes("Comptabilitat")),
        "welcome message should promote the new topic chat",
      );

      // Update name + append topic memory
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 2,
        senderAddr: "marc@example.org",
        text: "canvia el nom i anota el gestor",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 10 && m.text.includes("Actualitzat")));
      assert.deepEqual(messenger.renamedChats, [{ chatId: createdChatId, name: "Comptabilitat 2027" }]);
      const memText = readFileSync(join(workspaceDir, "topics", "comptabilitat", "MEMORY.md"), "utf8");
      assert.match(memText, /El gestor és en Joan\./);

      // Cross-topic read
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 3,
        senderAddr: "marc@example.org",
        text: "llegeix comptabilitat",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 10 && m.text.includes("Ho tinc present")));

      // Archive topic
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 4,
        senderAddr: "marc@example.org",
        text: "arxiva comptabilitat",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 10 && m.text.includes("Arxivat")));
      assert.deepEqual(messenger.archivedChats, [{ chatId: createdChatId, archived: true }]);
      assert.equal(messenger.askCards.length, 0, "none of the topic ops should open approval cards");
    } finally {
      await agent.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-adopts manual 2-member groups, isolates per-topic /model, and reports revocation to primary DM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-topics-adopt-"));
    const workspaceDir = join(dir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const rulesPath = join(dir, "rules.md");
    writeFileSync(rulesPath, "Be concise.\n", "utf8");

    const messenger = new FakeTopicMessenger();
    const faux = fauxProvider({
      models: [{ id: "main-model" }, { id: "fast-model" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const seenSystemPrompts: string[] = [];
    faux.setResponses([
      (ctx) => {
        seenSystemPrompts.push(JSON.stringify(ctx));
        return fauxAssistantMessage("Hola des del DM principal.");
      },
      (ctx) => {
        seenSystemPrompts.push(JSON.stringify(ctx));
        return fauxAssistantMessage("Hola des de Casa.");
      },
      (ctx) => {
        seenSystemPrompts.push(JSON.stringify(ctx));
        return fauxAssistantMessage("Ara vaig amb el model ràpid a Casa.");
      },
      (ctx) => {
        seenSystemPrompts.push(JSON.stringify(ctx));
        return fauxAssistantMessage("El DM segueix amb el model principal.");
      },
    ]);

    const agent = await AskBotAgent.open({
      sqlitePath: join(dir, "bot.sqlite"),
      models,
      model: { provider: faux.provider.id, modelId: "main-model" },
      modelPresets: [
        { alias: "main", provider: faux.provider.id, modelId: "main-model" },
        { alias: "fast", provider: faux.provider.id, modelId: "fast-model" },
      ],
      messenger,
      tools: [],
      modules: [createTopicsModule(workspaceDir, messenger, { defaultOwnerAddr: "marc@example.org" })],
      workspaceDir,
      rulesPath,
      askTimeoutMs: 5000,
    });
    await agent.startModules();

    try {
      // 1. Primary 1:1 DM message
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 1,
        senderAddr: "marc@example.org",
        text: "hola principal",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 10 && m.text.includes("DM principal")));
      assert.ok(!seenSystemPrompts[0]!.includes("private topic channel"));

      // 2. Manual 2-member group created by Marc in Digues -> auto-adopted as topic
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 55,
        msgId: 2,
        senderAddr: "marc@example.org",
        text: "hola casa",
        viewType: "Text",
        chatKind: "topic",
        chatName: "Casa",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 55 && m.text.includes("Hola des de Casa")));
      assert.ok(existsSync(join(workspaceDir, "topics", "casa", "TOPIC.md")));
      assert.equal(loadTopics(join(workspaceDir, "topics")).length, 1);
      assert.ok(seenSystemPrompts[1]!.includes('private topic channel \\"Casa\\"'));

      // 3. /model fast inside Casa overrides ONLY Casa
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 55,
        msgId: 3,
        senderAddr: "marc@example.org",
        text: "/model fast",
        viewType: "Text",
        chatKind: "topic",
        chatName: "Casa",
      });
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 55,
        msgId: 4,
        senderAddr: "marc@example.org",
        text: "prova model casa",
        viewType: "Text",
        chatKind: "topic",
        chatName: "Casa",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 55 && m.text.includes("model ràpid")));
      assert.equal(loadTopics(join(workspaceDir, "topics"))[0]!.model, `${faux.provider.id}/fast-model`);

      // 4. Primary DM still uses main-model
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 5,
        senderAddr: "marc@example.org",
        text: "prova model dm",
        viewType: "Text",
        chatKind: "single",
      });
      await waitFor(() => messenger.texts.some((m) => m.chatId === 10 && m.text.includes("model principal")));
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 10,
        msgId: 6,
        senderAddr: "marc@example.org",
        text: "/status",
        viewType: "Text",
        chatKind: "single",
      });
      assert.ok(
        messenger.texts.some((m) => m.chatId === 10 && m.text.includes("main-model")),
      );

      // 5. /status inside Casa includes topic info and fast-model
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 55,
        msgId: 7,
        senderAddr: "marc@example.org",
        text: "/status",
        viewType: "Text",
        chatKind: "topic",
        chatName: "Casa",
      });
      assert.ok(
        messenger.texts.some(
          (m) => m.chatId === 55 && m.text.includes("topic: Casa (casa)") && m.text.includes("fast-model"),
        ),
      );

      // 6. Chat revocation notifies primary DM (chat 10), never the revoked group (chat 55)
      const countBefore = messenger.texts.filter((m) => m.chatId === 55).length;
      await agent.handleChatRevoked(55, "Casa");
      assert.equal(messenger.texts.filter((m) => m.chatId === 55).length, countBefore);
      assert.ok(
        messenger.texts.some((m) => m.chatId === 10 && m.text.includes('Algú extern ha entrat a "Casa"')),
      );

      // 7. Pending group guest sends 1 deduplicated approval card to primary DM and approves Marta
      const sent1 = await agent.handlePendingGroupGuest({
        chatId: 55,
        chatName: "Casa",
        guestContactId: 12,
        guestAddr: "marta@example.org",
        guestName: "Marta",
      });
      const sent2 = await agent.handlePendingGroupGuest({
        chatId: 55,
        chatName: "Casa",
        guestContactId: 12,
        guestAddr: "marta@example.org",
        guestName: "Marta",
      });
      assert.equal(sent1, true);
      assert.equal(sent2, true);
      assert.equal(messenger.askCards.length, 1);
      assert.equal(messenger.askCards[0]!.chatId, 10);

      const res = await agent.handleWebxdcUpdate(10, messenger.askCards[0]!.msgId, 1, {
        v: 1,
        action: "answer",
        options: ["allow_chat"],
      });
      assert.equal(res, "delivered");
      assert.deepEqual(messenger.approvedGuests, [
        { chatId: 55, guestAddr: "marta@example.org", scope: "chat" },
      ]);

      // 8. Approved guest cannot run owner-only slash commands like /model
      await agent.handleIncomingMessage({
        accountId: 1,
        chatId: 55,
        msgId: 8,
        senderAddr: "marta@example.org",
        senderRole: "guest",
        text: "/model main",
        viewType: "Text",
        chatKind: "topic",
        chatName: "Casa",
      });
      assert.ok(
        messenger.texts.some((m) => m.chatId === 55 && m.text.includes("només la pot executar el propietari")),
      );
      assert.equal(loadTopics(join(workspaceDir, "topics"))[0]!.model, `${faux.provider.id}/fast-model`);
    } finally {
      await agent.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
