import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { BotMessenger } from "../deltachat.ts";
import type { BotModule } from "./types.ts";

const ONBOARDING_MARKER = ".onboarded";

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function createProfileModule(
  workspaceDir: string,
  messenger: Pick<BotMessenger, "setBotName" | "setBotAvatar" | "getLatestImagePath">,
  resolveChatId: (conversationId: number) => Promise<number | undefined> | number | undefined,
): BotModule {
  const markerPath = join(workspaceDir, ONBOARDING_MARKER);

  const setBotNameTool = defineTool({
    name: "set_bot_name",
    description: "Update the bot's display name in Delta Chat (requires user approval).",
    parameters: obj({
      name: str({ description: "New display name (1-64 chars)" }),
    }),
    async execute(args) {
      const clean = args.name.trim().slice(0, 64);
      if (!clean) {
        return { output: [{ type: "text", text: "Name cannot be empty." }], isError: true };
      }
      if (!messenger.setBotName) {
        return { output: [{ type: "text", text: "Changing bot name is not supported on this transport." }], isError: true };
      }
      await messenger.setBotName(clean);
      return {
        output: [{ type: "text", text: `Display name updated to "${clean}".` }],
      };
    },
  });

  const setBotAvatarTool = defineTool({
    name: "set_bot_avatar",
    description: "Update the bot's Delta Chat profile photo using the latest image attached by the user in this chat.",
    parameters: obj({
      note: opt(str({ description: "Short description of the new avatar shown on the approval card" })),
    }),
    async execute(_args, api) {
      if (!messenger.setBotAvatar || !messenger.getLatestImagePath) {
        return { output: [{ type: "text", text: "Changing bot avatar is not supported on this transport." }], isError: true };
      }
      const chatId = await resolveChatId(api.conversationId);
      const imagePath = chatId !== undefined ? messenger.getLatestImagePath(chatId) : undefined;
      if (!imagePath) {
        return {
          output: [{ type: "text", text: "No attached image found in this chat yet. Ask the user to send an image first." }],
          isError: true,
        };
      }
      await messenger.setBotAvatar(imagePath);
      return {
        output: [{ type: "text", text: "Profile photo updated from the attached image." }],
      };
    },
  });

  const completeOnboardingTool = defineTool({
    name: "complete_onboarding",
    description:
      "Save the user's onboarding answers (language, tone, names, timezone, daily check-in) into SOUL.md and MEMORY.md and mark onboarding complete.",
    parameters: obj({
      language: str({ description: "Preferred language, e.g. Catalan, Spanish, English" }),
      tone: str({ description: "Preferred communication style" }),
      ownerName: opt(str({ description: "What to call the user" })),
      botName: opt(str({ description: "Optional new name for the bot" })),
      timezone: opt(str({ description: "User timezone, e.g. Europe/Madrid" })),
      enableDailyCheckin: opt(bool({ description: "Whether to enable the bundled daily-checkin routine" })),
    }),
    async execute(args) {
      mkdirSync(workspaceDir, { recursive: true });
      const memoryPath = join(workspaceDir, "MEMORY.md");
      const soulPath = join(workspaceDir, "SOUL.md");

      const lines = [
        "# memory",
        "",
        "stable facts about the owner and ongoing projects (keep under 4 KB)",
        "",
        `- preferred language: ${args.language.trim()}`,
        `- preferred tone: ${args.tone.trim()}`,
      ];
      if (args.ownerName?.trim()) lines.push(`- owner name: ${args.ownerName.trim()}`);
      if (args.botName?.trim()) lines.push(`- bot name: ${args.botName.trim()}`);
      lines.push(`- owner timezone: ${args.timezone?.trim() || "Europe/Madrid"}`);
      writeFileSync(memoryPath, `${lines.join("\n")}\n`, "utf8");

      const currentSoul = readText(soulPath).trim();
      const prefsBlock = [
        "",
        "configured preferences:",
        `- always reply in ${args.language.trim()}`,
        `- tone: ${args.tone.trim()}`,
        ...(args.ownerName?.trim() ? [`- address the user as ${args.ownerName.trim()}`] : []),
      ].join("\n");
      if (!currentSoul.includes("configured preferences:")) {
        writeFileSync(soulPath, `${currentSoul}\n${prefsBlock}\n`, "utf8");
      }

      if (args.botName?.trim() && messenger.setBotName) {
        await messenger.setBotName(args.botName.trim());
      }

      if (typeof args.enableDailyCheckin === "boolean") {
        const routinePath = join(workspaceDir, "routines", "daily-checkin.md");
        if (existsSync(routinePath)) {
          const raw = readText(routinePath);
          const updated = raw.replace(
            /^enabled:\s*(true|false)$/m,
            `enabled: ${args.enableDailyCheckin ? "true" : "false"}`,
          );
          writeFileSync(routinePath, updated, "utf8");
        }
      }

      writeFileSync(markerPath, `${new Date().toISOString()}\n`, "utf8");
      return {
        output: [
          {
            type: "text",
            text: "Onboarding preferences saved to SOUL.md and MEMORY.md.",
          },
        ],
      };
    },
  });

  const extension = defineExtension({
    name: "minai.profile",
    tools: [setBotNameTool, setBotAvatarTool, completeOnboardingTool],
    sections: [
      section("profile_and_onboarding", () => {
        const base =
          "Profile tools: if the user asks to change your name, call `set_bot_name`. If they send an image and ask to use it as your profile photo, call `set_bot_avatar`.";
        if (existsSync(markerPath)) return base;
        return [
          base,
          "",
          "Initial setup tour (onboarding not completed yet):",
          "- On the user's first message (or if they ask for setup/tour), briefly greet them and call `ask_user` with a 4-question batch (`questions` array, 1/4 to 4/4):",
          "  1. Preferred language (Catalan, Spanish, English, allowFreeText: true)",
          "  2. Preferred style/tone (Short & direct, Warm & casual, Detailed, allowFreeText: true)",
          "  3. What should I call you, and want to rename me? (Keep Minai, Rename me, allowFreeText: true)",
          "  4. Timezone & daily check-in routine (Europe/Madrid - no routines, Europe/Madrid - daily check-in, Other, allowFreeText: true)",
          "- Once they submit the card, call `complete_onboarding` to save everything to SOUL.md and MEMORY.md, then reply in their chosen language.",
        ].join("\n");
      }),
    ],
  });

  return {
    name: "profile",
    extension,
    policies: {
      set_bot_name: {
        risk: "confirm",
        approvalTitle: "Change bot name",
        formatApproval: (args) => ({
          prompt: `Rename bot to "${String(args.name ?? "")}"?`,
          details: `New Delta Chat display name: ${String(args.name ?? "")}`,
        }),
      },
      set_bot_avatar: {
        risk: "confirm",
        approvalTitle: "Change profile photo",
        formatApproval: (args) => ({
          prompt: "Use your attached image as the bot's new profile photo?",
          details: args.note ? String(args.note) : "Updates Delta Chat selfavatar from your latest attached image",
        }),
      },
      complete_onboarding: {
        risk: "read",
      },
    },
  };
}
