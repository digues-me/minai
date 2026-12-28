import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { lit, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import type { BotMessenger } from "../deltachat.ts";
import { MAX_TTS_INPUT_CHARS, type SpeechClient, type VoiceReplyMode } from "../speech.ts";
import type { BotModule, BotModuleRuntime } from "./types.ts";

export interface VoiceModuleOptions {
  readonly speech: SpeechClient;
  readonly getMode: () => Promise<VoiceReplyMode> | VoiceReplyMode;
  readonly resolveChatId?: (conversationId: number) => Promise<number | undefined> | number | undefined;
}

const SendVoiceParams = obj({
  text: str({
    description:
      "Natural spoken text to synthesize as a voice note (plain prose, no Markdown/bullets/URLs, under 1500 chars).",
  }),
  language: opt(
    union([lit("auto"), lit("ca"), lit("es"), lit("en")], {
      description: "Spoken language code: ca (Catalan), es (Spanish), en (English), or auto.",
    }),
  ),
  caption: opt(
    str({
      description: "Optional short readable text caption attached to the voice note.",
    }),
  ),
});

export function createVoiceModule(
  messenger: BotMessenger,
  opts: VoiceModuleOptions,
): BotModule {
  let runtimeRef: BotModuleRuntime | undefined;

  const resolveChatId = async (conversationId: number): Promise<number | undefined> => {
    if (opts.resolveChatId) return opts.resolveChatId(conversationId);
    return runtimeRef?.resolveChatIdForConversation?.(conversationId);
  };

  const sendVoiceTool = defineTool({
    name: "send_voice",
    description:
      "Synthesize spoken audio (Catalan, Spanish, or English) and send it as a native Delta Chat voice note in the current chat. Write clean, natural spoken prose without Markdown, bullet lists, or URLs. If the voice note is your complete reply, finish with exact `NO_REPLY`.",
    parameters: SendVoiceParams,
    execute: async (args: Static<typeof SendVoiceParams>, api) => {
      if (!messenger.sendVoice) {
        return {
          output: [{ type: "text", text: "Transport does not support sending voice notes." }],
          isError: true,
        };
      }
      const spoken = args.text.trim();
      if (!spoken) {
        return {
          output: [{ type: "text", text: "Spoken text cannot be empty." }],
          isError: true,
        };
      }
      if (Array.from(spoken).length > MAX_TTS_INPUT_CHARS) {
        return {
          output: [{ type: "text", text: `Spoken text must be under ${MAX_TTS_INPUT_CHARS} characters.` }],
          isError: true,
        };
      }

      const chatId = await resolveChatId(api.conversationId);
      if (chatId === undefined) {
        return {
          output: [{ type: "text", text: "No active chat found for this conversation." }],
          isError: true,
        };
      }

      let tmpPath: string | undefined;
      try {
        await messenger.sendPresence?.(chatId, "recording_voice", "Recording voice…", 10000).catch(() => {});
        const result = await opts.speech.synthesize(spoken, {
          language: args.language ?? "auto",
          responseFormat: "mp3",
        });
        tmpPath = join(tmpdir(), `minai-voice-${randomBytes(8).toString("hex")}${result.extension}`);
        writeFileSync(tmpPath, result.audio);
        const msgId = await messenger.sendVoice(chatId, tmpPath, args.caption?.trim() || undefined);
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                msgId,
                language: result.language ?? args.language ?? "auto",
                voice: result.voice ?? "auto",
                bytes: result.audio.length,
              }),
            },
          ],
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Failed to synthesize or send voice note: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      } finally {
        if (tmpPath) {
          try {
            unlinkSync(tmpPath);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    },
  });

  const extension = defineExtension({
    name: "minai.voice",
    tools: [sendVoiceTool],
    sections: [
      section("voice-replies", async () => {
        const mode = await opts.getMode();
        if (mode === "mirror") {
          return [
            "Voice replies (mode: mirror):",
            "- When the user's latest message is a voice note (`[Voice note ...]`), reply by calling `send_voice` with natural, concise spoken prose matching their language (`ca`, `es`, or `en`) and no Markdown, bullets, or URLs. If the voice note covers your full answer, output exact `NO_REPLY` afterwards. If you also need to share code, commands, or links, put those in a short follow-up text message.",
            "- When the user writes text, reply with normal text unless they ask for a voice note.",
          ].join("\n");
        }
        if (mode === "always") {
          return [
            "Voice replies (mode: always):",
            "- Prefer replying by calling `send_voice` with natural, concise spoken prose (no Markdown, bullets, or URLs) and then output exact `NO_REPLY`. Fall back to text for code blocks, links, or structured outputs.",
          ].join("\n");
        }
        return [
          "Voice replies (mode: off):",
          "- Reply with text by default. Only call `send_voice` if the user explicitly asks for a voice note.",
        ].join("\n");
      }),
    ],
  });

  return {
    name: "voice",
    extension,
    policies: {
      send_voice: { risk: "read" },
    },
    start: async (runtime) => {
      runtimeRef = runtime;
      return async () => {
        runtimeRef = undefined;
      };
    },
  };
}
