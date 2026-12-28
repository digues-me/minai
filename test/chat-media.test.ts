import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createChatMediaModule, isValidSingleEmoji } from "../src/modules/chat-media.ts";

const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;", "binary");

function getTool(mod: ReturnType<typeof createChatMediaModule>, name: string) {
  const tool = mod.extension.tools?.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} not found`);
  return tool;
}

function firstText(res: unknown): string {
  const out = (res as { output?: Array<{ type: string; text?: string }> })?.output;
  return out?.[0]?.type === "text" ? out[0].text ?? "" : "";
}

function isErr(res: unknown): boolean {
  return Boolean((res as { isError?: boolean })?.isError);
}

describe("chat-media module (reactions and GIFs)", () => {
  it("validates single emoji reactions and rejects multi-word or multi-emoji strings", async () => {
    assert.equal(isValidSingleEmoji("🔥"), true);
    assert.equal(isValidSingleEmoji("🫡"), true);
    assert.equal(isValidSingleEmoji(""), true);
    assert.equal(isValidSingleEmoji("hello"), false);
    assert.equal(isValidSingleEmoji("🔥😂"), false);

    const reactions: Array<{ msgId: number; emoji: string }> = [];
    const mod = createChatMediaModule(
      {
        getLatestUserMsgId: (chatId) => (chatId === 10 ? 42 : undefined),
        sendReaction: async (msgId, emoji) => {
          reactions.push({ msgId, emoji });
          return 100;
        },
        sendGif: async () => 101,
      },
      { resolveChatId: () => 10 },
    );

    const react = getTool(mod, "react_to_message");
    const bad = await react.execute({ emoji: "not an emoji" } as never, { conversationId: 1 } as never, {} as never);
    assert.equal(isErr(bad), true);
    assert.equal(reactions.length, 0);

    const ok = await react.execute({ emoji: "🫡" } as never, { conversationId: 1 } as never, {} as never);
    assert.equal(isErr(ok), false);
    assert.deepEqual(reactions, [{ msgId: 42, emoji: "🫡" }]);
  });

  it("falls back from GIPHY to KLIPY when GIPHY download fails, rejects disallowed hosts, and cleans up temp file", async () => {
    const sentPaths: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.giphy.com/")) {
        return new Response(
          JSON.stringify({
            data: [{ title: "bad host", images: { downsized_medium: { url: "https://evil.example/a.gif" } } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://api.klipy.com/")) {
        return new Response(
          JSON.stringify({
            data: {
              data: [{ title: "good klipy", file: { sm: { gif: { url: "https://static.klipy.com/ok.gif" } } } }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://static.klipy.com/ok.gif") {
        return new Response(VALID_GIF, { status: 200, headers: { "content-type": "image/gif" } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const mod = createChatMediaModule(
      {
        getLatestUserMsgId: () => 1,
        sendReaction: async () => 1,
        sendGif: async (_chatId, filePath) => {
          sentPaths.push(filePath);
          assert.equal(existsSync(filePath), true);
          assert.equal(readFileSync(filePath).subarray(0, 6).toString("ascii"), "GIF89a");
          return 200;
        },
      },
      {
        giphyApiKey: "secret-giphy-key",
        klipyApiKey: "secret-klipy-key",
        resolveChatId: () => 10,
        fetchImpl: fetchMock,
      },
    );

    const sendGif = getTool(mod, "send_gif");
    const res = await sendGif.execute({ query: "party" } as never, { conversationId: 1 } as never, {} as never);
    assert.equal(isErr(res), false);
    assert.equal(sentPaths.length, 1);
    assert.equal(existsSync(sentPaths[0]!), false, "temp GIF file must be deleted after sendGif");
    assert.match(firstText(res), /"provider":"klipy"/);
  });

  it("rejects oversized GIF downloads and never leaks API keys in errors", async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.giphy.com/")) {
        return new Response(
          JSON.stringify({
            data: [{ title: "huge", images: { downsized_medium: { url: "https://media.giphy.com/huge.gif" } } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://media.giphy.com/huge.gif") {
        return new Response(VALID_GIF, {
          status: 200,
          headers: { "content-type": "image/gif", "content-length": String(20 * 1024 * 1024) },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const mod = createChatMediaModule(
      {
        getLatestUserMsgId: () => 1,
        sendReaction: async () => 1,
        sendGif: async () => 200,
      },
      {
        giphyApiKey: "super-secret-giphy-token",
        resolveChatId: () => 10,
        fetchImpl: fetchMock,
      },
    );

    const sendGif = getTool(mod, "send_gif");
    const res = await sendGif.execute({ query: "huge" } as never, { conversationId: 1 } as never, {} as never);
    assert.equal(isErr(res), true);
    const text = firstText(res);
    assert.equal(text.includes("super-secret-giphy-token"), false);
  });
});
