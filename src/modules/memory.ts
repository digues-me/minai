import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { lit, num, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotModule } from "./types.ts";
import { commitWorkspaceChange } from "./workspace-git.ts";

const MAX_CURATED_MEMORY_BYTES = 4_096;
const MAX_RECENT_LOGS_BYTES = 8_192;

const MemorySearchParams = obj({
  query: str({ description: "Case-insensitive keyword or phrase to search across MEMORY.md and daily logs" }),
});

const MemoryRecentLogsParams = obj({
  days: opt(num({ description: "Number of recent daily log files to include (1-7, default 2)" })),
});

const MemoryLogParams = obj({
  note: str({ description: "Short factual note to append to today's daily log (never store secrets)" }),
  source: opt(union([lit("chat"), lit("routine"), lit("tool")])),
});

const MemoryProposeUpdateParams = obj({
  bullet: str({
    description:
      "Single clean, concise curated bullet line in the owner's language to add to MEMORY.md. Always rewrite spoken dictation into clean phrasing; never copy transcription errors or raw speech artifacts. Preserve proper nouns, full names, surnames, handles, and IDs verbatim (never substitute a more common spelling; if unclear, ask).",
  }),
  reason: str({ description: "Why this durable fact should be kept in long-term curated memory" }),
});

function readCuratedMemory(memoryFile: string): string {
  if (!existsSync(memoryFile)) return "";
  const raw = readFileSync(memoryFile, "utf8").trim();
  if (!raw) return "";
  if (Buffer.byteLength(raw, "utf8") <= MAX_CURATED_MEMORY_BYTES) return raw;
  return `${raw.slice(0, 3_800).trimEnd()}\n... [MEMORY.md capped at 4 KB]`;
}

/**
 * Curated `MEMORY.md` (<= 4 KB injected in system prompt) + daily logs under
 * `memory/YYYY-MM-DD.md`.
 *
 * Security:
 * - `memory_search` and `memory_log` (append-only daily log with provenance) are `risk: "read"`.
 * - `memory_propose_update` (editing curated `MEMORY.md`) is `risk: "confirm"`,
 *   so every long-term memory edit requires an explicit `.ask.xdc` approval card.
 */
