import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WORKSPACE_GITIGNORE = `# Runtime state, secrets, and transient I/O
mcp.json
.t3-launches.json
.seeded-routines.json
.onboarded
inbox/
outbox/
host-drop/
*.tmp*
`;

const initializedDirs = new Set<string>();

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync(
      "git",
      ["-c", "user.name=Minai", "-c", "user.email=minai@local", "-c", "commit.gpgsign=false", ...args],
      { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, encoding: "utf8" },
    );
  } catch {
    return null;
  }
}

/**
 * Ensures `workspaceDir` is a local git repository so automatic edits to
 * MEMORY.md, STYLE.md, SOUL.md, and routines stay versioned and reversible.
 */
export function ensureWorkspaceGitRepo(workspaceDir: string): boolean {
  if (initializedDirs.has(workspaceDir)) return true;
  if (!existsSync(workspaceDir)) return false;

  const gitDir = join(workspaceDir, ".git");
  if (!existsSync(gitDir)) {
    if (runGit(workspaceDir, ["init", "-q"]) === null) return false;
  }

  const gitignorePath = join(workspaceDir, ".gitignore");
  if (!existsSync(gitignorePath)) {
    try {
      writeFileSync(gitignorePath, WORKSPACE_GITIGNORE, "utf8");
    } catch {
      return false;
    }
  }

  initializedDirs.add(workspaceDir);
  return true;
}

/**
 * Best-effort auto-commit of workspace document changes (never throws).
 * Returns true if a new commit was created.
 */
export function commitWorkspaceChange(workspaceDir: string, message: string, paths?: readonly string[]): boolean {
  if (!ensureWorkspaceGitRepo(workspaceDir)) return false;
  const targets =
    paths && paths.length > 0
      ? [...paths]
      : [".gitignore", "MEMORY.md", "STYLE.md", "SOUL.md", "RULES.md", "routines", "memory"];
  const existing = targets.filter((p) => existsSync(join(workspaceDir, p)));
  if (existing.length === 0) return false;

  runGit(workspaceDir, ["add", "--", ...existing]);
  const status = runGit(workspaceDir, ["status", "--porcelain", "--", ...existing]);
  if (!status || status.trim().length === 0) return false;

  const cleanMsg = message.replace(/[\r\n]+/g, " ").trim().slice(0, 120) || "workspace update";
  return runGit(workspaceDir, ["commit", "-q", "-m", cleanMsg, "--", ...existing]) !== null;
}
