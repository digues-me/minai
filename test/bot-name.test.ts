import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import type { BotConfigSnapshot } from "../src/bot-config.ts";
import {
  ensureDeltaChatAccount,
  type BotMessenger,
  type EnsureAccountRpc,
} from "../src/deltachat.ts";

function makeFakeRpc(opts: {
  accounts?: Array<{ id: number }>;
  kind?: "Configured" | "Unconfigured";
  initialConfig?: Record<string, string | null>;
}) {
  const accounts = [...(opts.accounts ?? [{ id: 1 }])];
  const config = new Map<string, string | null>(Object.entries(opts.initialConfig ?? {}));
  const batchCalls: Array<{ accountId: number; config: Record<string, string | null> }> = [];
  const setCalls: Array<{ accountId: number; key: string; value: string | null }> = [];
  const qrCalls: Array<{ accountId: number; qr: string }> = [];

  const rpc: EnsureAccountRpc = {
    async getAllAccounts() {
      return accounts;
    },
    async addAccount() {
      const id = accounts.length + 1;
      accounts.push({ id });
      return id;
    },
    async getAccountInfo() {
      return { kind: opts.kind ?? "Configured" };
    },
    async getConfig(_accountId, key) {
      return config.get(key) ?? null;
    },
    async batchSetConfig(accountId, patch) {
      batchCalls.push({ accountId, config: { ...patch } });
      for (const [k, v] of Object.entries(patch)) {
        config.set(k, v);
      }
    },
    async setConfig(accountId, key, value) {
      setCalls.push({ accountId, key, value });
      config.set(key, value);
    },
    async addTransportFromQr(accountId, qr) {
      qrCalls.push({ accountId, qr });
    },
  };

  return { rpc, config, batchCalls, setCalls, qrCalls };
}

class FakeRenameMessenger implements BotMessenger {
  readonly accountId = 1;
  #nextMsgId = 100;
  displayName: string;
  readonly texts: Array<{ chatId: number; text: string; msgId: number }> = [];
  readonly askCards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly configCards: Array<{ chatId: number; msgId: number; snapshot: BotConfigSnapshot }> = [];
  readonly configUpdates: Array<{ chatId: number; msgId: number; snapshot: BotConfigSnapshot }> = [];
  readonly setNameCalls: string[] = [];

