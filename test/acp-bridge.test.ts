import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpBotBridge } from "../src/acp-bridge.ts";
import { AcpClient, type AcpTransport, type JsonRpcMessage } from "../src/acp-client.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { AssistantTaskSnapshot } from "../src/assistant-task.ts";
import type { BotConfigSnapshot } from "../src/bot-config.ts";

class ScriptedAcpTransport implements AcpTransport {
  readonly sent: JsonRpcMessage[] = [];
  readonly #messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  readonly #closeListeners = new Set<(err?: Error) => void>();
  onSend?: (msg: JsonRpcMessage, emit: (m: JsonRpcMessage) => void) => void;

  send(message: JsonRpcMessage): void {
    this.sent.push(message);
    this.onSend?.(message, (m) => this.emit(m));
  }

  onMessage(listener: (msg: JsonRpcMessage) => void): void {
    this.#messageListeners.add(listener);
  }

  onClose(listener: (err?: Error) => void): void {
    this.#closeListeners.add(listener);
  }

  emit(message: JsonRpcMessage): void {
    for (const listener of this.#messageListeners) {
      listener(message);
    }
  }

  async close(): Promise<void> {
    for (const listener of this.#closeListeners) listener(undefined);
  }
}

function createFakeMessenger() {
  const texts: Array<{ chatId: number; text: string }> = [];
  const taskCards: AssistantTaskSnapshot[] = [];
  const askCards: Array<{ chatId: number; msgId: number; snap: AskSnapshot }> = [];
  const configCards: Array<{ chatId: number; msgId: number; snap: BotConfigSnapshot }> = [];
  let nextMsgId = 100;

  const messenger: BotMessenger = {
    accountId: 1,
    async sendText(chatId, text) {
      texts.push({ chatId, text });
      return ++nextMsgId;
    },
    async sendAskCard(chatId, _cardId, openSnapshot) {
      const msgId = ++nextMsgId;
      askCards.push({ chatId, msgId, snap: openSnapshot });
      return msgId;
    },
    async sendAskUpdate() {},
    async sendBotConfigCard(chatId, snapshot) {
      const msgId = ++nextMsgId;
      configCards.push({ chatId, msgId, snap: snapshot });
      return msgId;
    },
    async sendBotConfigUpdate(chatId, msgId, snapshot) {
      configCards.push({ chatId, msgId, snap: snapshot });
    },
    async fetchWebxdcUpdates() {
      return [];
    },
    async sendPresence() {},
    async sendAssistantTaskCard(_chatId, _taskId, snapshot) {
      taskCards.push(snapshot);
      return ++nextMsgId;
    },
    async sendAssistantTaskUpdate(_chatId, _msgId, snapshot) {
      taskCards.push(snapshot);
    },
  };

  return { messenger, texts, taskCards, askCards, configCards };
}

describe("AcpBotBridge", () => {
  it("streams tool_call updates to assistant-task, applies default model/thought_level, and sends reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-acp-bridge-"));
    try {
      const ws = join(dir, "workspace");
      const rules = join(dir, "RULES.md");
      writeFileSync(rules, "rules:\n- be concise\n", "utf8");

      const transport = new ScriptedAcpTransport();
      transport.onSend = (msg, emit) => {
        if (!("method" in msg) || !("id" in msg)) return;
        if (msg.method === "initialize") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-42" } });
        } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
          emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s-42",
              update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Search notes", status: "in_progress" },
            },
          });
          emit({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s-42",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fet" } },
            },
          });
          emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      };

      const fake = createFakeMessenger();
      const bridge = await AcpBotBridge.open({
        messenger: fake.messenger,
        dataDir: dir,
        workspaceDir: ws,
        systemRulesPath: rules,
        botName: "El Llop",
        clientFactory: () => new AcpClient(transport),
        autoCommitWorkspace: false,
      });

      try {
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 1,
          senderAddr: "marc@example.com",
          text: "revisa les notes",
          viewType: "Text",
        });

        assert.equal(fake.texts.length, 1);
        assert.equal(fake.texts[0]!.text, "fet");
        assert.ok(fake.taskCards.length >= 2);
        assert.equal(fake.taskCards[0]!.state, "running");
        assert.equal(fake.taskCards.at(-1)!.state, "done");

        const configCalls = transport.sent.filter(
          (m) => "method" in m && m.method === "session/set_config_option",
        ) as Array<{ params: { configId: string; value: string } }>;
        assert.deepEqual(
          configCalls.map((c) => [c.params.configId, c.params.value]),
          [
            ["model", "gemini-4-neon"],
            ["thought_level", "low"],
          ],
        );
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes session/request_permission to an .ask.xdc approval card and returns allow_once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-acp-perm-"));
    try {
      const ws = join(dir, "workspace");
      const rules = join(dir, "RULES.md");
      writeFileSync(rules, "rules:\n- be concise\n", "utf8");

      const transport = new ScriptedAcpTransport();
      const fake = createFakeMessenger();
      let bridge!: AcpBotBridge;

      transport.onSend = (msg, emit) => {
        if (!("method" in msg) || !("id" in msg)) return;
        if (msg.method === "initialize") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-perm" } });
        } else if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
          emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          const promptId = msg.id;
          // Agent asks for permission mid-turn
          emit({
            jsonrpc: "2.0",
            id: 900,
            method: "session/request_permission",
            params: {
              sessionId: "s-perm",
              toolCall: { toolCallId: "tc-1", title: "Delete remote file", kind: "delete" },
              options: [
                { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                { optionId: "reject_once", name: "Deny", kind: "reject_once" },
              ],
            },
          });
          setTimeout(() => {
            const card = fake.askCards[0];
            if (card) {
              void bridge.handleWebxdcUpdate(card.chatId, card.msgId, 1, {
                v: 1,
                action: "answer",
                options: ["approve"],
              });
            }
            setTimeout(() => {
              emit({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
            }, 15);
          }, 15);
        }
      };

      bridge = await AcpBotBridge.open({
        messenger: fake.messenger,
        dataDir: dir,
        workspaceDir: ws,
        systemRulesPath: rules,
        clientFactory: () => new AcpClient(transport),
        autoCommitWorkspace: false,
      });

      try {
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 2,
          senderAddr: "marc@example.com",
          text: "esborra-ho",
          viewType: "Text",
        });

        assert.equal(fake.askCards.length, 1);
        const permReply = transport.sent.find((m) => "id" in m && m.id === 900 && "result" in m) as
          | { result: { outcome: { outcome: string; optionId: string } } }
          | undefined;
        assert.deepEqual(permReply?.result.outcome, { outcome: "selected", optionId: "allow_once" });
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles /config, live model & thought_level switching via bot-config, and /new session reset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-acp-cfg-"));
    try {
      const ws = join(dir, "workspace");
      const rules = join(dir, "RULES.md");
      writeFileSync(rules, "rules:\n- be concise\n", "utf8");

      const transport = new ScriptedAcpTransport();
      transport.onSend = (msg, emit) => {
        if (!("method" in msg) || !("id" in msg)) return;
        if (msg.method === "initialize") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-cfg" } });
        } else if (
          msg.method === "session/set_config_option" ||
          msg.method === "session/set_mode" ||
          msg.method === "session/close"
        ) {
          emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      };

      const fake = createFakeMessenger();
      const bridge = await AcpBotBridge.open({
        messenger: fake.messenger,
        dataDir: dir,
        workspaceDir: ws,
        systemRulesPath: rules,
        botName: "El Llop",
        clientFactory: () => new AcpClient(transport),
        autoCommitWorkspace: false,
      });

      try {
        // Start a session first
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 1,
          senderAddr: "marc@example.com",
          text: "hola",
          viewType: "Text",
        });

        // Open /config card
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 2,
          senderAddr: "marc@example.com",
          text: "/config",
          viewType: "Text",
        });
        assert.equal(fake.configCards.length, 1);
        const card = fake.configCards[0]!;

        // Switch thought_level to medium via bot-config card
        await bridge.handleWebxdcUpdate(10, card.msgId, 1, {
          v: 1,
          action: "set_setting",
          id: "acp_thought_level",
          value: "medium",
          seq: card.snap.seq,
        });
        assert.equal(bridge.getState().thoughtLevel, "medium");

        // Switch model via /model command
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 3,
          senderAddr: "marc@example.com",
          text: "/model gemini-helium low",
          viewType: "Text",
        });
        assert.equal(bridge.getState().model, "gemini-helium");
        assert.equal(bridge.getState().thoughtLevel, "low");

        // Reset session via /new
        await bridge.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 4,
          senderAddr: "marc@example.com",
          text: "/new",
          viewType: "Text",
        });
        assert.equal(bridge.getState().sessionsByChat["10"], undefined);
        assert.ok(transport.sent.some((m) => "method" in m && m.method === "session/close"));
      } finally {
        await bridge.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
