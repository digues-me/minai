import { obj, str, type Static } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BotLocale } from "./i18n.ts";

export type ToolRisk = "read" | "owner" | "confirm";

export interface ToolPolicyMeta {
  readonly risk: ToolRisk;
  readonly resolveRisk?: (args: Record<string, unknown>) => ToolRisk;
  readonly approvalTitle?: string;
  /**
   * Whether the owner can grant permanent "Always allow" for this tool from an
   * approval card (default true). Set to false for security-critical tools that
   * modify bot rules, soul, or MCP server configs.
   */
  readonly allowAlways?: boolean;
  /**
   * Optional custom scope key for permanent "Always allow" grants (e.g.
   * `mcp:<server>:<tool>`). Returning null disables "Always allow" for this call.
   */
  readonly approvalScope?: (args: Record<string, unknown>) => {
    key: string;
    label: string;
  } | null;
  readonly formatApproval?: (
    args: Record<string, unknown>,
    locale?: BotLocale,
  ) => {
    title?: string;
    prompt: string;
    details: string;
  };
}

export interface RegisteredBotTool {
  readonly tool: ToolRegistration;
  readonly policy: ToolPolicyMeta;
}

function safeNotePath(notesDir: string, rawName: string): string {
  const cleaned = basename(rawName).replace(/[^A-Za-z0-9._-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("Invalid note name");
  }
  return join(notesDir, cleaned.endsWith(".txt") ? cleaned : `${cleaned}.txt`);
}

const ReadNoteParams = obj({
  name: str({ description: "Short note filename (letters, numbers, dash, underscore)" }),
});

const SaveNoteParams = obj({
  name: str({ description: "Short note filename (letters, numbers, dash, underscore)" }),
  content: str({ description: "Plain text content to write into the note" }),
});

/**
 * Default scoped example tools:
 * - `read_note` (risk: "read") runs immediately without an approval card
 * - `save_note` (risk: "confirm") parks in `beforeTool` until the user approves the `.ask.xdc` card
 *
 * No generic shell or arbitrary filesystem tool is included in the starter.
 */
export function createExampleTools(
  notesDir: string,
  opts?: { saveNoteRisk?: ToolRisk },
): RegisteredBotTool[] {
  mkdirSync(notesDir, { recursive: true });
  const saveNoteRisk: ToolRisk = opts?.saveNoteRisk ?? "confirm";

  const readNote = defineTool({
    name: "read_note",
    description: "Read a saved plain-text note from the bot notes folder.",
    parameters: ReadNoteParams,
    replay: "safe",
    execute: async (args: Static<typeof ReadNoteParams>) => {
      const path = safeNotePath(notesDir, args.name);
      try {
        const text = readFileSync(path, "utf8");
        return { output: [{ type: "text", text }] };
      } catch {
        return { output: [{ type: "text", text: `Note "${args.name}" not found.` }] };
      }
    },
  });

  const saveNote = defineTool({
    name: "save_note",
    description: "Create or overwrite a plain-text note in the bot notes folder.",
    parameters: SaveNoteParams,
    // Not marked replay: "safe" so a crash mid-write does not blindly repeat it.
    execute: async (args: Static<typeof SaveNoteParams>) => {
      const path = safeNotePath(notesDir, args.name);
      writeFileSync(path, args.content, "utf8");
      return {
        output: [{ type: "text", text: `Saved note "${args.name}" (${args.content.length} chars).` }],
      };
    },
  });

  return [
    {
      tool: readNote,
      policy: { risk: "read" },
    },
    {
      tool: saveNote,
      policy: {
        risk: saveNoteRisk,
        approvalTitle: "Save note",
        formatApproval: (args) => ({
          prompt: `Save note "${String(args.name ?? "")}"?`,
          details: String(args.content ?? ""),
        }),
      },
    },
  ];
}
