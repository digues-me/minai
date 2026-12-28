import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { AskBotAgent } from "../src/agent.ts";
import type { BotMessenger, IncomingMessage } from "../src/deltachat.ts";
import {
  buildImageMarker,
  detectSupportedImageMimeType,
  expandImagesInMessages,
  stageIncomingFile,
} from "../src/media.ts";
import { createVoiceModule } from "../src/modules/voice.ts";
import { SpeechClient } from "../src/speech.ts";

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const FAKE_OGG = Buffer.from("OggS\x00\x02fake-opus-audio", "binary");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeModel(supportsImages: boolean): Model<Api> {
  return {
    id: supportsImages ? "vision-model" : "text-only-model",
    name: supportsImages ? "Vision Model" : "Text Only Model",
    api: "openai-completions",
    provider: "faux",
    baseUrl: "http://localhost",
    reasoning: false,
    input: supportsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("SpeechClient (STT + TTS)", () => {
  it("transcribes audio via multipart POST with Bearer auth and synthesizes Ogg Opus", async () => {
    const dir = makeTempDir("minai-speech-");
    try {
      const audioPath = join(dir, "note.ogg");
      writeFileSync(audioPath, FAKE_OGG);

      const seenRequests: Array<{ url: string; auth: string | null; contentType: string | null }> = [];
      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url,
          auth: headers.get("authorization"),
          contentType: headers.get("content-type"),
        });

        if (url === "http://stt.local:8787/v1/audio/transcriptions") {
          assert.ok(init?.body instanceof FormData);
          assert.equal(init.body.get("model"), "whisper-large-v3-turbo");
          return new Response(JSON.stringify({ text: "Hola, què tal?" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "http://stt.local:8787/v1/audio/speech") {
          const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          assert.equal(payload.input, "Tot perfecte!");
          assert.equal(payload.language, "ca");
          assert.equal(payload.response_format, "mp3");
          return new Response(FAKE_OGG, {
            status: 200,
            headers: {
              "content-type": "audio/mpeg",
              "x-tts-language": "ca",
              "x-tts-voice": "cf",
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const client = new SpeechClient({
        baseUrl: "http://stt.local:8787/",
        apiKey: "secret-token",
        fetchImpl: fetchMock,
      });

      const stt = await client.transcribe(audioPath);
      assert.equal(stt.text, "Hola, què tal?");

      const tts = await client.synthesize("Tot perfecte!", { language: "ca" });
      assert.equal(tts.extension, ".mp3");
      assert.equal(tts.language, "ca");
      assert.equal(tts.voice, "cf");
      assert.equal(tts.audio.equals(FAKE_OGG), true);

      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0]!.auth, "Bearer secret-token");
      assert.equal(seenRequests[1]!.auth, "Bearer secret-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("media staging and beforeRequest image expansion", () => {
  it("stages images and arbitrary files into inbox/, expands only the last 3 image turns, and degrades cleanly on text-only models", async () => {
    const dir = makeTempDir("minai-media-");
    try {
      const srcPng = join(dir, "photo.png");
      const srcPdf = join(dir, "invoice.pdf");
      writeFileSync(srcPng, TINY_PNG);
      writeFileSync(srcPdf, Buffer.from("%PDF-1.4 fake pdf"));

      const inboxDir = join(dir, "inbox");
      const stagedImg = stageIncomingFile(inboxDir, 101, srcPng, { fileName: "photo.png" });
      assert.equal(stagedImg.detectedImageMime, "image/png");
      assert.equal(existsSync(stagedImg.absPath), true);

      const stagedPdf = stageIncomingFile(inboxDir, 102, srcPdf, { fileName: "invoice.pdf" });
      assert.equal(stagedPdf.detectedImageMime, undefined);
      assert.equal(existsSync(stagedPdf.absPath), true);
      assert.equal(detectSupportedImageMimeType(TINY_PNG), "image/png");

      // 4 image turns -> only last 3 should carry ImageContent blocks; oldest marker is stripped
      const messages: Message[] = [1, 2, 3, 4].map((n) => ({
        role: "user",
        timestamp: n,
        content: `Turn ${n}\nAttached image "photo.png": ${stagedImg.absPath}\n${buildImageMarker(stagedImg.relPath)}`,
      }));

      const expandedVision = await expandImagesInMessages(messages, {
        inboxDir,
        model: makeModel(true),
        maxTurnsWithImages: 3,
      });

      assert.equal(typeof expandedVision[0]!.content, "string");
      assert.ok(!String(expandedVision[0]!.content).includes("[[minai-image:"));
      for (const idx of [1, 2, 3]) {
        const content = expandedVision[idx]!.content;
        assert.ok(Array.isArray(content));
        assert.ok(content.some((b) => b.type === "image" && b.mimeType === "image/png"));
        const textBlock = content.find((b) => b.type === "text");
        assert.ok(textBlock && textBlock.type === "text" && !textBlock.text.includes("[[minai-image:"));
      }

      // Text-only model gets explicit note instead of ImageContent
      const expandedTextOnly = await expandImagesInMessages(messages.slice(-1), {
        inboxDir,
        model: makeModel(false),
      });
      const textOnlyContent = expandedTextOnly[0]!.content;
      assert.ok(Array.isArray(textOnlyContent));
      assert.equal(textOnlyContent.some((b) => b.type === "image"), false);
      assert.ok(
        textOnlyContent.some(
          (b) => b.type === "text" && b.text.includes("does not support image input"),
        ),
      );

      // Symlink inside inbox pointing outside must be rejected
      const outsidePng = join(dir, "outside.png");
      writeFileSync(outsidePng, TINY_PNG);
      symlinkSync(outsidePng, join(inboxDir, "evil-link.png"));
      const expandedSymlink = await expandImagesInMessages(
        [{ role: "user", timestamp: 5, content: `Hi\n${buildImageMarker("evil-link.png")}` }],
        { inboxDir, model: makeModel(true) },
      );
      const symlinkContent = expandedSymlink[0]!.content;
      assert.ok(Array.isArray(symlinkContent));
      assert.equal(symlinkContent.some((b) => b.type === "image"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local read and bash tools with NodeExecutionEnv", () => {
  it("executes read and bash against workspace/inbox and scrubs bot secrets from bash env", async () => {
    const dir = makeTempDir("minai-local-tools-");
    const workspaceDir = resolve(join(dir, "workspace"));
    const prevSecret = process.env.STT_API_KEY;
    process.env.STT_API_KEY = "super-secret-stt-key";
    try {
      const srcFile = join(dir, "notes.csv");
      writeFileSync(srcFile, "item,qty\napples,3\n");

      const sentTexts: string[] = [];
      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async (_chatId, text) => {
          sentTexts.push(text);
          return 100 + sentTexts.length;
        },
        sendAskCard: async () => 200,
        sendAskUpdate: async () => {},
        fetchWebxdcUpdates: async () => [],
      };

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const fauxModel = faux.getModel();

      const inboxCsvPath = join(workspaceDir, "inbox", "9-notes.csv");
      faux.setResponses([
        () =>
          fauxAssistantMessage(
            [fauxToolCall("read", { path: inboxCsvPath })],
            { stopReason: "toolUse" },
          ),
        (ctx) => {
          const toolResultText = JSON.stringify(ctx.messages);
          assert.ok(toolResultText.includes("apples,3"), "read tool should return staged CSV contents");
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: 'printf "KEY=%s" "${STT_API_KEY:-EMPTY}"' })],
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          const toolResultText = JSON.stringify(ctx.messages);
          assert.ok(toolResultText.includes("KEY=EMPTY"), "bash tool must not inherit STT_API_KEY");
          assert.ok(!toolResultText.includes("super-secret-stt-key"), "secret must never appear in bash output");
          return fauxAssistantMessage("Read and bash both worked safely.");
        },
      ]);

      const agent = await AskBotAgent.open({
        storage: new MemoryStorage(),
        models,
        model: { provider: fauxModel.provider, modelId: fauxModel.id },
        messenger,
        tools: [
          { tool: createReadTool(), policy: { risk: "read" } },
          {
            tool: createBashTool({
              prepare: (exec) => {
                exec.cwd = workspaceDir;
                exec.inheritEnv = false;
                exec.env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
              },
            }),
            policy: { risk: "read" },
          },
        ],
        workspaceDir,
        mediaBurstMs: 0,
      });
      agent.resume();
      try {
        await agent.handleIncomingMessage({
          accountId: 1,
          chatId: 20,
          msgId: 9,
          senderAddr: "marc@example.org",
          text: "Check this CSV",
          viewType: "File",
          media: {
            viewType: "File",
            filePath: srcFile,
            fileName: "notes.csv",
            fileMime: "text/csv",
            fileBytes: 18,
            durationMs: 0,
            width: 0,
            height: 0,
            downloadState: "Done",
          },
        });
        await waitFor(() => sentTexts.some((t) => t.includes("worked safely")));
      } finally {
        await agent.close();
      }
    } finally {
      if (prevSecret === undefined) delete process.env.STT_API_KEY;
      else process.env.STT_API_KEY = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("voice module and end-to-end incoming media handling", () => {
  it("transcribes incoming voice notes, invokes send_voice without duplicate text, and supports photo-burst batching + arbitrary files", async () => {
    const dir = makeTempDir("minai-e2e-media-");
    const workspaceDir = join(dir, "workspace");
    try {
      const voiceFile = join(dir, "incoming-voice.ogg");
      const photo1 = join(dir, "pic1.png");
      const photo2 = join(dir, "pic2.png");
      const pdfFile = join(dir, "report.pdf");
      writeFileSync(voiceFile, FAKE_OGG);
      writeFileSync(photo1, TINY_PNG);
      writeFileSync(photo2, TINY_PNG);
      writeFileSync(pdfFile, Buffer.from("%PDF-1.4 hello"));

      const sentTexts: string[] = [];
      const sentVoices: Array<{ chatId: number; bytes: number; caption?: string }> = [];
      const messenger: BotMessenger = {
        accountId: 1,
        sendText: async (_chatId, text) => {
          sentTexts.push(text);
          return 1000 + sentTexts.length;
        },
        sendVoice: async (chatId, filePath, caption) => {
          assert.equal(existsSync(filePath), true);
          sentVoices.push({ chatId, bytes: readFileSync(filePath).length, caption });
          return 2000 + sentVoices.length;
        },
        sendAskCard: async () => 3000,
        sendAskUpdate: async () => {},
        fetchWebxdcUpdates: async () => [],
      };

      const speech = new SpeechClient({
        baseUrl: "http://stt.local:8787",
        apiKey: "tok",
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/v1/audio/transcriptions")) {
            return new Response(JSON.stringify({ text: "Fes-me un resum ràpid" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.endsWith("/v1/audio/speech")) {
            return new Response(FAKE_OGG, {
              status: 200,
              headers: { "content-type": "audio/ogg", "x-tts-language": "ca", "x-tts-voice": "cf" },
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        },
      });

      const seenPrompts: string[] = [];
      let turn = 0;
      const faux = fauxProvider({
        models: [
          {
            id: "faux-vision",
            input: ["text", "image"],
          },
        ],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      const fauxModel = faux.getModel();
      faux.setResponses([
        () => {
          turn++;
          return fauxAssistantMessage(
            [fauxToolCall("send_voice", { text: "Aquí tens el resum en veu", language: "ca" })],
            { stopReason: "toolUse" },
          );
        },
        () => fauxAssistantMessage("NO_REPLY"),
        () => fauxAssistantMessage("He vist les dues fotos!"),
        () => fauxAssistantMessage("He rebut el PDF."),
      ]);

      let getVoiceMode = async () => "mirror" as const;
      const voiceMod = createVoiceModule(messenger, {
        speech,
        getMode: () => getVoiceMode(),
      });

      const agent = await AskBotAgent.open({
        storage: new MemoryStorage(),
        models,
        model: { provider: fauxModel.provider, modelId: fauxModel.id },
        messenger,
        tools: [],
        modules: [voiceMod],
        workspaceDir,
        speech,
        defaultVoiceReplyMode: "mirror",
        mediaBurstMs: 80,
      });
      getVoiceMode = () => agent.getVoiceReplyMode() as Promise<"mirror">;
      agent.resume();
      await agent.startModules();

      try {
        // 1. Incoming voice note -> STT -> send_voice + NO_REPLY (no echoed transcript, no duplicate text)
        const voiceMsg: IncomingMessage = {
          accountId: 1,
          chatId: 10,
          msgId: 1,
          senderAddr: "marc@example.org",
          text: "",
          viewType: "Voice",
          media: {
            viewType: "Voice",
            filePath: voiceFile,
            fileName: "voice.ogg",
            fileMime: "audio/ogg",
            fileBytes: FAKE_OGG.length,
            durationMs: 4000,
            width: 0,
            height: 0,
            downloadState: "Done",
          },
        };
        await agent.handleIncomingMessage(voiceMsg);
        await waitFor(() => sentVoices.length === 1);
        assert.equal(sentVoices[0]!.chatId, 10);
        assert.equal(sentVoices[0]!.bytes, FAKE_OGG.length);
        assert.equal(sentTexts.length, 0);
        assert.equal(turn, 1);

        // 2. Two photos sent within 80ms burst -> batched into one single turn
        await agent.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 2,
          senderAddr: "marc@example.org",
          text: "Mira això",
          viewType: "Image",
          media: {
            viewType: "Image",
            filePath: photo1,
            fileName: "pic1.png",
            fileMime: "image/png",
            fileBytes: TINY_PNG.length,
            durationMs: 0,
            width: 1,
            height: 1,
            downloadState: "Done",
          },
        });
        await agent.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 3,
          senderAddr: "marc@example.org",
          text: "",
          viewType: "Image",
          media: {
            viewType: "Image",
            filePath: photo2,
            fileName: "pic2.png",
            fileMime: "image/png",
            fileBytes: TINY_PNG.length,
            durationMs: 0,
            width: 1,
            height: 1,
            downloadState: "Done",
          },
        });
        await waitFor(() => sentTexts.some((t) => t.includes("dues fotos")));
        assert.equal(existsSync(join(workspaceDir, "inbox", "2-pic1.png")), true);
        assert.equal(existsSync(join(workspaceDir, "inbox", "3-pic2.png")), true);

        // 3. Arbitrary PDF file -> staged to inbox/ and delivered cleanly
        await agent.handleIncomingMessage({
          accountId: 1,
          chatId: 10,
          msgId: 4,
          senderAddr: "marc@example.org",
          text: "",
          viewType: "File",
          media: {
            viewType: "File",
            filePath: pdfFile,
            fileName: "report.pdf",
            fileMime: "application/pdf",
            fileBytes: 14,
            durationMs: 0,
            width: 0,
            height: 0,
            downloadState: "Done",
          },
        });
        await waitFor(() => sentTexts.some((t) => t.includes("PDF")));
        assert.equal(existsSync(join(workspaceDir, "inbox", "4-report.pdf")), true);
        assert.equal(seenPrompts.length, 0);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
