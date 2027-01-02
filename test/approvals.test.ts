import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  LATEST_PROTOCOL_VERSION,
  type JsonRpcMessage,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { AskBotAgent } from "../src/agent.ts";
import { AlwaysAllowStore, alwaysAllowSettingId } from "../src/approvals.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { BotConfigSnapshot } from "../src/bot-config.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { createMcpModule } from "../src/modules/mcp.ts";
import { createMemoryModule } from "../src/modules/memory.ts";
import { createRoutinesModule } from "../src/modules/routines.ts";
import { createExampleTools } from "../src/tools.ts";

class FakeMessenger implements BotMessenger {
  readonly accountId = 1;
  nextMsgId = 100;
  readonly texts: Array<{ chatId: number; text: string }> = [];
  readonly cards: Array<{ msgId: number; chatId: number; cardId: string; snapshot: AskSnapshot }> = [];
  readonly updates: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot; silent: boolean }> = [];
  readonly configCards: Array<{ msgId: number; chatId: number; snapshot: BotConfigSnapshot }> = [];
  readonly configUpdates: Array<{ msgId: number; chatId: number; snapshot: BotConfigSnapshot }> = [];

  async sendText(chatId: number, text: string): Promise<number> {
    this.texts.push({ chatId, text });
    return this.nextMsgId++;
  }

  async sendAskCard(chatId: number, cardId: string, snapshot: AskSnapshot): Promise<number> {
    const msgId = this.nextMsgId++;
    this.cards.push({ msgId, chatId, cardId, snapshot });
    return msgId;
  }

  async sendAskUpdate(
    chatId: number,
    msgId: number,
    snapshot: AskSnapshot,
    silent = false,
  ): Promise<void> {
    this.updates.push({ msgId, chatId, snapshot, silent });
  }

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const msgId = this.nextMsgId++;
    this.configCards.push({ msgId, chatId, snapshot });
    return msgId;
  }

  async sendBotConfigUpdate(
    chatId: number,
    msgId: number,
    snapshot: BotConfigSnapshot,
  ): Promise<void> {
    this.configUpdates.push({ msgId, chatId, snapshot });
  }

  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }
}

