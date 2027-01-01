import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stylePrefersNoTrailingPeriods } from "./typography.ts";

export interface DeployedCommitInfo {
  readonly commit: string;
  readonly fullCommit?: string;
  readonly branch?: string;
  readonly deployedAt?: string;
}

export interface BotDiagnosticsInput {
  readonly appRootDir?: string;
  readonly workspaceDir?: string;
  readonly activeModel: { readonly provider: string; readonly modelId: string };
  readonly activeTasksCount: number;
  readonly hasIdentityModule: boolean;
  readonly topicName?: string;
  readonly topicSlug?: string;
}

const DEFAULT_APP_ROOT = fileURLToPath(new URL("..", import.meta.url));

export function readDeployedCommit(appRootDir = DEFAULT_APP_ROOT): DeployedCommitInfo | null {
  const path = join(appRootDir, ".deployed-commit");
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw.commit !== "string" || !raw.commit.trim()) return null;
    return {
      commit: raw.commit.trim(),
      ...(typeof raw.fullCommit === "string" && raw.fullCommit.trim() ? { fullCommit: raw.fullCommit.trim() } : {}),
      ...(typeof raw.branch === "string" && raw.branch.trim() ? { branch: raw.branch.trim() } : {}),
      ...(typeof raw.deployedAt === "string" && raw.deployedAt.trim() ? { deployedAt: raw.deployedAt.trim() } : {}),
    };
  } catch {
    return null;
  }
}

function fileBytes(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

function listInstalledSkills(workspaceDir?: string): string[] {
  if (!workspaceDir) return [];
  const skillsDir = join(workspaceDir, "skills");
  if (!existsSync(skillsDir)) return [];
  try {
    return readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export function formatBotDiagnostics(input: BotDiagnosticsInput): string {
  const appRoot = input.appRootDir ?? DEFAULT_APP_ROOT;
  const deployed = readDeployedCommit(appRoot);
  const commitLine = deployed
    ? `${deployed.commit}${deployed.branch ? ` (${deployed.branch})` : ""}${deployed.deployedAt ? `, ${deployed.deployedAt}` : ""}`
    : "untracked (deploy via scripts/deploy-vm.sh)";

  const ownerRulesBytes = input.workspaceDir ? fileBytes(join(input.workspaceDir, "RULES.md")) : null;
  const styleBytes = input.workspaceDir ? fileBytes(join(input.workspaceDir, "STYLE.md")) : null;
  const memoryBytes = input.workspaceDir ? fileBytes(join(input.workspaceDir, "MEMORY.md")) : null;
  const noTrailingPeriod = stylePrefersNoTrailingPeriods(input.workspaceDir);
  const skills = listInstalledSkills(input.workspaceDir);

  const rulesParts: string[] = [];
  if (input.hasIdentityModule) {
    rulesParts.push("system-rules (templates/RULES.md)");
    if (ownerRulesBytes !== null) rulesParts.push(`owner-rules (${ownerRulesBytes} B)`);
  } else {
    rulesParts.push("rules.md");
  }

  const lines = [
    `commit: ${commitLine}`,
    ...(input.topicName ? [`topic: ${input.topicName}${input.topicSlug ? ` (${input.topicSlug})` : ""}`] : []),
    `model: ${input.activeModel.provider}/${input.activeModel.modelId}`,
    `rules: ${rulesParts.join(" + ")}`,
    `style: ${styleBytes !== null ? `STYLE.md (${styleBytes} B, no-trailing-period: ${noTrailingPeriod ? "on" : "off"})` : "not set"}`,
    `memory: ${memoryBytes !== null ? `MEMORY.md (${memoryBytes} B)` : "not set"}`,
    `skills: ${skills.length > 0 ? skills.join(", ") : "none"}`,
    `active tasks: ${input.activeTasksCount}`,
  ];
  return lines.join("\n");
}

const ANTI_BOT_OUTPUT_RE = /captcha|robot check|enablejs|<title>\s*&nbsp;|access denied|attention required|verify you are human/i;

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join(" ");
}

function clampSingleLine(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Summarizes the tool execution trace of a background task conversation so the
 * main interactive chat can see what tools actually ran, if none ran, or what
 * concrete technical errors/blockers happened (internal context only).
 */
export function summarizeBackgroundTaskDiagnostics(messages: readonly unknown[]): string {
  const toolCounts = new Map<string, number>();
  let totalCalls = 0;
  const errors: string[] = [];
  let emptyOrBlockedCount = 0;

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const role = msg.role;

    if (role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type !== "toolCall" || typeof p.name !== "string") continue;
        totalCalls += 1;
        let label = p.name;
        if (p.name === "mcp_call" && p.arguments && typeof p.arguments === "object") {
          const args = p.arguments as Record<string, unknown>;
          const server = typeof args.server === "string" ? args.server : "";
          const tool = typeof args.tool === "string" ? args.tool : "";
          if (server && tool) label = `mcp:${server}/${tool}`;
          else if (server) label = `mcp:${server}`;
        }
        toolCounts.set(label, (toolCounts.get(label) ?? 0) + 1);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const text = extractToolResultText(msg.content).trim();
      if (msg.isError === true) {
        if (errors.length < 3) {
          errors.push(`${toolName}: ${clampSingleLine(text || "error", 90)}`);
        }
      } else if (text.length === 0 || ANTI_BOT_OUTPUT_RE.test(text)) {
        emptyOrBlockedCount += 1;
      }
    }
  }

  if (totalCalls === 0) {
    return "tools=0 (no tools executed)";
  }

  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count]) => `${name}:${count}`)
    .join(", ");

  const parts = [`tools=${totalCalls} (${topTools})`];
  if (errors.length > 0) {
    parts.push(`errors=${errors.length} (${errors.join("; ")})`);
  }
  if (emptyOrBlockedCount > 0) {
    parts.push(`empty_or_blocked=${emptyOrBlockedCount}`);
  }
  return clampSingleLine(parts.join("; "), 360);
}

