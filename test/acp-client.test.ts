import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AcpClient,
  type AcpPermissionRequest,
  type AcpSessionUpdateEvent,
  type AcpTransport,
  type JsonRpcMessage,
} from "../src/acp-client.ts";

class FakeAcpTransport implements AcpTransport {
  readonly sent: JsonRpcMessage[] = [];
  readonly #messageListeners = new Set<(msg: JsonRpcMessage) => void>();
  readonly #closeListeners = new Set<(err?: Error) => void>();
  closed = false;

  send(message: JsonRpcMessage): void {
    this.sent.push(message);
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

  emitClose(err?: Error): void {
    this.closed = true;
    for (const listener of this.#closeListeners) {
      listener(err);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("AcpClient", () => {
  it("completes initialize, session/new with systemPromptAppend, streaming prompt, and close", async () => {
    const transport = new FakeAcpTransport();
    const client = new AcpClient(transport);
    const updates: AcpSessionUpdateEvent[] = [];
    client.onSessionUpdate((ev) => updates.push(ev));

    const initPromise = client.initialize({ name: "minai-test", version: "1.0.0" });
    assert.equal(transport.sent.length, 1);
    const initReq = transport.sent[0] as { id: number; method: string };
    assert.equal(initReq.method, "initialize");
    transport.emit({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.6" } },
    });
    const initRes = await initPromise;
    assert.equal(initRes.protocolVersion, 1);

    const sessPromise = client.newSession({
      cwd: "/tmp/ws",
      mcpServers: [{ name: "minai-chat", type: "http", url: "http://127.0.0.1:9999/mcp" }],
      systemPromptAppend: "Always reply in Catalan.",
    });
    const sessReq = transport.sent[1] as { id: number; method: string; params: Record<string, unknown> };
    assert.equal(sessReq.method, "session/new");
    assert.deepEqual(sessReq.params._meta, {
      antigravity: { systemPrompt: { append: "Always reply in Catalan." } },
    });
    transport.emit({
      jsonrpc: "2.0",
      id: sessReq.id,
      result: { sessionId: "sess-1" },
    });
    const sess = await sessPromise;
    assert.equal(sess.sessionId, "sess-1");

    const promptPromise = client.prompt("sess-1", [{ type: "text", text: "hola" }]);
    const promptReq = transport.sent[2] as { id: number; method: string };
    assert.equal(promptReq.method, "session/prompt");

    transport.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read file" },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bones" } },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      id: promptReq.id,
      result: { stopReason: "end_turn", usage: { totalTokens: 42 } },
    });

    const promptRes = await promptPromise;
    assert.equal(promptRes.stopReason, "end_turn");
    assert.equal(promptRes.usage?.totalTokens, 42);
    assert.equal(updates.length, 2);
    assert.equal(updates[0]!.update.sessionUpdate, "tool_call");
    assert.equal(updates[1]!.update.content?.text, "bones");

    client.cancel("sess-1");
    assert.deepEqual(transport.sent[3], {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "sess-1" },
    });

    await client.close();
    assert.equal(client.isClosed, true);
  });

  it("handles incoming session/request_permission via handler and responds with selected option", async () => {
    const transport = new FakeAcpTransport();
    const client = new AcpClient(transport);
    let captured: AcpPermissionRequest | undefined;

    client.setPermissionHandler(async (req) => {
      captured = req;
      return { outcome: "selected", optionId: "allow_once" };
    });

    transport.emit({
      jsonrpc: "2.0",
      id: 77,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-9", title: "Run shell command", kind: "execute" },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured?.toolCall?.title, "Run shell command");
    assert.deepEqual(transport.sent[0], {
      jsonrpc: "2.0",
      id: 77,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
  });

  it("rejects in-flight requests when the transport closes unexpectedly", async () => {
    const transport = new FakeAcpTransport();
    const client = new AcpClient(transport);
    const pending = client.initialize();
    transport.emitClose(new Error("boom"));
    await assert.rejects(pending, /boom/);
  });
});
