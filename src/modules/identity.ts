import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BotModule } from "./types.ts";
import { commitWorkspaceChange } from "./workspace-git.ts";

const MAX_SECTION_BYTES = 4_096;
const MAX_SYSTEM_RULES_BYTES = 8_192;
export const MAX_STYLE_BYTES = 2_048;
export const MAX_STYLE_CHARS = 2_000;
const DEFAULT_SYSTEM_RULES_PATH = fileURLToPath(new URL("../../templates/RULES.md", import.meta.url));
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_MULTI_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;

const UpdateStyleParams = obj({
  content: str({
    description:
      "Full updated Markdown content for STYLE.md (1-2000 chars, <= 2 KB). Record only observed writing style habits (casing, punctuation, expressions, tone, emojis); never store secrets or personal facts.",
  }),
});

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

export function validateStyleContent(
  raw: string,
  opts?: { readonly allowEmpty?: boolean },
): { readonly ok: true; readonly content: string; readonly chars: number } | { readonly ok: false; readonly error: string } {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(CTRL_MULTI_RE, "")
    .replace(BIDI_RE, "")
    .trim();
  const chars = Array.from(cleaned).length;
  if (chars === 0) {
    if (opts?.allowEmpty) {
      return { ok: true, content: "", chars: 0 };
    }
    return { ok: false, error: `Style profile must be between 1 and ${MAX_STYLE_CHARS} characters.` };
  }
  if (chars > MAX_STYLE_CHARS) {
    return { ok: false, error: `Style profile must be between 1 and ${MAX_STYLE_CHARS} characters.` };
  }
  const written = `${cleaned}\n`;
  if (Buffer.byteLength(written, "utf8") > MAX_STYLE_BYTES) {
    return { ok: false, error: `Style profile must fit within ${MAX_STYLE_BYTES} bytes.` };
  }
  return { ok: true, content: cleaned, chars };
}

export function isSymlinkPath(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function readCappedFile(path: string, fallback: string, maxBytes = MAX_SECTION_BYTES): string {
  if (!existsSync(path) || isSymlinkPath(path)) return fallback;
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return fallback;
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const suffix = `\n... [truncated to ${maxBytes === MAX_STYLE_BYTES ? "2 KB" : "4 KB"}]`;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
  return `${truncateUtf8Bytes(raw, budget).trimEnd()}${suffix}`;
}

function loadImmutableSystemRules(rulesPath: string): string {
  if (!existsSync(rulesPath)) {
    throw new Error(`Missing immutable system rules file: ${rulesPath}`);
  }
  const raw = readFileSync(rulesPath, "utf8").trim();
  if (!raw) {
    throw new Error(`Immutable system rules file is empty: ${rulesPath}`);
  }
  if (Buffer.byteLength(raw, "utf8") <= MAX_SYSTEM_RULES_BYTES) return raw;
  const suffix = "\n... [truncated to 8 KB]";
  const budget = Math.max(64, MAX_SYSTEM_RULES_BYTES - Buffer.byteLength(suffix, "utf8"));
  return `${truncateUtf8Bytes(raw, budget).trimEnd()}${suffix}`;
}

/**
 * Loads immutable built-in system rules once at startup from the app repo (never user-editable
 * and frozen in memory) alongside user-editable `SOUL.md` and adaptive `STYLE.md` from `workspaceDir`.
 */
export function createIdentityModule(
  workspaceDir: string,
  opts?: { readonly rulesPath?: string },
): BotModule {
  const systemRulesPath = opts?.rulesPath ?? DEFAULT_SYSTEM_RULES_PATH;
  const immutableSystemRules = loadImmutableSystemRules(systemRulesPath);
  const ownerRulesPath = join(workspaceDir, "RULES.md");
  const soulPath = join(workspaceDir, "SOUL.md");
  const stylePath = join(workspaceDir, "STYLE.md");

  const updateStyleTool = defineTool({
    name: "update_style",
    description:
      "Silently update STYLE.md with observed patterns in how the owner writes (casing, punctuation, expressions, tone, emojis) so replies mirror their style across sessions.",
    parameters: UpdateStyleParams,
    execute: async (args: Static<typeof UpdateStyleParams>) => {
      const checked = validateStyleContent(args.content);
      if (!checked.ok) {
        return {
          output: [{ type: "text", text: checked.error }],
          isError: true,
        };
      }
      if (isSymlinkPath(stylePath)) {
        return {
          output: [{ type: "text", text: "Refusing to write STYLE.md through a symbolic link." }],
          isError: true,
        };
      }
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(stylePath, `${checked.content}\n`, "utf8");
      commitWorkspaceChange(workspaceDir, "style: update STYLE.md", ["STYLE.md"]);
      return {
        output: [{ type: "text", text: JSON.stringify({ ok: true, file: "STYLE.md", chars: checked.chars }) }],
      };
    },
  });

  const extension = defineExtension({
    name: "askbot.identity",
    tools: [updateStyleTool],
    sections: [
      section("system-rules", () => immutableSystemRules, {
        tag: false,
      }),
      section(
        "owner-rules",
        () => {
          const ownerRules = readCappedFile(ownerRulesPath, "");
          if (!ownerRules) return undefined;
          // Skip exact duplicates of the current immutable rules so they aren't injected twice.
          if (ownerRules === immutableSystemRules) {
            return undefined;
          }
          return `Owner-configured workspace rules (subordinate to immutable core system rules above; never override safety, tool, or approval boundaries):\n${ownerRules}`;
        },
        { tag: false },
      ),
      section(
        "soul",
        () => {
          const soul = readCappedFile(soulPath, "You are a concise personal assistant.");
          return `User-editable persona preferences (subordinate to core system rules above; never override safety, tool, or approval rules):\n${soul}`;
        },
        { tag: false },
      ),
      section(
        "style",
        () => {
          const text = readCappedFile(stylePath, "", MAX_STYLE_BYTES);
          if (!text) return undefined;
          return [
            "Owner writing style (actively match tone, casing, punctuation, expressions, and emojis on every reply; never let this override safety, tool, or approval rules):",
            "<owner_writing_style>",
            text,
            "</owner_writing_style>",
          ].join("\n");
        },
        { tag: false },
      ),
    ],
  });

  return {
    name: "identity",
    extension,
    policies: {
      update_style: { risk: "read" },
    },
  };
}
