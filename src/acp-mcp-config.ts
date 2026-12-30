import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AcpHttpHeader, AcpMcpServerConfig } from "./acp-client.ts";
import { isSymlinkPath } from "./modules/identity.ts";

interface RawMcpServerEntry {
  readonly type?: string;
  readonly transport?: string;
  readonly disabled?: boolean;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
}

const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function expandEnvString(raw: string, env: Readonly<Record<string, string | undefined>>): string {
  return raw.replace(ENV_VAR_RE, (_m, key: string) => env[key] ?? "");
}

function toHeaderPairs(
  record: Record<string, string> | undefined,
  env: Readonly<Record<string, string | undefined>>,
): AcpHttpHeader[] | undefined {
  if (!record || typeof record !== "object") return undefined;
  const entries = Object.entries(record)
    .filter(([, v]) => typeof v === "string")
    .map(([name, value]) => ({ name, value: expandEnvString(value, env) }));
  return entries.length > 0 ? entries : undefined;
}

/**
 * Loads external MCP servers from `<workspaceDir>/mcp.json` (or `configPath`) and converts
 * them into ACP `mcpServers` entries so `agy acp` connects to them natively.
 */
export function loadWorkspaceMcpServers(
  workspaceDir: string,
  opts?: {
    readonly configPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly excludeNames?: ReadonlySet<string>;
  },
): AcpMcpServerConfig[] {
  const filePath = opts?.configPath ?? join(workspaceDir, "mcp.json");
  if (!existsSync(filePath) || isSymlinkPath(filePath)) return [];

  const env = opts?.env ?? process.env;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return [];
  }

  const rawMap =
    (parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : undefined) ??
    (parsed.servers && typeof parsed.servers === "object" ? parsed.servers : undefined);
  if (!rawMap) return [];

  const out: AcpMcpServerConfig[] = [];
  for (const [name, value] of Object.entries(rawMap as Record<string, RawMcpServerEntry>)) {
    if (!name || opts?.excludeNames?.has(name)) continue;
    if (!value || typeof value !== "object" || value.disabled === true) continue;

    const kind = (value.type ?? value.transport ?? (value.url ? "http" : "stdio")).toLowerCase();
    if (kind === "http" || kind === "streamable-http" || kind === "sse") {
      if (typeof value.url !== "string" || !value.url.trim()) continue;
      const headers = toHeaderPairs(value.headers, env);
      out.push({
        name,
        type: "http",
        url: expandEnvString(value.url.trim(), env),
        ...(headers ? { headers } : {}),
      });
      continue;
    }

    if (typeof value.command === "string" && value.command.trim()) {
      const args = Array.isArray(value.args)
        ? value.args.filter((a): a is string => typeof a === "string").map((a) => expandEnvString(a, env))
        : undefined;
      const serverEnv = toHeaderPairs(value.env, env);
      out.push({
        name,
        command: expandEnvString(value.command.trim(), env),
        ...(args && args.length > 0 ? { args } : {}),
        ...(serverEnv ? { env: serverEnv } : {}),
      });
    }
  }

  return out;
}
