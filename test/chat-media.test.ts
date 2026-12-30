import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { inferOutgoingViewtype, type SendFileOptions } from "../src/deltachat.ts";
import { createChatMediaModule, isValidSingleEmoji } from "../src/modules/chat-media.ts";

const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;", "binary");
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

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

  it("infers Delta Chat outgoing viewtypes from magic bytes and file extensions", () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-viewtype-"));
    try {
      const pngNoExtPath = join(dir, "opaque-no-ext");
      writeFileSync(pngNoExtPath, VALID_PNG);
      assert.equal(inferOutgoingViewtype(pngNoExtPath), "Image");
      assert.equal(inferOutgoingViewtype(pngNoExtPath, "named.png"), "File");

      const pngExtPath = join(dir, "transparent.png");
      writeFileSync(pngExtPath, VALID_PNG);
      assert.equal(inferOutgoingViewtype(pngExtPath), "File");

      const largePngPath = join(dir, "large.png");
      writeFileSync(largePngPath, Buffer.concat([VALID_PNG, Buffer.alloc(5 * 1024 * 1024)]));
      assert.equal(inferOutgoingViewtype(largePngPath), "Image");

      const webpExtPath = join(dir, "sticker.webp");
      writeFileSync(webpExtPath, Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 "));
      assert.equal(inferOutgoingViewtype(webpExtPath), "File");

      const jpgPath = join(dir, "photo.jpg");
      writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      assert.equal(inferOutgoingViewtype(jpgPath), "Image");

      const gifPath = join(dir, "anim-no-ext");
      writeFileSync(gifPath, VALID_GIF);
      assert.equal(inferOutgoingViewtype(gifPath), "Gif");

      const mp4Path = join(dir, "clip.mp4");
      writeFileSync(mp4Path, Buffer.from("not-an-image"));
      assert.equal(inferOutgoingViewtype(mp4Path), "Video");

      const pdfPath = join(dir, "report.pdf");
      writeFileSync(pdfPath, Buffer.from("%PDF-1.7"));
      assert.equal(inferOutgoingViewtype(pdfPath), "File");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends files from local workspace path, HTTP(S) URL, and base64 data URI with cleanup and validation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-send-file-"));
    try {
      const localPng = join(dir, "wolf-fox.png");
      writeFileSync(localPng, VALID_PNG);

      const sent: Array<{ chatId: number; filePath: string; opts?: SendFileOptions; bytes: number }> = [];
      const fetchMock: typeof fetch = async (input) => {
        const url = String(input);
        if (url === "http://127.0.0.1:9999/files/petonet.png") {
          return new Response(VALID_PNG, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const mod = createChatMediaModule(
        {
          getLatestUserMsgId: () => 1,
          sendReaction: async () => 1,
          sendGif: async () => 1,
          sendFile: async (chatId, filePath, opts) => {
            assert.equal(existsSync(filePath), true);
            sent.push({ chatId, filePath, opts, bytes: readFileSync(filePath).length });
            return 300 + sent.length;
          },
        },
        {
          workspaceDir: dir,
          resolveChatId: () => 10,
          fetchImpl: fetchMock,
        },
      );

      assert.equal(mod.policies?.send_file?.risk, "read");
      const sendFile = getTool(mod, "send_file");

      // 1. Validation: reject missing or ambiguous sources
      const emptyRes = await sendFile.execute({} as never, { conversationId: 1 } as never, {} as never);
      assert.equal(isErr(emptyRes), true);
      const multiRes = await sendFile.execute(
        { path: "wolf-fox.png", url: "http://127.0.0.1:9999/files/petonet.png" } as never,
        { conversationId: 1 } as never,
        {} as never,
      );
      assert.equal(isErr(multiRes), true);

      // 2. Relative workspace path
      const localRes = await sendFile.execute(
        { path: "wolf-fox.png", caption: "Aquí tens!" } as never,
        { conversationId: 1 } as never,
        {} as never,
      );
      assert.equal(isErr(localRes), false);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.filePath, localPng);
      assert.equal(sent[0]!.opts?.caption, "Aquí tens!");
      assert.equal(sent[0]!.opts?.filename, "wolf-fox.png");
      assert.equal(existsSync(localPng), true, "local workspace file must not be deleted");

      // 3. URL download (including LAN http://) + temp cleanup
      const urlRes = await sendFile.execute(
        { url: "http://127.0.0.1:9999/files/petonet.png" } as never,
        { conversationId: 1 } as never,
        {} as never,
      );
      assert.equal(isErr(urlRes), false);
      assert.equal(sent.length, 2);
      assert.equal(sent[1]!.opts?.filename, "petonet.png");
      assert.equal(existsSync(sent[1]!.filePath), false, "temp downloaded file must be cleaned up");

      // 4. Base64 data URI with as_document=true
      const b64Res = await sendFile.execute(
        {
          base64: `data:image/png;base64,${VALID_PNG.toString("base64")}`,
          filename: "kiss",
          as_document: true,
        } as never,
        { conversationId: 1 } as never,
        {} as never,
      );
      assert.equal(isErr(b64Res), false);
      assert.equal(sent.length, 3);
      assert.equal(sent[2]!.opts?.filename, "kiss.png");
      assert.equal(sent[2]!.opts?.viewtype, "File");
      assert.equal(existsSync(sent[2]!.filePath), false, "temp base64 file must be cleaned up");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends a descriptive User-Agent, serializes per-host downloads, and retries HTTP 429", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-chat-media-429-"));
    try {
      let inFlight = 0;
      let maxInFlight = 0;
      let callsForFirst = 0;
      const seenUserAgents: string[] = [];

      const fetchImpl: typeof fetch = async (input, init) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          seenUserAgents.push(headers.get("user-agent") ?? "");
          await new Promise((r) => setTimeout(r, 25));
          if (url.endsWith("/first.png") && callsForFirst === 0) {
            callsForFirst += 1;
            return new Response("Too Many Requests", {
              status: 429,
              headers: { "retry-after": "0" },
            });
          }
          return new Response(new Uint8Array(VALID_PNG), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        } finally {
          inFlight -= 1;
        }
      };

      const sent: Array<{ filePath: string }> = [];
      const mod = createChatMediaModule(
        {
          getLatestUserMsgId: () => 1,
          sendReaction: async () => 1,
          sendGif: async () => 1,
          sendFile: async (_chatId, filePath) => {
            sent.push({ filePath });
            return sent.length;
          },
        },
        {
          workspaceDir: dir,
          resolveChatId: () => 10,
          fetchImpl,
        },
      );
      const sendFile = getTool(mod, "send_file");

      const [r1, r2] = await Promise.all([
        sendFile.execute(
          { url: "https://upload.wikimedia.org/first.png" } as never,
          { conversationId: 1 } as never,
          {} as never,
        ),
        sendFile.execute(
          { url: "https://upload.wikimedia.org/second.png" } as never,
          { conversationId: 1 } as never,
          {} as never,
        ),
      ]);

      assert.equal(isErr(r1), false);
      assert.equal(isErr(r2), false);
      assert.equal(sent.length, 2);
      assert.equal(maxInFlight, 1, "concurrent downloads to the same host must be serialized");
      assert.ok(seenUserAgents.every((ua) => ua.includes("MinaiBot/")), "User-Agent header must be sent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