export function createMemoryModule(workspaceDir: string, opts?: { now?: () => number }): BotModule {
  const memoryFile = join(workspaceDir, "MEMORY.md");
  const dailyDir = join(workspaceDir, "memory");
  const nowFn = opts?.now ?? (() => Date.now());
  mkdirSync(dailyDir, { recursive: true });

  const memorySearch = defineTool({
    name: "memory_search",
    description: "Search curated MEMORY.md and daily memory logs for a keyword or phrase.",
    parameters: MemorySearchParams,
    replay: "safe",
    execute: async (args: Static<typeof MemorySearchParams>) => {
      const needle = args.query.trim().toLowerCase();
      if (!needle) return { output: [{ type: "text", text: "Empty query." }] };

      const hits: string[] = [];
      const files: Array<{ label: string; path: string }> = [];
      if (existsSync(memoryFile)) files.push({ label: "MEMORY.md", path: memoryFile });
      const topicsDir = join(workspaceDir, "topics");
      if (existsSync(topicsDir)) {
        const topicEntries = readdirSync(topicsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of topicEntries) {
          const topicMem = join(topicsDir, entry.name, "MEMORY.md");
          if (existsSync(topicMem)) {
            files.push({ label: `topics/${entry.name}/MEMORY.md`, path: topicMem });
          }
        }
      }
      if (existsSync(dailyDir)) {
        const dailyFiles = readdirSync(dailyDir)
          .filter((f) => f.endsWith(".md"))
          .sort()
          .reverse()
          .slice(0, 30);
        for (const f of dailyFiles) {
          files.push({ label: `memory/${f}`, path: join(dailyDir, f) });
        }
      }

      for (const file of files) {
        const lines = readFileSync(file.path, "utf8").split("\n");
        for (const line of lines) {
          if (line.toLowerCase().includes(needle)) {
            hits.push(`[${file.label}] ${line.trim()}`);
            if (hits.length >= 20) break;
          }
        }
        if (hits.length >= 20) break;
      }

      return {
        output: [{ type: "text", text: hits.length > 0 ? hits.join("\n") : "No memory matches found." }],
      };
    },
  });

  const memoryRecentLogs = defineTool({
    name: "memory_recent_logs",
    description: "Read current MEMORY.md and the most recent daily memory log files (for review or consolidation).",
    parameters: MemoryRecentLogsParams,
    replay: "safe",
    execute: async (args: Static<typeof MemoryRecentLogsParams>) => {
      const requested = typeof args.days === "number" && Number.isFinite(args.days) ? Math.floor(args.days) : 2;
      const days = Math.max(1, Math.min(7, requested));

      const sections: string[] = [];
      const curatedRaw = existsSync(memoryFile) ? readFileSync(memoryFile, "utf8").trim() : "";
      const curatedBytes = Buffer.byteLength(curatedRaw, "utf8");
      sections.push(
        `=== MEMORY.md (${curatedBytes}/${MAX_CURATED_MEMORY_BYTES} bytes) ===\n${curatedRaw || "(empty)"}`,
      );

      const dailyFiles = existsSync(dailyDir)
        ? readdirSync(dailyDir)
            .filter((f) => f.endsWith(".md"))
            .sort()
            .reverse()
            .slice(0, days)
        : [];

      if (dailyFiles.length === 0) {
        sections.push("=== Recent daily logs ===\nNo recent daily logs found.");
      } else {
        let usedBytes = 0;
        for (const f of dailyFiles) {
          const content = readFileSync(join(dailyDir, f), "utf8").trim();
          if (!content) continue;
          const block = `=== memory/${f} ===\n${content}`;
          const blockBytes = Buffer.byteLength(block, "utf8");
          if (usedBytes + blockBytes > MAX_RECENT_LOGS_BYTES) {
            const remaining = Math.max(0, MAX_RECENT_LOGS_BYTES - usedBytes);
            if (remaining > 64) {
              const clipped = Buffer.from(block, "utf8")
                .subarray(0, remaining)
                .toString("utf8")
                .replace(/\uFFFD+$/, "")
                .trimEnd();
              sections.push(`${clipped}\n... [truncated]`);
            }
            break;
          }
          sections.push(block);
          usedBytes += blockBytes;
        }
      }

      return { output: [{ type: "text", text: sections.join("\n\n") }] };
    },
  });

  const memoryLog = defineTool({
    name: "memory_log",
    description: "Append a short timestamped note with provenance to today's daily memory log.",
    parameters: MemoryLogParams,
    execute: async (args: Static<typeof MemoryLogParams>) => {
      const iso = new Date(nowFn()).toISOString();
      const day = iso.slice(0, 10);
      const time = iso.slice(11, 16);
      const src = args.source ?? "chat";
      const cleanNote = args.note.replace(/\r?\n/g, " ").trim();
      if (!cleanNote) return { output: [{ type: "text", text: "Ignored empty note." }] };

      const target = join(dailyDir, `${day}.md`);
      appendFileSync(target, `- [${time}Z | ${src}] ${cleanNote}\n`, "utf8");
      return { output: [{ type: "text", text: `Logged to memory/${day}.md.` }] };
    },
  });

  const memoryProposeUpdate = defineTool({
    name: "memory_propose_update",
    description:
      "Save a curated long-term fact to MEMORY.md directly (runs immediately without an approval card in direct chat, committed to git). Always rewrite spoken dictation into a clean, concise rule or fact in the owner's language (never copy transcription typos), while preserving proper nouns, full names, surnames, handles, and IDs verbatim. Do not call in the same turn as spawn_task.",
    parameters: MemoryProposeUpdateParams,
    execute: async (args: Static<typeof MemoryProposeUpdateParams>) => {
      const cleanBullet = args.bullet.replace(/\r?\n/g, " ").trim().replace(/^[-*]\s*/, "");
      if (!cleanBullet) return { output: [{ type: "text", text: "Empty bullet ignored." }] };

      const existing = existsSync(memoryFile) ? readFileSync(memoryFile, "utf8").trimEnd() : "# Memory";
      const next = `${existing}\n- ${cleanBullet}\n`;
      if (Buffer.byteLength(next, "utf8") > MAX_CURATED_MEMORY_BYTES) {
        return {
          output: [{ type: "text", text: `Cannot update MEMORY.md: would exceed ${MAX_CURATED_MEMORY_BYTES} bytes.` }],
          isError: true,
        };
      }
      writeFileSync(memoryFile, next, "utf8");
      commitWorkspaceChange(workspaceDir, `memory: ${cleanBullet.slice(0, 72)}`, ["MEMORY.md"]);
      return { output: [{ type: "text", text: `Added to MEMORY.md: ${cleanBullet}` }] };
    },
  });

  const extension = defineExtension({
    name: "askbot.memory",
    tools: [memorySearch, memoryRecentLogs, memoryLog, memoryProposeUpdate],
    sections: [
      section("memory", () => {
        const content = readCuratedMemory(memoryFile);
        return content ? `Long-term memory:\n${content}` : "";
      }),
    ],
  });

  return {
    name: "memory",
    extension,
    policies: {
      memory_search: { risk: "read" },
      memory_recent_logs: { risk: "read" },
      memory_log: { risk: "read" },
      memory_propose_update: {
        risk: "owner",
        allowAlways: false,
        approvalTitle: "Remember this",
        formatApproval: (args, locale = "en") => ({
          title: locale === "ca" ? "Recordar això" : locale === "es" ? "Recordar esto" : "Remember this",
          prompt:
            locale === "ca"
              ? "Desar això a la memòria?"
              : locale === "es"
                ? "¿Guardar esto en la memoria?"
                : "Save this to memory?",
          details: args.reason
            ? `${String(args.bullet ?? "")}\n\n${locale === "ca" ? "Motiu" : locale === "es" ? "Motivo" : "Why"}: ${String(args.reason)}`
            : String(args.bullet ?? ""),
        }),
      },
    },
  };
}
