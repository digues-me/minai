import { defineExtension, section } from "@earendil-works/pi-durable";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BotModule } from "./types.ts";

const MAX_SECTION_BYTES = 4_096;

function readCappedFile(path: string, fallback: string): string {
  if (!existsSync(path)) return fallback;
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return fallback;
  if (Buffer.byteLength(raw, "utf8") <= MAX_SECTION_BYTES) return raw;
  return `${raw.slice(0, 3_800).trimEnd()}\n... [truncated to 4 KB]`;
}

/**
 * Loads `SOUL.md` and `RULES.md` from the user workspace as static,
 * prompt-cacheable system prompt sections.
 */
export function createIdentityModule(workspaceDir: string): BotModule {
  const soulPath = join(workspaceDir, "SOUL.md");
  const rulesPath = join(workspaceDir, "RULES.md");

  const extension = defineExtension({
    name: "askbot.identity",
    sections: [
      section("soul", () => readCappedFile(soulPath, "You are a concise personal assistant."), {
        tag: false,
      }),
      section("rules", () => readCappedFile(rulesPath, "Be concise and direct."), {
        tag: false,
      }),
    ],
  });

  return {
    name: "identity",
    extension,
    policies: {},
  };
}