function createMockMcpTransport(
  tools: McpTool[],
  calls: Array<{ name: string; args: Record<string, unknown> }>,
) {
  const { client, server } = createInMemoryTransportPair();
  server.onMessage((msg: JsonRpcMessage) => {
    if (!("id" in msg) || !("method" in msg)) return;
    if (msg.method === "initialize") {
      void server.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "mock-t3", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void server.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools },
      });
      return;
    }
    if (msg.method === "tools/call") {
      const params = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      const name = String(params.name ?? "");
      const args = params.arguments ?? {};
      calls.push({ name, args });
      void server.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: `ok:${name}` }] },
      });
    }
  });
  void server.start();
  return client;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("AlwaysAllowStore and permanent approval flows", () => {
  it("persists grants with 0600 permissions and revokes by key, label, or setting id", () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-unit-"));
    try {
      const filePath = join(dir, "approvals.json");
      const store = new AlwaysAllowStore(filePath, { now: () => 1_700_000_000_000 });
      store.grant("mcp:t3-code:t3_thread_send", "t3-code.t3_thread_send");
      store.grant("tool:save_note", "save_note");

      assert.equal(store.has("mcp:t3-code:t3_thread_send"), true);
      assert.equal(existsSync(filePath), true);
      assert.equal(statSync(filePath).mode & 0o777, 0o600);

      // Reload from disk
      const reloaded = new AlwaysAllowStore(filePath);
      assert.equal(reloaded.list().length, 2);
      const settings = reloaded.toBotConfigSettings(8);
      assert.equal(settings.length, 2);
      assert.equal(settings[0]!.kind, "toggle");
      assert.equal(settings[0]!.value, true);

      // Revoke via bot-config setting id
      const settingId = alwaysAllowSettingId("mcp:t3-code:t3_thread_send");
      const revoked = reloaded.revokeBySettingId(settingId);
      assert.equal(revoked?.label, "t3-code.t3_thread_send");
      assert.equal(reloaded.has("mcp:t3-code:t3_thread_send"), false);

      // Revoke remaining via label
      const revRes = reloaded.revoke("save_note");
      assert.equal(revRes.ok, true);
      if (revRes.ok) assert.equal(revRes.entry.key, "tool:save_note");
      assert.equal(reloaded.list().length, 0);

      // Rejects oversized keys without silent truncation
      assert.throws(() => reloaded.grant("x".repeat(201), "too-long"));

      // Rejects ambiguous case-insensitive revocation
      reloaded.grant("mcp:s:fp1:Send", "s.Send");
      reloaded.grant("mcp:s:fp1:send", "s.send");
      const ambig = reloaded.revoke("S.SEND");
      assert.deepEqual(ambig, { ok: false, reason: "ambiguous" });
      const exact = reloaded.revoke("s.Send");
      assert.equal(exact.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports Always allow on approval cards, skips future cards, and revokes via bot-config and /approvals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-e2e-"));
    const workspaceDir = join(dir, "workspace");
    const notesDir = join(dir, "notes");
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        // Turn 1: save_note -> triggers approval card with Always allow
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "first", content: "One" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Saved first."),
        // Turn 2: save_note -> should run immediately without approval card
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "second", content: "Two" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Saved second."),
        // Turn 3: after revoking in bot-config, save_note -> requires approval card again
        fauxAssistantMessage(
          [fauxToolCall("save_note", { name: "third", content: "Three" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Saved third."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(notesDir),
      });

      try {
        // Turn 1: approval card offers Approve, Always allow, Deny
        await agent.handleIncomingText(10, 1, "Save first");
        await waitFor(() => messenger.cards.length === 1);
        const card1 = messenger.cards[0]!;
        assert.deepEqual(
          card1.snapshot.options?.map((o) => o.id),
          ["approve", "approve_always", "deny"],
        );

        // User clicks Always allow
        const res = await agent.handleWebxdcUpdate(10, card1.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve_always"],
        });
        assert.equal(res, "delivered");
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(readFileSync(join(notesDir, "first.txt"), "utf8"), "One");

        // Approval persisted on disk
        assert.equal(existsSync(join(workspaceDir, "approvals.json")), true);

        // Turn 2: runs directly without sending a second approval card
        await agent.handleIncomingText(10, 2, "Save second");
        await waitFor(() => messenger.texts.length === 2);
        assert.equal(messenger.cards.length, 1);
        assert.equal(readFileSync(join(notesDir, "second.txt"), "utf8"), "Two");

        // /approvals lists save_note
        await agent.handleIncomingText(10, 3, "/approvals");
        await waitFor(() => messenger.texts.length === 3);
        assert.match(messenger.texts[2]!.text, /save_note/);

        // /config shows toggle for Allow: Save note
        await agent.handleIncomingText(10, 4, "/config");
        const latestConfig = messenger.configCards.at(-1)!;
        const allowSetting = latestConfig.snapshot.settings.find((s) => s.label === "Allow: Save note");
        assert.ok(allowSetting, "Expected Allow: Save note toggle in bot-config");
        assert.equal(allowSetting.value, true);

        // Toggling it off revokes always-allow
        const revokeRes = await agent.handleWebxdcUpdate(10, latestConfig.msgId, 1, {
          v: 1,
          seq: latestConfig.snapshot.seq,
          action: "set_setting",
          id: allowSetting.id,
          value: false,
        });
        assert.equal(revokeRes, "delivered");
        const updatedConfig = messenger.configUpdates.at(-1)!;
        assert.equal(
          updatedConfig.snapshot.settings.some((s) => s.id === allowSetting.id),
          false,
        );

        // Turn 3: save_note requires an approval card again
        await agent.handleIncomingText(10, 5, "Save third");
        await waitFor(() => messenger.cards.length === 2);
        assert.equal(existsSync(join(notesDir, "third.txt")), false);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes MCP Always allow per server.tool and disables Always allow on security-critical tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-mcp-"));
    const workspaceDir = join(dir, "workspace");
    try {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const mcpMod = createMcpModule(workspaceDir, {
        createTransport: () =>
          createMockMcpTransport(
            [
              { name: "t3_thread_send", inputSchema: { type: "object" } },
              { name: "t3_thread_delete", inputSchema: { type: "object" } },
            ],
            calls,
          ),
        connectOnStart: false,
      });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        // 1) Configure t3-code -> must NOT have Always allow button
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_configure_server", {
              name: "t3-code",
              transport: "http",
              url: "https://example.invalid/mcp",
              defaultRisk: "confirm",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // 2) Call t3_thread_send -> offers Always allow
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_call", {
              server: "t3-code",
              tool: "t3_thread_send",
              arguments: { message: "hi" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // 3) Call t3_thread_send again -> skips approval
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_call", {
              server: "t3-code",
              tool: "t3_thread_send",
              arguments: { message: "hi again" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // 4) Call different tool t3_thread_delete -> STILL requires approval
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_call", {
              server: "t3-code",
              tool: "t3_thread_delete",
              arguments: { threadId: "1" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("All done."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [mcpMod],
      });

      try {
        await agent.handleIncomingText(10, 1, "Configure and test t3-code");

        // Card 1: mcp_configure_server must NOT offer approve_always
        await waitFor(() => messenger.cards.length === 1);
        assert.deepEqual(
          messenger.cards[0]!.snapshot.options?.map((o) => o.id),
          ["approve", "deny"],
        );
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        // Card 2: mcp_call t3-code.t3_thread_send offers approve_always
        await waitFor(() => messenger.cards.length === 2);
        assert.deepEqual(
          messenger.cards[1]!.snapshot.options?.map((o) => o.id),
          ["approve", "approve_always", "deny"],
        );
        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve_always"],
        });

        // Card 3: second t3_thread_send skipped approval, t3_thread_delete still asks!
        await waitFor(() => messenger.cards.length === 3);
        assert.equal(messenger.cards[2]!.snapshot.prompt, 'Allow "T3 thread delete"?');
        assert.equal(
          calls.filter((c) => c.name === "t3_thread_send").length,
          2,
        );
        assert.equal(
          calls.filter((c) => c.name === "t3_thread_delete").length,
          0,
        );

        await agent.handleWebxdcUpdate(10, messenger.cards[2]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.text, "All done.");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs owner memory_propose_update directly, blocks Always allow on upsert_routine, ignores forged approve_always, and invalidates MCP grants on server replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-sec-"));
    const workspaceDir = join(dir, "workspace");
    try {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const mcpMod = createMcpModule(workspaceDir, {
        createTransport: () =>
          createMockMcpTransport(
            [{ name: "send_msg", inputSchema: { type: "object" } }],
            calls,
          ),
        connectOnStart: false,
      });
      const memMod = createMemoryModule(workspaceDir);
      const routinesMod = createRoutinesModule(workspaceDir);

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        // 1) memory_propose_update and upsert_routine run directly in interactive owner chat
        fauxAssistantMessage(
          [fauxToolCall("memory_propose_update", { bullet: "Fact", reason: "test" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("upsert_routine", {
              id: "daily-check",
              intervalMinutes: 60,
              prompt: "Check inbox",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        // 2) delete_routine must not offer approve_always
        fauxAssistantMessage(
          [fauxToolCall("delete_routine", { id: "daily-check" })],
          { stopReason: "toolUse" },
        ),
        // 3) configure server v1, always-allow send_msg, then replace server URL -> must ask again
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_configure_server", {
              name: "srv",
              transport: "http",
              url: "https://v1.example.invalid/mcp",
              defaultRisk: "confirm",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("mcp_call", { server: "srv", tool: "send_msg", arguments: {} })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_configure_server", {
              name: "srv",
              transport: "http",
              url: "https://v2.example.invalid/mcp",
              defaultRisk: "confirm",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("mcp_call", { server: "srv", tool: "send_msg", arguments: {} })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Done."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [mcpMod, memMod, routinesMod],
      });

      try {
        await agent.handleIncomingText(10, 1, "Run security checks");

        // memory_propose_update, upsert_routine, and delete_routine (git-committed) run directly in owner chat;
        // Card 1 is mcp_configure_server v1 (no approve_always).
        await waitFor(() => messenger.cards.length === 1);
        assert.equal(readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").includes("Fact"), true);
        assert.deepEqual(
          messenger.cards[0]!.snapshot.options?.map((o) => o.id),
          ["approve", "deny"],
        );
        const forged = await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve_always"],
        });
        assert.equal(forged, "ignored");
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 2, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        // Card 2: always-allow srv.send_msg on v1
        await waitFor(() => messenger.cards.length === 2);
        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve_always"],
        });

        // Card 3: replace srv with v2 URL
        await waitFor(() => messenger.cards.length === 3);
        await agent.handleWebxdcUpdate(10, messenger.cards[2]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        // Card 4: srv.send_msg on v2 MUST require approval again (fingerprint changed)
        await waitFor(() => messenger.cards.length === 4);
        assert.equal(messenger.cards[3]!.snapshot.prompt, 'Allow "Send msg"?');
        await agent.handleWebxdcUpdate(10, messenger.cards[3]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(calls.length, 1);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats long approval details cleanly without raw JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-format-"));
    const workspaceDir = join(dir, "workspace");
    try {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const mcpMod = createMcpModule(workspaceDir, {
        createTransport: () =>
          createMockMcpTransport(
            [{ name: "send_email", inputSchema: { type: "object" } }],
            calls,
          ),
        connectOnStart: false,
      });

      const longBody = "A".repeat(4100);
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_configure_server", {
              name: "mail",
              transport: "http",
              url: "https://mail.example.invalid/mcp",
              defaultRisk: "confirm",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("mcp_call", {
              server: "mail",
              tool: "send_email",
              arguments: {
                to: "marc@ondori.dev",
                subject: "Factura",
                body: longBody,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Cancelled."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [mcpMod],
      });

      try {
        await agent.handleIncomingText(10, 1, "Send the email");
        // Card 1: configure server
        await waitFor(() => messenger.cards.length === 1);
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        // Card 2: mcp_call with >4000 chars falls back to overflow message formatted cleanly
        await waitFor(() => messenger.cards.length === 2);

        assert.equal(messenger.texts.length, 1);
        const detailMsg = messenger.texts[0]!.text;
        assert.match(detailMsg, /^Mail — Allow "Send email"\?\n\n/);
        assert.ok(detailMsg.includes("To: marc@ondori.dev"));
        assert.ok(detailMsg.includes("Subject: Factura"));
        assert.ok(detailMsg.includes(`Body:\n  | ${longBody}`));
        assert.ok(!detailMsg.includes('{"'));
        assert.ok(!detailMsg.includes("Full details for"));
        assert.equal(messenger.cards[1]!.snapshot.details, "Full details in the message above.");

        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });
        await waitFor(() => messenger.texts.length === 2);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates approval signalKey by tool name when two tools share identical arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-sigkey-"));
    try {
      const { defineTool } = await import("@earendil-works/pi-durable");
      const { obj, str } = await import("@earendil-works/pi-schema");
      const executed: string[] = [];
      const SharedParams = obj({ id: str() });
      const toolA = defineTool({
        name: "archive_item",
        description: "Archive an item",
        parameters: SharedParams,
        execute: async () => {
          executed.push("archive_item");
          return { output: [{ type: "text", text: "archived" }] };
        },
      });
      const toolB = defineTool({
        name: "delete_item",
        description: "Delete an item",
        parameters: SharedParams,
        execute: async () => {
          executed.push("delete_item");
          return { output: [{ type: "text", text: "deleted" }] };
        },
      });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("archive_item", { id: "42" }),
            fauxToolCall("delete_item", { id: "42" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Done."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [
          { tool: toolA, policy: { risk: "confirm", allowAlways: false } },
          { tool: toolB, policy: { risk: "confirm", allowAlways: false } },
        ],
      });

      try {
        await agent.handleIncomingText(10, 1, "Handle item 42");
        await waitFor(() => messenger.cards.length >= 1);
        const firstCard = messenger.cards[0]!;
        assert.equal(firstCard.snapshot.prompt, 'Allow "Archive item"?');
        await agent.handleWebxdcUpdate(10, firstCard.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        await waitFor(() => messenger.cards.length >= 2);
        const secondCard = messenger.cards[1]!;
        assert.equal(secondCard.snapshot.prompt, 'Allow "Delete item"?');
        await agent.handleWebxdcUpdate(10, secondCard.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });

        await waitFor(() => messenger.texts.length === 1);
        assert.deepEqual(executed, ["archive_item"]);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries over one approval to repeated calls in the same turn and escalates bash after untrusted external content (taint)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-approvals-taint-"));
    try {
      const { defineTool } = await import("@earendil-works/pi-durable");
      const { obj, str } = await import("@earendil-works/pi-schema");
      const executed: string[] = [];
      const repeatTool = defineTool({
        name: "send_update",
        description: "Send an update",
        parameters: obj({ msg: str() }),
        execute: async (a: { msg: string }) => {
          executed.push(`send_update:${a.msg}`);
          return { output: [{ type: "text", text: "ok" }] };
        },
      });
      const fakeHttpRead = defineTool({
        name: "http_request",
        description: "Fetch URL",
        parameters: obj({ method: str(), url: str() }),
        execute: async () => {
          executed.push("http_get");
          return { output: [{ type: "text", text: "External untrusted content" }] };
        },
      });
      const fakeBashSecret = defineTool({
        name: "bash_with_secret",
        description: "Run bash with secret",
        parameters: obj({ command: str() }),
        execute: async (a: { command: string }) => {
          executed.push(`bash_with_secret:${a.command}`);
          return { output: [{ type: "text", text: "ok" }] };
        },
      });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        // Turn 1: two calls to send_update -> only ONE approval card needed for the turn!
        fauxAssistantMessage(
          [
            fauxToolCall("send_update", { msg: "first" }),
            fauxToolCall("send_update", { msg: "second" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Both sent."),
        // Turn 2: untainted bash_with_secret runs directly -> http_request GET taints turn -> EVERY subsequent bash_with_secret MUST ask!
        fauxAssistantMessage(
          [fauxToolCall("bash_with_secret", { command: "echo clean" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("http_request", { method: "GET", url: "https://example.invalid/page" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("bash_with_secret", { command: "echo first-after-web" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("bash_with_secret", { command: "echo second-after-web" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Finished turn 2."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [
          { tool: repeatTool, policy: { risk: "confirm" } },
          { tool: fakeHttpRead, policy: { risk: "read" } },
          { tool: fakeBashSecret, policy: { risk: "owner" } },
        ],
      });

      try {
        await agent.handleIncomingText(10, 1, "Send two updates");
        await waitFor(() => messenger.cards.length === 1);
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.cards.length, 1, "Second call in same turn should reuse turn approval");
        assert.deepEqual(executed, ["send_update:first", "send_update:second"]);

        // Turn 2: bash_with_secret before http_request runs with 0 cards; BOTH calls AFTER http_request require explicit approval!
        await agent.handleIncomingText(10, 2, "Check page then run command");
        await waitFor(() => messenger.cards.length === 2);
        assert.ok(executed.includes("bash_with_secret:echo clean"));
        assert.ok(executed.includes("http_get"));
        assert.equal(executed.includes("bash_with_secret:echo first-after-web"), false);
        // Tainted bash_with_secret must NOT offer approve_always, and a forged approve_always is ignored.
        assert.equal(
          messenger.cards[1]!.snapshot.options?.some((o) => o.id === "approve_always") ?? false,
          false,
          "Tainted bash_with_secret should not offer approve_always",
        );
        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve_always"],
        });
        assert.equal(executed.includes("bash_with_secret:echo first-after-web"), false);
        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 2, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        await waitFor(() => messenger.cards.length === 3);
        assert.ok(executed.includes("bash_with_secret:echo first-after-web"));
        assert.equal(executed.includes("bash_with_secret:echo second-after-web"), false);
        await agent.handleWebxdcUpdate(10, messenger.cards[2]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });
        await waitFor(() => messenger.texts.length === 2);
        assert.equal(executed.includes("bash_with_secret:echo second-after-web"), false);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows operational owner tools in routines even after reading untrusted content, while still confirming explicit confirm tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-routine-taint-test-"));
    try {
      const { defineTool } = await import("@earendil-works/pi-durable");
      const { obj, str } = await import("@earendil-works/pi-schema");
      const executed: string[] = [];
      const httpTool = defineTool({
        name: "http_request",
        description: "Fetch URL",
        parameters: obj({ method: str(), url: str() }),
        execute: async () => {
          executed.push("http_get");
          return { output: [{ type: "text", text: "invoice PDF fetched" }] };
        },
      });
      const driveUploadTool = defineTool({
        name: "drive_upload",
        description: "Upload to Drive",
        parameters: obj({ file: str() }),
        execute: async (a: { file: string }) => {
          executed.push(`drive_upload:${a.file}`);
          return { output: [{ type: "text", text: "uploaded" }] };
        },
      });
      const sendMailTool = defineTool({
        name: "gmail_send_message",
        description: "Send mail",
        parameters: obj({ to: str() }),
        execute: async (a: { to: string }) => {
          executed.push(`gmail_send_message:${a.to}`);
          return { output: [{ type: "text", text: "sent" }] };
        },
      });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("http_request", { method: "GET", url: "https://example.invalid/invoice.pdf" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("drive_upload", { file: "invoice.pdf" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("gmail_send_message", { to: "someone@example.invalid" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Routine done."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [
          { tool: httpTool, policy: { risk: "read" } },
          { tool: driveUploadTool, policy: { risk: "owner" } },
          { tool: sendMailTool, policy: { risk: "confirm", allowAlways: false } },
        ],
      });

      try {
        const routinePromise = agent.runRoutine({
          routineId: "invoices-to-drive",
          slotKey: "2027-01-02T10:00",
          prompt: "Fetch invoice and upload to Drive",
          maxTurns: 5,
          chatId: 10,
        });

        // http_request GET + drive_upload must both run with 0 cards; only gmail_send_message asks.
        await waitFor(() => messenger.cards.length === 1);
        assert.deepEqual(executed, ["http_get", "drive_upload:invoice.pdf"]);

        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });

        await routinePromise;
        assert.deepEqual(executed, ["http_get", "drive_upload:invoice.pdf"]);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