/**
 * Extracts a compact summary of files/images successfully delivered via `send_file`
 * inside a background task, so the main interactive chat retains context even when
 * the task finishes with `NO_REPLY`.
 */
export function summarizeBackgroundTaskDeliveredMedia(messages: readonly unknown[]): string | undefined {
  const callsById = new Map<string, { caption?: string; filename?: string }>();
  const pendingQueue: Array<{ caption?: string; filename?: string }> = [];
  const delivered: string[] = [];

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type !== "toolCall" || p.name !== "send_file") continue;
        const args = (p.arguments && typeof p.arguments === "object" ? p.arguments : {}) as Record<string, unknown>;
        const meta = {
          caption: typeof args.caption === "string" && args.caption.trim() ? args.caption.trim() : undefined,
          filename: typeof args.filename === "string" && args.filename.trim() ? args.filename.trim() : undefined,
        };
        if (typeof p.id === "string" && p.id) {
          callsById.set(p.id, meta);
        } else {
          pendingQueue.push(meta);
        }
      }
      continue;
    }

    if (msg.role === "toolResult" && msg.toolName === "send_file") {
      const id = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : undefined;
      const meta = id ? callsById.get(id) : pendingQueue.shift();
      if (msg.isError === true) continue;

      let resultFilename: string | undefined;
      const text = extractToolResultText(msg.content).trim();
      if (text) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (typeof parsed.filename === "string" && parsed.filename.trim()) {
            resultFilename = parsed.filename.trim();
          }
        } catch {
          // ignore non-JSON tool result text
        }
      }

      const label = meta?.caption
        ? clampSingleLine(meta.caption, 280)
        : (resultFilename ?? meta?.filename ?? "attachment");
      delivered.push(label);
    }
  }

  if (delivered.length === 0) return undefined;
  const header = delivered.length === 1 ? "Sent 1 attachment:" : `Sent ${delivered.length} attachments:`;
  const lines = [header, ...delivered.slice(0, 6).map((item) => `- ${item}`)];
  if (delivered.length > 6) {
    lines.push(`- (+${delivered.length - 6} more)`);
  }
  const joined = lines.join("\n");
  return joined.length <= 1_200 ? joined : `${joined.slice(0, 1_199).trimEnd()}…`;
}
