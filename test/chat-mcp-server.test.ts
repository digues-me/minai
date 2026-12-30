import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChatMcpServer } from "../src/chat-mcp-server.ts";

describe("ChatMcpServer", () => {
  it("enforces bearer auth and handles initialize, tools/list, and tools/call with chatId header", async () => {
    const calls: Array<{ args: Record<string, unknown>; chatId: number | undefined }> = [];
    const server = new ChatMcpServer({
      tools: [
        {
          name: "send_file",
          description: "Send a file to the active Delta Chat",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
          execute: async (args, ctx) => {
            calls.push({ args, chatId: ctx.chatId });
            return { text: JSON.stringify({ ok: true, chatId: ctx.chatId, path: args.path }) };
          },
        },
      ],
    });

    const url = await server.start();
    try {
      // Unauthenticated request is rejected
      const unauth = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      assert.equal(unauth.status, 401);

      const cfg = server.mcpServerConfigForChat(42);
      const headers = Object.fromEntries([
        ["content-type", "application/json"],
        ...cfg.headers.map((h) => [h.name, h.value]),
      ]);

      // initialize
      const initRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
      assert.equal(initJson.result.serverInfo.name, "minai-chat");

      // tools/list
      const listRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.deepEqual(
        listJson.result.tools.map((t) => t.name),
        ["send_file"],
      );

      // tools/call
      const callRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "send_file", arguments: { path: "/tmp/a.png" } },
        }),
      });
      const callJson = (await callRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      assert.equal(callJson.result.isError, undefined);
      assert.deepEqual(JSON.parse(callJson.result.content[0]!.text), {
        ok: true,
        chatId: 42,
        path: "/tmp/a.png",
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.chatId, 42);
    } finally {
      await server.close();
    }
  });
});