  constructor(initialName = "Minai") {
    this.displayName = initialName;
  }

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

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.configCards.push({ chatId, msgId, snapshot });
    return msgId;
  }

  async sendBotConfigUpdate(chatId: number, msgId: number, snapshot: BotConfigSnapshot): Promise<void> {
    this.configUpdates.push({ chatId, msgId, snapshot });
  }

  async getDisplayName(): Promise<string | null> {
    return this.displayName;
  }

  async setDisplayName(name: string): Promise<void> {
    this.setNameCalls.push(name);
    this.displayName = name;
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

describe("Delta Chat displayname persistence and set_bot_name", () => {
  it("preserves an existing displayname on configured accounts even when DC_BOT_NAME differs", async () => {
    const fake = makeFakeRpc({
      kind: "Configured",
      initialConfig: { displayname: "El Llop™" },
    });

    await ensureDeltaChatAccount(fake.rpc, { botName: "Minai" });

    assert.equal(fake.batchCalls.length, 1);
    assert.deepEqual(fake.batchCalls[0]!.config, { bot: "1" });
    assert.equal(fake.config.get("displayname"), "El Llop™");
  });

  it("seeds displayname when configured account has an empty or whitespace displayname", async () => {
    const fake = makeFakeRpc({
      kind: "Configured",
      initialConfig: { displayname: "   " },
    });

    await ensureDeltaChatAccount(fake.rpc, { botName: "Minai" });

    assert.equal(fake.batchCalls.length, 1);
    assert.deepEqual(fake.batchCalls[0]!.config, { bot: "1", displayname: "Minai" });
    assert.equal(fake.config.get("displayname"), "Minai");
  });

  it("seeds displayname on fresh unconfigured accounts and preserves existing name if unconfigured already has one", async () => {
    const fresh = makeFakeRpc({
      accounts: [],
      kind: "Unconfigured",
      initialConfig: {},
    });
    await ensureDeltaChatAccount(fresh.rpc, {
      accountUri: "dcaccount:https://nine.testrun.org/new",
      botName: "Minai",
    });
    assert.deepEqual(fresh.batchCalls[0]!.config, { bot: "1", displayname: "Minai" });
    assert.equal(fresh.qrCalls.length, 1);

    const reconfigured = makeFakeRpc({
      kind: "Unconfigured",
      initialConfig: { displayname: "El Llop™" },
    });
    await ensureDeltaChatAccount(reconfigured.rpc, {
      accountUri: "dcaccount:https://nine.testrun.org/new",
      botName: "Minai",
    });
    assert.deepEqual(reconfigured.batchCalls[0]!.config, { bot: "1" });
    assert.equal(reconfigured.config.get("displayname"), "El Llop™");
  });

  it("renames the bot via set_bot_name without approval, refreshes open config cards, and survives restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-rename-test-"));
    const sqlitePath = join(dir, "bot.sqlite");
    const workspaceDir = join(dir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, "SOUL.md"), "# Soul\n");

    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("set_bot_name", { name: "  El Llop™  " })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Fet, ara em dic El Llop™."),
      ]);

      const messenger = new FakeRenameMessenger("Minai");
      const agent = await AskBotAgent.open({
        sqlitePath,
        workspaceDir,
        botName: "Minai",
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
      });

      try {
        await agent.handleIncomingText(10, 1, "Canvia't el nom a El Llop™");
        await waitFor(() => messenger.texts.some((t) => t.text.includes("El Llop™")));

        // No approval card should have been sent for set_bot_name
        assert.equal(messenger.askCards.length, 0);
        assert.deepEqual(messenger.setNameCalls, ["El Llop™"]);
        assert.equal(messenger.displayName, "El Llop™");

        // Auto-published open bot-config card should have been updated to the new title
        assert.equal(messenger.configCards.length, 1);
        assert.equal(messenger.configCards[0]!.snapshot.title, "Minai settings");
        assert.ok(
          messenger.configUpdates.some((u) => u.snapshot.title === "El Llop™ settings"),
          "expected open config card title to be refreshed after rename",
        );

        // New /config card opened after rename uses the live name
        await agent.handleIncomingText(10, 2, "/config");
        assert.equal(messenger.configCards.at(-1)!.snapshot.title, "El Llop™ settings");
      } finally {
        await agent.close();
      }

      // Simulate restart where .env still has DC_BOT_NAME=Minai, while Delta Chat persisted "El Llop™"
      const fakeRpc = makeFakeRpc({
        kind: "Configured",
        initialConfig: { displayname: messenger.displayName },
      });
      await ensureDeltaChatAccount(fakeRpc.rpc, { botName: "Minai" });
      assert.equal(fakeRpc.config.get("displayname"), "El Llop™");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects empty, control-character, and overly long names in set_bot_name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-rename-invalid-"));
    const sqlitePath = join(dir, "bot.sqlite");

    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("set_bot_name", { name: "   " }),
            fauxToolCall("set_bot_name", { name: "Bad\nName" }),
            fauxToolCall("set_bot_name", { name: "a".repeat(65) }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("No he pogut canviar el nom."),
      ]);

      const messenger = new FakeRenameMessenger("El Llop™");
      const agent = await AskBotAgent.open({
        sqlitePath,
        botName: "El Llop™",
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
      });

      try {
        await agent.handleIncomingText(10, 1, "Try bad names");
        await waitFor(() => messenger.texts.some((t) => t.text.includes("No he pogut")));

        assert.equal(messenger.setNameCalls.length, 0);
        assert.equal(messenger.displayName, "El Llop™");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
