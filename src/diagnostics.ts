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
    `model: ${input.activeModel.provider}/${input.activeModel.modelId}`,
    `rules: ${rulesParts.join(" + ")}`,
    `style: ${styleBytes !== null ? `STYLE.md (${styleBytes} B, no-trailing-period: ${noTrailingPeriod ? "on" : "off"})` : "not set"}`,
    `memory: ${memoryBytes !== null ? `MEMORY.md (${memoryBytes} B)` : "not set"}`,
    `skills: ${skills.length > 0 ? skills.join(", ") : "none"}`,
    `active tasks: ${input.activeTasksCount}`,
  ];
  return lines.join("\n");
}
