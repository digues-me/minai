import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BotModule } from "./types.ts";

interface DiscoveredSkill {
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

const SkillReadParams = obj({
  name: str({ description: "Skill name from the available skills list" }),
});

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: fallbackName, description: "Custom installed skill" };
  const fm = match[1]!;
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch?.[1]?.trim().replace(/^["']|["']$/g, "") || fallbackName,
    description: descMatch?.[1]?.trim().replace(/^["']|["']$/g, "") || "Custom installed skill",
  };
}

function discoverSkills(skillsDirs: readonly string[]): DiscoveredSkill[] {
  const byName = new Map<string, DiscoveredSkill>();
  for (const dir of skillsDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(dir, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const raw = readFileSync(skillPath, "utf8");
      const meta = parseSkillFrontmatter(raw, entry.name);
      byName.set(meta.name, { ...meta, path: skillPath });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Auto-discovers user-installed `skills/<name>/SKILL.md` folders.
 * Injects only a compact index into the system prompt and loads full skill
 * instructions on demand via `skill_read` so the prompt stays small.
 */
export function createSkillsModule(skillsDirs: readonly string[]): BotModule {
  const skillRead = defineTool({
    name: "skill_read",
    description: "Load the full SKILL.md instructions for an installed skill by name.",
    parameters: SkillReadParams,
    replay: "safe",
    execute: async (args: Static<typeof SkillReadParams>) => {
      const requested = basename(args.name.trim());
      const skills = discoverSkills(skillsDirs);
      const found = skills.find((s) => s.name === requested);
      if (!found) {
        return {
          output: [{ type: "text", text: `Skill "${requested}" not found.` }],
          isError: true,
        };
      }
      const content = readFileSync(found.path, "utf8");
      return { output: [{ type: "text", text: content.slice(0, 8_000) }] };
    },
  });

  const extension = defineExtension({
    name: "askbot.skills",
    tools: [skillRead],
    sections: [
      section("skills", () => {
        const skills = discoverSkills(skillsDirs);
        if (skills.length === 0) return "";
        const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
        return `Installed skills (call skill_read when relevant):\n${lines.join("\n")}`;
      }),
    ],
  });

  return {
    name: "skills",
    extension,
    policies: {
      skill_read: { risk: "read" },
    },
  };
}
