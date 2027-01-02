import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import {
  limitMcpContent,
  McpClient,
  McpConnectionClosedError,
  McpSessionExpiredError,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  validateMcpServerConfig,
  type McpHttpServerConfig,
  type McpServerConfigResult,
  type McpStdioServerConfig,
  type McpTransport,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import { arr, bool, lit, map, num, obj, opt, str, union, unknown, type Static } from "@earendil-works/pi-schema";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SecretManager } from "../secrets.ts";
import { MAX_APPROVAL_KEY_LEN } from "../approvals.ts";
import { formatApprovalArgs } from "../ask.ts";
import { friendlyServiceName, humanizeIdentifier, humanizeServiceAction } from "../i18n.ts";
import { detectSupportedImageMimeType, MAX_INCOMING_MEDIA_BYTES, pruneInboxDir } from "../media.ts";
import type { ToolRisk } from "../tools.ts";
import { T3Settlement, settlementTool } from "./t3-settlement.ts";
import type { BotModule } from "./types.ts";

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SAFE_PROMPT_TOOL_NAME_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DEFAULT_ALLOWED_ENV_PREFIXES = ["MCP_"] as const;
const STDIO_BASELINE_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TMPDIR"] as const;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const SECRET_FLAG_RE = /^--?(api[-_]?key|token|secret|password|passwd|auth|bearer|key)$/i;

export interface McpServerPolicy {
  readonly defaultRisk: ToolRisk;
  readonly readTools: readonly string[];
  readonly confirmTools: readonly string[];
  readonly trustReadOnlyHint: boolean;
}

export type StoredMcpServerEntry = Record<string, unknown>;

export interface McpConfigFile {
  readonly mcpServers: Record<string, StoredMcpServerEntry>;
}

export interface McpModuleOptions {
  /** Override path to mcp.json (defaults to `<workspaceDir>/mcp.json`). */
  readonly configPath?: string;
  /** Override environment map used for `${VAR}` interpolation (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Allowed prefixes for `${VAR}` interpolation in MCP server configs.
   * Defaults to `["MCP_"]` so bot secrets like `AI_API_KEY` or `DC_ACCOUNT_URI`
   * can never be referenced or exfiltrated via MCP config.
   */
  readonly allowedEnvPrefixes?: readonly string[];
  /** Optional transport factory for testing or custom networking. */
  readonly createTransport?: (name: string, resolved: ResolvedMcpServerConfig) => McpTransport;
  /** Client implementation name/version reported during MCP handshake. */
  readonly clientName?: string;
  readonly clientVersion?: string;
  /** Whether to connect enabled servers automatically on module start (default: true). */
  readonly connectOnStart?: boolean;
  /** Optional in-process SecretManager for resolving `{{secret:name.field}}` in MCP env/headers. */
  readonly secrets?: SecretManager;
}

export type ResolvedMcpServerConfig =
  | { readonly kind: "stdio"; readonly config: McpStdioServerConfig }
  | { readonly kind: "http"; readonly config: McpHttpServerConfig };

interface ManagedServer {
  name: string;
  raw: StoredMcpServerEntry;
  validated?: ResolvedMcpServerConfig;
  policy: McpServerPolicy;
  enabled: boolean;
  status: "disconnected" | "connecting" | "connected" | "disabled" | "error";
  error?: string;
  client?: McpClient;
  connecting?: Promise<McpClient>;
  generation: number;
  tools: McpTool[];
}

function isAllowedEnvVar(varName: string, allowedPrefixes: readonly string[]): boolean {
  return allowedPrefixes.some((prefix) => varName.startsWith(prefix));
}

function interpolateString(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  allowedPrefixes: readonly string[],
): string {
  return value.replace(ENV_PLACEHOLDER_RE, (_match, varName: string) => {
    if (!isAllowedEnvVar(varName, allowedPrefixes)) {
      throw new Error(
        `Environment variable "${varName}" is not allowed in MCP config (allowed prefixes: ${allowedPrefixes.join(", ")})`,
      );
    }
    const resolved = env[varName];
    if (resolved === undefined || resolved === "") {
      throw new Error(`Missing environment variable "${varName}" referenced in MCP config`);
    }
    return resolved;
  });
}

async function interpolateRecordWithSecrets(
  record: Readonly<Record<string, string>> | undefined,
  env: Readonly<Record<string, string | undefined>>,
  allowedPrefixes: readonly string[],
  secrets: SecretManager | undefined,
  sinkHost?: string,
): Promise<Record<string, string> | undefined> {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    const envInterpolated = interpolateString(v, env, allowedPrefixes);
    out[k] = secrets
      ? await secrets.interpolateForSink(envInterpolated, { sink: "mcp", host: sinkHost })
      : envInterpolated;
  }
  return out;
}

async function resolveTransportConfig(
  validated: ResolvedMcpServerConfig,
  env: Readonly<Record<string, string | undefined>>,
  allowedPrefixes: readonly string[],
  secrets?: SecretManager,
): Promise<ResolvedMcpServerConfig> {
  if (validated.kind === "stdio") {
    const resolvedEnv = validated.config.env
      ? await interpolateRecordWithSecrets(validated.config.env, env, allowedPrefixes, secrets)
      : undefined;
    return {
      kind: "stdio",
      config: {
        ...validated.config,
        command: interpolateString(validated.config.command, env, allowedPrefixes),
        ...(validated.config.args
          ? {
              args: validated.config.args.map((a) =>
                interpolateString(a, env, allowedPrefixes),
              ),
            }
          : {}),
        ...(validated.config.cwd
          ? { cwd: interpolateString(validated.config.cwd, env, allowedPrefixes) }
          : {}),
        ...(resolvedEnv ? { env: resolvedEnv } : {}),
      },
    };
  }
  const url = interpolateString(validated.config.url, env, allowedPrefixes);
  const resolvedHeaders = validated.config.headers
    ? await interpolateRecordWithSecrets(validated.config.headers, env, allowedPrefixes, secrets, url)
    : undefined;
  return {
    kind: "http",
    config: {
      ...validated.config,
      url,
      ...(resolvedHeaders ? { headers: resolvedHeaders } : {}),
    },
  };
}

function buildMinimalStdioEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  serverEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of STDIO_BASELINE_ENV_KEYS) {
    const val = hostEnv[key];
    if (val !== undefined) out[key] = val;
  }
  if (serverEnv) {
    for (const [k, v] of Object.entries(serverEnv)) {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    if (parsed.search) {
      const redacted = new URLSearchParams();
      for (const [k, v] of parsed.searchParams.entries()) {
        redacted.append(k, ENV_PLACEHOLDER_RE.test(v) ? v : "<redacted>");
      }
      parsed.search = redacted.toString();
    }
    return parsed.toString();
  } catch {
    return rawUrl.split("?")[0] ?? rawUrl;
  }
}

function sanitizeArgsForDisplay(args: readonly string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push(ENV_PLACEHOLDER_RE.test(arg) ? arg : "<redacted>");
      redactNext = false;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (SECRET_FLAG_RE.test(flag) && !ENV_PLACEHOLDER_RE.test(val)) {
        out.push(`${flag}=<redacted>`);
        continue;
      }
    }
    if (SECRET_FLAG_RE.test(arg)) {
      out.push(arg);
      redactNext = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Formats a header/env value for approval cards: preserves `${VAR}` placeholders
 * verbatim so the owner sees every referenced env var, and masks literal values
 * so secrets are not echoed into chat transcripts.
 */
function formatValueForApprovalCard(value: string): string {
  const refs = [...value.matchAll(ENV_PLACEHOLDER_RE)].map((m) => m[0]);
  const stripped = value.replace(ENV_PLACEHOLDER_RE, "").trim();
  if (refs.length > 0 && (stripped === "" || /^(Bearer|Basic|Token)$/i.test(stripped))) {
    return value;
  }
  if (refs.length > 0) {
    return `<literal+refs: ${refs.join(", ")}>`;
  }
  return `<literal, ${Array.from(value).length} chars>`;
}

function parseServerPolicy(
  name: string,
  config: Record<string, unknown>,
): { ok: true; policy: McpServerPolicy } | { ok: false; error: string } {
  let defaultRisk: ToolRisk = "confirm";
  if (config.defaultRisk !== undefined) {
    if (
      config.defaultRisk !== "confirm" &&
      config.defaultRisk !== "read" &&
      config.defaultRisk !== "owner"
    ) {
      return { ok: false, error: `server "${name}": defaultRisk must be "confirm", "owner", or "read"` };
    }
    defaultRisk = config.defaultRisk;
  }

  let readTools: string[] = [];
  if (config.readTools !== undefined) {
    if (!Array.isArray(config.readTools) || !config.readTools.every((t) => typeof t === "string")) {
      return { ok: false, error: `server "${name}": readTools must be an array of strings` };
    }
    readTools = [...config.readTools];
  }

  let confirmTools: string[] = [];
  if (config.confirmTools !== undefined) {
    if (!Array.isArray(config.confirmTools) || !config.confirmTools.every((t) => typeof t === "string")) {
      return { ok: false, error: `server "${name}": confirmTools must be an array of strings` };
    }
    confirmTools = [...config.confirmTools];
  }

  let trustReadOnlyHint = false;
  if (config.trustReadOnlyHint !== undefined) {
    if (typeof config.trustReadOnlyHint !== "boolean") {
      return { ok: false, error: `server "${name}": trustReadOnlyHint must be a boolean` };
    }
    trustReadOnlyHint = config.trustReadOnlyHint;
  }

  return {
    ok: true,
    policy: {
      defaultRisk,
      readTools,
      confirmTools,
      trustReadOnlyHint,
    },
  };
}

export function validateStoredServerEntry(
  name: string,
  entry: unknown,
):
  | {
      ok: true;
      validated: ResolvedMcpServerConfig;
      policy: McpServerPolicy;
      enabled: boolean;
    }
  | { ok: false; error: string } {
  if (!SERVER_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid server name "${name}". Use 1-48 chars matching [A-Za-z0-9_-].`,
    };
  }
  const result: McpServerConfigResult = validateMcpServerConfig(name, entry);
  if (result.kind === "invalid") {
    return { ok: false, error: result.error };
  }
  const policyRes = parseServerPolicy(name, result.config);
  if (!policyRes.ok) {
    return policyRes;
  }
  const enabled = result.config.enabled !== false;
  const validated: ResolvedMcpServerConfig =
    result.kind === "stdio"
      ? { kind: "stdio", config: result.config }
      : { kind: "http", config: result.config };
  return { ok: true, validated, policy: policyRes.policy, enabled };
}

function readConfigFile(configPath: string): McpConfigFile {
  if (!existsSync(configPath)) {
    return { mcpServers: {} };
  }
  const raw = readFileSync(configPath, "utf8").trim();
  if (!raw) return { mcpServers: {} };
  const parsed = JSON.parse(raw) as unknown;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("mcpServers" in parsed) ||
    !parsed.mcpServers ||
    typeof parsed.mcpServers !== "object" ||
    Array.isArray(parsed.mcpServers)
  ) {
    throw new Error(`Invalid MCP config at ${configPath}: expected { "mcpServers": { ... } }`);
  }
  return {
    mcpServers: { ...(parsed.mcpServers as Record<string, StoredMcpServerEntry>) },
  };
}

function writeConfigFileAtomic(configPath: string, data: McpConfigFile): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, configPath);
}

function summarizeServerForOutput(server: ManagedServer): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: server.name,
    enabled: server.enabled,
    status: server.status,
    toolCount: server.tools.length,
    policy: server.policy,
  };
  if (server.error) base.error = server.error;
  if (server.validated?.kind === "stdio") {
    base.transport = "stdio";
    base.command = server.validated.config.command;
    if (server.validated.config.args?.length) {
      base.args = sanitizeArgsForDisplay(server.validated.config.args);
    }
    if (server.validated.config.cwd) base.cwd = server.validated.config.cwd;
    if (server.validated.config.env) base.envKeys = Object.keys(server.validated.config.env);
    if (server.validated.config.timeout !== undefined) {
      base.timeoutSec = server.validated.config.timeout;
    }
    if (server.validated.config.description) base.description = server.validated.config.description;
  } else if (server.validated?.kind === "http") {
    base.transport = "http";
    base.url = sanitizeUrlForDisplay(server.validated.config.url);
    if (server.validated.config.headers) {
      base.headerKeys = Object.keys(server.validated.config.headers);
    }
    if (server.validated.config.timeout !== undefined) {
      base.timeoutSec = server.validated.config.timeout;
    }
    if (server.validated.config.description) base.description = server.validated.config.description;
  }
  return base;
}

class McpManager {
  readonly #configPath: string;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #allowedEnvPrefixes: readonly string[];
  readonly #createTransport?: (name: string, resolved: ResolvedMcpServerConfig) => McpTransport;
  readonly #clientName: string;
  readonly #clientVersion: string;
  readonly #secrets?: SecretManager;
  readonly #servers = new Map<string, ManagedServer>();
  #closed = false;

  constructor(configPath: string, opts: McpModuleOptions) {
    this.#configPath = configPath;
    this.#env = opts.env ?? process.env;
    this.#allowedEnvPrefixes = opts.allowedEnvPrefixes ?? DEFAULT_ALLOWED_ENV_PREFIXES;
    this.#createTransport = opts.createTransport;
    this.#clientName = opts.clientName ?? "minai";
    this.#clientVersion = opts.clientVersion ?? "0.1.0";
    this.#secrets = opts.secrets;
    this.loadFromDiskSafe();
  }

  loadFromDisk(): void {
    const cfg = readConfigFile(this.#configPath);
    const nextNames = new Set(Object.keys(cfg.mcpServers));
    for (const existing of [...this.#servers.keys()]) {
      if (!nextNames.has(existing)) {
        const prev = this.#servers.get(existing);
        if (prev) {
          prev.generation += 1;
          if (prev.client) void prev.client.close().catch(() => {});
        }
        this.#servers.delete(existing);
      }
    }
    for (const [name, raw] of Object.entries(cfg.mcpServers)) {
      const existing = this.#servers.get(name);
      const check = validateStoredServerEntry(name, raw);
      if (!check.ok) {
        if (existing) {
          existing.generation += 1;
          if (existing.client) void existing.client.close().catch(() => {});
        }
        this.#servers.set(name, {
          name,
          raw,
          policy: {
            defaultRisk: "confirm",
            readTools: [],
            confirmTools: [],
            trustReadOnlyHint: false,
          },
          enabled: false,
          status: "error",
          error: check.error,
          generation: (existing?.generation ?? 0) + 1,
          tools: [],
        });
        continue;
      }
      const sameConfig =
        existing && JSON.stringify(existing.raw) === JSON.stringify(raw);
      if (sameConfig && existing) {
        existing.policy = check.policy;
        existing.enabled = check.enabled;
        continue;
      }
      if (existing) {
        existing.generation += 1;
        if (existing.client) void existing.client.close().catch(() => {});
      }
      this.#servers.set(name, {
        name,
        raw,
        validated: check.validated,
        policy: check.policy,
        enabled: check.enabled,
        status: check.enabled ? "disconnected" : "disabled",
        generation: (existing?.generation ?? 0) + 1,
        tools: [],
      });
    }
  }

  loadFromDiskSafe(): void {
    try {
      this.loadFromDisk();
    } catch (err) {
      console.error("[mcp] failed to load config:", err);
    }
  }

  listServers(): ManagedServer[] {
    return [...this.#servers.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getServer(name: string): ManagedServer | undefined {
    return this.#servers.get(name);
  }

  /**
   * Stable 12-hex-char fingerprint of a server's transport identity (command/args/cwd/env
   * or url/headers) so replacing or re-pointing a server invalidates old Always-allow grants.
   */
  getServerFingerprint(name: string): string | null {
    const server = this.#servers.get(name);
    if (!server || !server.validated) return null;
    const raw = server.raw as Record<string, unknown>;
    const identity = {
      type: raw.type ?? null,
      command: raw.command ?? null,
      args: raw.args ?? null,
      cwd: raw.cwd ?? null,
      url: raw.url ?? null,
      headers: raw.headers ?? null,
      env: raw.env ?? null,
    };
    return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex").slice(0, 12);
  }

  resolveToolRisk(serverName: string, toolName: string): ToolRisk {
    const server = this.#servers.get(serverName);
    if (!server) return "confirm";
    if (server.policy.confirmTools.includes(toolName)) return "confirm";
    if (server.policy.readTools.includes(toolName)) return "read";
    // Keep honoring last-known readOnlyHint while a server is reconnecting so reads never spuriously prompt.
    if (server.policy.trustReadOnlyHint && server.tools.length > 0) {
      const tool = server.tools.find((t) => t.name === toolName);
      if (tool?.annotations?.readOnlyHint === true) return "read";
    }
    return server.policy.defaultRisk;
  }

  async connectAllEnabled(): Promise<void> {
    if (this.#closed) return;
    const enabled = this.listServers().filter((s) => s.enabled && s.validated);
    await Promise.allSettled(enabled.map((s) => this.connectServer(s.name)));
  }

  async connectServer(name: string): Promise<McpClient> {
    if (this.#closed) {
      throw new Error("MCP manager is closed.");
    }
    const server = this.#servers.get(name);
    if (!server) {
      throw new Error(`MCP server "${name}" is not configured.`);
    }
    if (!server.enabled) {
      throw new Error(`MCP server "${name}" is disabled.`);
    }
    if (!server.validated) {
      throw new Error(server.error ?? `MCP server "${name}" has invalid configuration.`);
    }
    if (server.client && server.status === "connected") {
      return server.client;
    }
    if (server.connecting) {
      return server.connecting;
    }

    const gen = ++server.generation;
    server.status = "connecting";
    server.error = undefined;

    const isStale = () =>
      this.#closed || this.#servers.get(name) !== server || server.generation !== gen;

    const connectPromise = (async () => {
      const resolved = await resolveTransportConfig(
        server.validated!,
        this.#env,
        this.#allowedEnvPrefixes,
        this.#secrets,
      );
      const transport = this.#buildTransport(name, resolved);
      // pi-mcp config schema defines `timeout` in seconds.
      const timeoutMs =
        resolved.config.timeout !== undefined
          ? Math.max(1_000, Math.round(resolved.config.timeout * 1_000))
          : DEFAULT_REQUEST_TIMEOUT_MS;
      const client = new McpClient({
        name: this.#clientName,
        version: this.#clientVersion,
        protocol: resolved.config.protocol,
        connectTimeoutMs: Math.min(timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
        requestTimeoutMs: timeoutMs,
      });

      client.onClose(() => {
        if (server.client === client) {
          server.client = undefined;
          // Keep last known tools list so readOnlyHint stays honored during transient reconnects.
          if (server.status === "connected" || server.status === "connecting") {
            server.status = "disconnected";
          }
        }
      });

      client.onError((err) => {
        if (server.client === client) {
          server.error = err.message;
        }
      });

      client.onNotification("notifications/tools/list_changed", () => {
        if (server.client === client && server.status === "connected" && !isStale()) {
          void client
            .listTools()
            .then((tools) => {
              if (server.client === client && !isStale()) server.tools = tools;
            })
            .catch(() => {});
        }
      });

      try {
        await client.connect(transport);
        if (isStale()) {
          await client.close().catch(() => {});
          throw new Error(`Connection to MCP server "${name}" was superseded or closed.`);
        }
        const tools = await client.listTools();
        if (isStale()) {
          await client.close().catch(() => {});
          throw new Error(`Connection to MCP server "${name}" was superseded or closed.`);
        }
        server.client = client;
        server.tools = tools;
        server.status = "connected";
        server.error = undefined;
        return client;
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
    })();

    server.connecting = connectPromise;
    try {
      return await connectPromise;
    } catch (err) {
      if (!isStale()) {
        server.status = "error";
        server.error = err instanceof Error ? err.message : String(err);
        server.client = undefined;
      }
      throw err;
    } finally {
      if (server.connecting === connectPromise) {
        server.connecting = undefined;
      }
    }
  }

  #buildTransport(name: string, resolved: ResolvedMcpServerConfig): McpTransport {
    if (this.#createTransport) {
      return this.#createTransport(name, resolved);
    }
    if (resolved.kind === "stdio") {
      return new StdioTransport({
        command: resolved.config.command,
        args: resolved.config.args,
        env: buildMinimalStdioEnv(this.#env, resolved.config.env),
        inheritEnv: false,
        cwd: resolved.config.cwd,
      });
    }
    return new StreamableHttpTransport({
      url: resolved.config.url,
      headers: resolved.config.headers,
    });
  }

  async disconnectServer(name: string, opts?: { clearTools?: boolean }): Promise<void> {
    const server = this.#servers.get(name);
    if (!server) return;
    server.generation += 1;
    const client = server.client;
    server.client = undefined;
    server.connecting = undefined;
    if (opts?.clearTools) {
      server.tools = [];
    }
    if (server.status === "connected" || server.status === "connecting") {
      server.status = server.enabled ? "disconnected" : "disabled";
    }
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore shutdown errors.
      }
    }
  }

  async configureServer(
    name: string,
    entry: StoredMcpServerEntry,
  ): Promise<{
    server: Record<string, unknown>;
    tools: Array<{ name: string; description?: string; risk: ToolRisk }>;
  }> {
    const check = validateStoredServerEntry(name, entry);
    if (!check.ok) {
      throw new Error(check.error);
    }

    // Read and persist config BEFORE disconnecting the live server so a corrupt
    // mcp.json does not leave an existing server wedged in a disconnected state.
    const cfg = existsSync(this.#configPath)
      ? readConfigFile(this.#configPath)
      : { mcpServers: {} };
    cfg.mcpServers[name] = entry;
    writeConfigFileAtomic(this.#configPath, cfg);

    await this.disconnectServer(name);

    const prevGen = this.#servers.get(name)?.generation ?? 0;
    const managed: ManagedServer = {
      name,
      raw: entry,
      validated: check.validated,
      policy: check.policy,
      enabled: check.enabled,
      status: check.enabled ? "disconnected" : "disabled",
      generation: prevGen + 1,
      tools: [],
    };
    this.#servers.set(name, managed);

    if (managed.enabled) {
      try {
        await this.connectServer(name);
      } catch {
        // Config is saved; report connection error cleanly to the caller.
      }
    }

    return {
      server: summarizeServerForOutput(managed),
      tools: managed.tools.map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        risk: this.resolveToolRisk(name, t.name),
      })),
    };
  }

  async removeServer(name: string): Promise<boolean> {
    const cfg = existsSync(this.#configPath)
      ? readConfigFile(this.#configPath)
      : { mcpServers: {} };
    const existedOnDisk = name in cfg.mcpServers;
    if (existedOnDisk) {
      delete cfg.mcpServers[name];
      writeConfigFileAtomic(this.#configPath, cfg);
    }

    const existed = this.#servers.has(name);
    await this.disconnectServer(name);
    this.#servers.delete(name);
    return existed || existedOnDisk;
  }

  async reload(serverName?: string): Promise<Record<string, unknown>[]> {
    // Parse and validate disk config BEFORE disconnecting live servers so a corrupt
    // file surfaces a clear error instead of silently reusing stale state.
    const cfg = readConfigFile(this.#configPath);
    if (serverName && !(serverName in cfg.mcpServers)) {
      throw new Error(`MCP server "${serverName}" not found in ${this.#configPath}`);
    }

    if (serverName) {
      await this.disconnectServer(serverName);
      this.loadFromDisk();
      const target = this.#servers.get(serverName);
      if (!target) {
        throw new Error(`MCP server "${serverName}" not found in ${this.#configPath}`);
      }
      if (target.enabled && target.validated) {
        try {
          await this.connectServer(serverName);
        } catch {
          // Reported via server.error
        }
      }
      return [summarizeServerForOutput(target)];
    }

    for (const name of [...this.#servers.keys()]) {
      await this.disconnectServer(name);
    }
    this.loadFromDisk();
    await this.connectAllEnabled();
    return this.listServers().map(summarizeServerForOutput);
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#servers.keys()].map((name) => this.disconnectServer(name)));
  }

  buildPromptSection(): string {
    const servers = this.listServers();
    if (servers.length === 0) {
      return (
        "MCP servers: none configured yet. " +
        "Use mcp_configure_server to add a stdio or HTTP MCP server (requires owner approval), " +
        "then mcp_list_tools and mcp_call to use its tools."
      );
    }

    const lines: string[] = [
      "Configured MCP servers (use mcp_list_servers for error details, mcp_list_tools for schemas, mcp_call to run a tool, and mcp_configure_server/mcp_remove_server to manage servers):",
    ];
    for (const s of servers) {
      const safeTools = s.tools
        .map((t) => t.name)
        .filter((n) => SAFE_PROMPT_TOOL_NAME_RE.test(n));
      const toolPreview =
        safeTools.length === 0
          ? "no tools loaded"
          : safeTools.length <= 20
            ? safeTools.join(", ")
            : `${safeTools.slice(0, 20).join(", ")} (+${safeTools.length - 20} more)`;
      lines.push(
        `- ${s.name} (${s.validated?.kind ?? "invalid"}, ${s.status}, defaultRisk=${s.policy.defaultRisk}): ${toolPreview}`,
      );
    }
    return lines.join("\n");
  }
}

// --- Tool schemas ---

const McpListToolsParams = obj({
  server: str({ description: "Configured MCP server name" }),
});

const McpCallParams = obj({
  server: str({ description: "Configured MCP server name" }),
  tool: str({ description: "Tool name exposed by that MCP server" }),
  arguments: opt(map(unknown(), { description: "JSON object of tool arguments" })),
});

const McpConfigureServerParams = obj({
  name: str({ description: "Server identifier (1-48 chars: letters, numbers, dash, underscore)" }),
  transport: union([lit("stdio"), lit("http")], {
    description: 'Transport type: "stdio" for local command or "http" for Streamable HTTP',
  }),
  command: opt(str({ description: 'Executable for stdio transport (e.g. "npx", "node")' })),
  args: opt(arr(str(), { description: "Command arguments for stdio transport" })),
  env: opt(
    map(str(), {
      description:
        'Environment variables for stdio transport (use "${MCP_*}" to reference allowed host env vars)',
    }),
  ),
  cwd: opt(str({ description: "Working directory for stdio transport" })),
  url: opt(str({ description: "Endpoint URL for Streamable HTTP transport" })),
  headers: opt(
    map(str(), {
      description:
        'HTTP headers for Streamable HTTP transport (use "${MCP_*}" for allowed host env vars)',
    }),
  ),
  description: opt(str({ description: "Short human-readable description" })),
  enabled: opt(bool({ description: "Whether the server is enabled (default true)" })),
  timeout: opt(num({ description: "Request timeout in seconds (pi-mcp standard)" })),
  defaultRisk: opt(
    union([lit("confirm"), lit("owner"), lit("read")], {
      description: 'Default approval policy for tools on this server (default "confirm")',
    }),
  ),
  readTools: opt(
    arr(str(), { description: "Tool names allowed to run without an approval card" }),
  ),
  confirmTools: opt(
    arr(str(), { description: "Tool names that always require an approval card" }),
  ),
  trustReadOnlyHint: opt(
    bool({
      description:
        "If true, MCP tools declaring annotations.readOnlyHint=true run without approval unless in confirmTools (default false)",
    }),
  ),
});

const McpRemoveServerParams = obj({
  name: str({ description: "Configured MCP server name to remove" }),
});

const McpReloadParams = obj({
  server: opt(str({ description: "Optional single server name to reload (omit to reload all)" })),
});

function buildStoredEntryFromArgs(args: Static<typeof McpConfigureServerParams>): StoredMcpServerEntry {
  const entry: Record<string, unknown> = {
    type: args.transport,
  };
  if (args.transport === "stdio") {
    if (args.command !== undefined) entry.command = args.command;
    if (args.args !== undefined) entry.args = args.args;
    if (args.env !== undefined) entry.env = args.env;
    if (args.cwd !== undefined) entry.cwd = args.cwd;
  } else {
    if (args.url !== undefined) entry.url = args.url;
    if (args.headers !== undefined) entry.headers = args.headers;
  }
  if (args.description !== undefined) entry.description = args.description;
  if (args.enabled !== undefined) entry.enabled = args.enabled;
  if (args.timeout !== undefined) entry.timeout = args.timeout;
  if (args.defaultRisk !== undefined) entry.defaultRisk = args.defaultRisk;
  if (args.readTools !== undefined) entry.readTools = args.readTools;
  if (args.confirmTools !== undefined) entry.confirmTools = args.confirmTools;
  if (args.trustReadOnlyHint !== undefined) entry.trustReadOnlyHint = args.trustReadOnlyHint;
  return entry;
}

function isDirectSettle(args: Record<string, unknown>): boolean {
  return (args.tool === "t3_thread_organize" || args.tool === "t3_thread_update") &&
    (args.arguments as Record<string, unknown> | undefined)?.action === "settle";
}

/**
 * Dynamic MCP client module backed by `@earendil-works/pi-mcp`.
 * Stores server configs in `<workspaceDir>/mcp.json` (mode 0600, `${MCP_*}` env
 * interpolation), connects lazily or at startup, and lets the agent configure
 * new MCP servers at runtime behind native `ask` v1 approval cards.
 */
export function createMcpModule(workspaceDir: string, opts: McpModuleOptions = {}): BotModule {
  const configPath = opts.configPath ?? join(workspaceDir, "mcp.json");
  const manager = new McpManager(configPath, opts);

  const settlement = new T3Settlement(join(workspaceDir, ".t3-launches.json"));
  const serverKey = (name: string) => JSON.stringify([name, manager.getServerFingerprint(name)]);

  const waitRunParams = obj({
    server: str({ description: "MCP server name (e.g. t3-code)" }),
    threadId: str({ description: "T3 thread ID returned by t3_thread_launch or create_threads" }),
    runId: opt(str({ description: "Optional run ID returned by t3_thread_launch" })),
    environmentId: opt(str({ description: "Optional environment ID if targeting a remote environment" })),
    maxMinutes: opt(num({ description: "Maximum minutes to wait before returning (1-30, default 15)" })),
  });
  const t3WaitRun = defineTool({
    name: "t3_wait_run",
    description:
      "Wait for a launched T3 Code thread run to finish in-task (polls t3_thread_wait internally in chunks with zero extra LLM turns, never needing watch_create). After it completes, call t3_thread_read with maxCharsPerItem: 15000 (without itemId) to read and verify the final answer in one call, deliver results to the user, and call verify_t3_completion.",
    parameters: waitRunParams,
    replay: "safe",
    execute: async (args: Static<typeof waitRunParams>, api, ctx) => {
      const maxMinutes = Math.min(30, Math.max(1, Math.floor(args.maxMinutes ?? 15)));
      const deadline = Date.now() + maxMinutes * 60_000;
      const chunkTimeoutMs = 45_000;
      const baseCallArgs: Record<string, unknown> = {
        threadId: args.threadId,
        ...(args.runId ? { runId: args.runId } : {}),
        ...(args.environmentId ? { environmentId: args.environmentId } : {}),
        untilDelegatedWorkSettled: true,
        timeoutMs: chunkTimeoutMs,
      };
      let polls = 0;
      let lastRaw = "";
      try {
        while (Date.now() < deadline) {
          if (ctx.abortSignal?.aborted) {
            return {
              output: [{ type: "text", text: JSON.stringify({ status: "aborted", threadId: args.threadId, polls }) }],
            };
          }
          const remainingMs = Math.max(1_000, deadline - Date.now());
          const chunkMs = Math.min(chunkTimeoutMs, remainingMs);
          const callArgs = { ...baseCallArgs, timeoutMs: chunkMs };
          const pollStart = Date.now();
          const client = await manager.connectServer(args.server);
          const result = await client.callTool("t3_thread_wait", callArgs, {
            signal: ctx.abortSignal,
            timeoutMs: chunkMs + 15_000,
          });
          polls += 1;
          const textBlock = result.content?.find((c): c is { type: "text"; text: string } => c.type === "text");
          lastRaw = textBlock?.text ?? JSON.stringify(result.structuredContent ?? {});
          if (result.isError) {
            return { isError: true, output: [{ type: "text", text: lastRaw || "t3_thread_wait failed" }] };
          }
          let parsed: Record<string, unknown> = {};
          if (result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
            parsed = result.structuredContent as Record<string, unknown>;
          } else if (textBlock?.text) {
            try {
              const objParsed = JSON.parse(textBlock.text);
              if (objParsed && typeof objParsed === "object" && !Array.isArray(objParsed)) {
                parsed = objParsed as Record<string, unknown>;
              }
            } catch {
              // Non-JSON response; return immediately.
              return { output: [{ type: "text", text: lastRaw }] };
            }
          }
          const timedOut = parsed.timedOut === true;
          if (!timedOut) {
            const note = settlement.observe(
              serverKey(args.server),
              "t3_thread_wait",
              callArgs,
              result,
              api.conversationId,
              Buffer.byteLength(lastRaw, "utf8"),
            );
            const finalText = note ? `${lastRaw}\n\n[t3 settlement: ${note}]` : lastRaw;
            return { output: [{ type: "text", text: finalText }] };
          }
          // Guard against tight polling if the server returned timedOut early.
          const elapsedMs = Date.now() - pollStart;
          const minPollMs = 2_000;
          if (elapsedMs < minPollMs && Date.now() < deadline && !ctx.abortSignal?.aborted) {
            const delayMs = Math.min(minPollMs - elapsedMs, Math.max(0, deadline - Date.now()));
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                ctx.abortSignal?.removeEventListener("abort", onAbort);
                resolve();
              }, delayMs);
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
            });
          }
        }
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                timedOut: true,
                threadId: args.threadId,
                polls,
                waitedMinutes: maxMinutes,
                note: "T3 run is still working after waiting. Read current progress with t3_thread_read or report that it is still running.",
              }),
            },
          ],
        };
      } catch (err) {
        if (err instanceof McpSessionExpiredError || err instanceof McpConnectionClosedError) {
          await manager.disconnectServer(args.server);
        }
        return {
          isError: true,
          output: [{ type: "text", text: `t3_wait_run error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  const verificationParams = obj({
    server: str(),
    threadId: str(),
    environmentId: opt(str()),
    runId: str(),
    evidence: str({ description: "What you checked against the full assignment, including follow-ups." }),
    allWorkVerified: bool({ description: "True only if nothing is blocked, awaiting input or left to do." }),
  });
  const verifyCompletion = defineTool({
    name: "verify_t3_completion",
    description: "After reading a T3 thread you launched, record your verification of the full task. " +
      "This automatically settles the thread if T3 confirms no pending work. Never infer completion from run status alone.",
    parameters: verificationParams,
    execute: async (args: Static<typeof verificationParams>, api) => {
      try {
        if (!api.conversationId || args.allWorkVerified !== true || !args.evidence.trim()) throw Error("Full verification required.");
        const client = await manager.connectServer(args.server);
        const tool = settlementTool(manager.getServer(args.server)?.tools ?? []);
        if (!tool) throw Error("T3 does not advertise a settle action.");
        const target = { threadId: args.threadId, ...(args.environmentId ? { environmentId: args.environmentId } : {}) };
        await settlement.verify(serverKey(args.server), target, args.runId, client, tool, api.conversationId);
        return { output: [{ type: "text", text: "T3 settlement verified." }] };
      } catch (err) {
        return { isError: true, output: [{ type: "text", text: String(err) }] };
      }
    },
  });

  const mcpListServers = defineTool({
    name: "mcp_list_servers",
    description: "List configured MCP servers, their connection status, policy, and tool counts.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const servers = manager.listServers().map(summarizeServerForOutput);
      return { output: [{ type: "text", text: JSON.stringify({ configPath, servers }, null, 2) }] };
    },
  });

  const mcpListTools = defineTool({
    name: "mcp_list_tools",
    description:
      "Connect to a configured MCP server (if needed) and list its available tools, input schemas, and approval policy.",
    parameters: McpListToolsParams,
    replay: "safe",
    execute: async (args: Static<typeof McpListToolsParams>) => {
      try {
        const client = await manager.connectServer(args.server);
        const tools = await client.listTools();
        const server = manager.getServer(args.server);
        if (server && server.client === client) server.tools = tools;
        const formatted = tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          inputSchema: t.inputSchema,
          ...(t.annotations?.readOnlyHint !== undefined
            ? { readOnlyHint: t.annotations.readOnlyHint }
            : {}),
          risk: manager.resolveToolRisk(args.server, t.name),
        }));
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({ server: args.server, tools: formatted }, null, 2),
            },
          ],
        };
      } catch (err) {
        if (err instanceof McpSessionExpiredError || err instanceof McpConnectionClosedError) {
          await manager.disconnectServer(args.server);
        }
        return {
          output: [
            {
              type: "text",
              text: `Error listing tools from MCP server "${args.server}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

function extensionForMcpImageMime(mime: string | undefined): string {
  switch (mime?.split(";")[0]?.trim().toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".bin";
  }
}

function stageMcpImageOutputs(
  workspaceDir: string,
  toolName: string,
  blocks: ReadonlyArray<{ type: string; data?: string; mimeType?: string }>,
): string[] {
  const savedRelPaths: string[] = [];
  const outboxDir = join(workspaceDir, "outbox");
  const safeTool = toolName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "tool";
  let pruned = false;

  for (const block of blocks) {
    if (block.type !== "image" || typeof block.data !== "string" || !block.data) continue;
    try {
      const buf = Buffer.from(block.data, "base64");
      if (buf.length === 0 || buf.length > MAX_INCOMING_MEDIA_BYTES) continue;
      if (!pruned) {
        mkdirSync(outboxDir, { recursive: true });
        pruneInboxDir(outboxDir);
        pruned = true;
      }
      const detected = detectSupportedImageMimeType(buf);
      const ext = extensionForMcpImageMime(detected ?? block.mimeType);
      const fileName = `mcp-${safeTool}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`;
      writeFileSync(join(outboxDir, fileName), buf, { flag: "wx", mode: 0o600 });
      savedRelPaths.push(`outbox/${fileName}`);
    } catch {
      // Best-effort staging; never fail the MCP tool call.
    }
  }
  return savedRelPaths;
}

  const mcpCall = defineTool({
    name: "mcp_call",
    description: "Invoke a tool on a configured MCP server.",
    parameters: McpCallParams,
    execute: async (args: Static<typeof McpCallParams>, api) => {
      try {
        const client = await manager.connectServer(args.server);
        if (!api.conversationId && isDirectSettle(args)) throw Error("A polling probe cannot settle T3 threads.");
        const identity = serverKey(args.server);
        const result = await client.callTool(
          args.tool,
          (args.arguments ?? {}) as Record<string, unknown>,
        );
        const llmContent = toLlmContent(result);
        let followUp: string | undefined;
        try {
          if (args.tool.startsWith("t3_thread_") || args.tool === "create_threads") {
            const text = llmContent.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
            followUp = settlement.observe(identity, args.tool, args.arguments ?? {}, result, api.conversationId, Buffer.byteLength(text));
          }
        } catch {
          followUp = "Could not persist T3 launch tracking. Do not retry the launch.";
        }
        const stagedPaths = stageMcpImageOutputs(
          workspaceDir,
          args.tool,
          llmContent as ReadonlyArray<{ type: string; data?: string; mimeType?: string }>,
        );
        const saveOversizedOutput = workspaceDir
          ? async (data: string | Uint8Array, extension: string): Promise<string> => {
              const tmpDir = resolve(workspaceDir, ".tmp");
              mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
              pruneInboxDir(tmpDir);
              const safeTool = args.tool.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "tool";
              const safeExt = extension.startsWith(".") ? extension.slice(0, 12) : `.${extension.slice(0, 12)}`;
              const suffix = randomBytes(4).toString("hex");
              const filePath = join(tmpDir, `mcp-${safeTool}-${Date.now()}-${suffix}${safeExt}`);
              let payload: string | Uint8Array = data;
              if (typeof data === "string") {
                const scrubbed = opts.secrets ? opts.secrets.scrubText(data) : data;
                const trimmed = scrubbed.trimStart();
                if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
                  try {
                    payload = JSON.stringify(JSON.parse(scrubbed), null, 2);
                  } catch {
                    payload = scrubbed;
                  }
                } else {
                  payload = scrubbed;
                }
              }
              writeFileSync(filePath, payload, { mode: 0o600 });
              return filePath;
            }
          : undefined;
        const limited = await limitMcpContent(llmContent, saveOversizedOutput);
        const output =
          limited.content.length > 0
            ? [...limited.content]
            : [{ type: "text" as const, text: "(empty MCP tool result)" }];
        if (followUp) output.push({ type: "text" as const, text: followUp });
        if (stagedPaths.length > 0) {
          const list = stagedPaths.map((p) => `\`${p}\``).join(", ");
          output.push({
            type: "text" as const,
            text: `[Saved MCP image(s) to workspace: ${list} — send directly in chat with send_file(path="${stagedPaths[0]}")]`,
          });
        }
        return {
          output,
          ...(result.isError ? { isError: true } : {}),
        };
      } catch (err) {
        if (err instanceof McpSessionExpiredError || err instanceof McpConnectionClosedError) {
          await manager.disconnectServer(args.server);
        }
        return {
          output: [
            {
              type: "text",
              text: `Error calling MCP tool "${args.server}.${args.tool}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const mcpConfigureServer = defineTool({
    name: "mcp_configure_server",
    description:
      "Add or update an MCP server in workspace mcp.json, validate it, connect immediately, and discover its tools.",
    parameters: McpConfigureServerParams,
    execute: async (args: Static<typeof McpConfigureServerParams>) => {
      try {
        const entry = buildStoredEntryFromArgs(args);
        const res = await manager.configureServer(args.name, entry);
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: true, ...res }, null, 2) }],
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Error configuring MCP server "${args.name}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const mcpRemoveServer = defineTool({
    name: "mcp_remove_server",
    description: "Disconnect and remove an MCP server from workspace mcp.json.",
    parameters: McpRemoveServerParams,
    execute: async (args: Static<typeof McpRemoveServerParams>) => {
      try {
        const removed = await manager.removeServer(args.name);
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: true, name: args.name, removed }) }],
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Error removing MCP server "${args.name}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const mcpReload = defineTool({
    name: "mcp_reload",
    description: "Reload workspace mcp.json from disk and reconnect enabled MCP servers.",
    parameters: McpReloadParams,
    execute: async (args: Static<typeof McpReloadParams>) => {
      try {
        const servers = await manager.reload(args.server);
        return {
          output: [{ type: "text", text: JSON.stringify({ ok: true, servers }, null, 2) }],
        };
      } catch (err) {
        return {
          output: [
            {
              type: "text",
              text: `Error reloading MCP config: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  const extension = defineExtension({
    name: "askbot.mcp",
    tools: [
      mcpListServers,
      mcpListTools,
      mcpCall,
      t3WaitRun,
      verifyCompletion,
      mcpConfigureServer,
      mcpRemoveServer,
      mcpReload,
    ],
    sections: [section("mcp", () => manager.buildPromptSection())],
  });

  return {
    name: "mcp",
    extension,
    hasPendingT3Launch: (conversationId: number) => settlement.hasPendingLaunchForConversation(conversationId),
    policies: {
      mcp_list_servers: { risk: "read" },
      mcp_list_tools: { risk: "read" },
      t3_wait_run: {
        risk: "read",
      },
      mcp_reload: {
        risk: "read",
      },
      verify_t3_completion: {
        risk: "read",
      },
      mcp_call: {
        risk: "confirm",
        resolveRisk: (args) => {
          const server = typeof args.server === "string" ? args.server : "";
          const tool = typeof args.tool === "string" ? args.tool : "";
          const lowerServer = server.toLowerCase();
          if (lowerServer === "gog" || lowerServer.startsWith("gog-") || lowerServer.startsWith("gog_")) {
            if (tool === "gmail_create_filter") return "confirm";
            if (tool === "calendar_create_event" || tool === "calendar_update_event") {
              const callArgs =
                args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
                  ? (args.arguments as Record<string, unknown>)
                  : undefined;
              const attendees = callArgs?.attendees;
              const hasAttendees =
                (Array.isArray(attendees) && attendees.length > 0) ||
                (typeof attendees === "string" && attendees.trim().length > 0);
              if (hasAttendees) return "confirm";
            }
          }
          return manager.resolveToolRisk(server, tool);
        },
        approvalScope: (args) => {
          const server = typeof args.server === "string" ? args.server : "";
          const tool = typeof args.tool === "string" ? args.tool : "";
          if (!server || !tool || isDirectSettle(args)) return null;
          const entry = manager.getServer(server);
          if (!entry || entry.policy.confirmTools.includes(tool)) return null;
          const fp = manager.getServerFingerprint(server);
          if (!fp) return null;
          const key = `mcp:${server}:${fp}:${tool}`;
          if (key.length > MAX_APPROVAL_KEY_LEN) return null;
          return { key, label: humanizeServiceAction(server, tool, { includeServer: true }) };
        },
        approvalTitle: "External action",
        formatApproval: (args, locale = "en") => {
          const server = String(args.server ?? "");
          const tool = String(args.tool ?? "");
          const callArgs = args.arguments;
          const details = formatApprovalArgs(callArgs);
          const title = server
            ? friendlyServiceName(server, locale)
            : locale === "ca"
              ? "Acció externa"
              : locale === "es"
                ? "Acción externa"
                : "External action";
          const actionText = humanizeServiceAction(server, tool, { includeServer: false, locale });
          const prompt =
            locale === "ca"
              ? `Permets "${actionText}"?`
              : locale === "es"
                ? `¿Permites "${actionText}"?`
                : `Allow "${actionText}"?`;
          return {
            title,
            prompt,
            details,
          };
        },
      },
      mcp_configure_server: {
        risk: "confirm",
        allowAlways: false,
        approvalTitle: "Connect service",
        formatApproval: (args, locale = "en") => {
          const name = String(args.name ?? "");
          const prettyName = name ? humanizeIdentifier(name) : locale === "ca" ? "servei" : locale === "es" ? "servicio" : "service";
          const isUpdate = manager.getServer(name) !== undefined;
          const transport = String(args.transport ?? "");
          const detailsLines: string[] = [
            locale === "ca"
              ? `Acció: ${isUpdate ? "Actualitzar connexió" : "Afegir connexió"}`
              : locale === "es"
                ? `Acción: ${isUpdate ? "Actualizar conexión" : "Añadir conexión"}`
                : `Action: ${isUpdate ? "Update existing connection" : "Add new connection"}`,
          ];
          if (transport === "stdio") {
            detailsLines.push(`Command: ${String(args.command ?? "")}`);
            if (Array.isArray(args.args) && args.args.length > 0) {
              const displayArgs = sanitizeArgsForDisplay(args.args.map(String)).map((a) =>
                a.length === 0 || /\s|"|'/.test(a) ? JSON.stringify(a) : a,
              );
              detailsLines.push(`Options: ${displayArgs.join(" ")}`);
            }
            if (args.cwd !== undefined) detailsLines.push(`Folder: ${String(args.cwd)}`);
          } else {
            detailsLines.push(`Address: ${sanitizeUrlForDisplay(String(args.url ?? ""))}`);
          }
          if (args.enabled === false) detailsLines.push("Status: paused");
          const defaultRisk = String(args.defaultRisk ?? "confirm");
          if (defaultRisk === "read") {
            detailsLines.push(
              locale === "ca"
                ? "Permisos: Les seves accions s'executaran sense preguntar"
                : locale === "es"
                  ? "Permisos: Sus acciones se ejecutarán sin preguntar"
                  : "Permissions: Its actions will run without asking you",
            );
          } else if (defaultRisk === "owner") {
            detailsLines.push(
              locale === "ca"
                ? "Permisos: Les seves accions corren soles al xat directe"
                : locale === "es"
                  ? "Permisos: Sus acciones corren solas en el chat directo"
                  : "Permissions: Its actions run automatically in direct chat",
            );
          }
          if (args.trustReadOnlyHint === true) {
            detailsLines.push("Read-only actions: Will run without asking you");
          }
          if (Array.isArray(args.readTools) && args.readTools.length > 0) {
            detailsLines.push(
              `Allowed without asking: ${args.readTools.map((t) => humanizeIdentifier(String(t))).join(", ")}`,
            );
          }
          if (Array.isArray(args.confirmTools) && args.confirmTools.length > 0) {
            detailsLines.push(
              `Always asks before: ${args.confirmTools.map((t) => humanizeIdentifier(String(t))).join(", ")}`,
            );
          }
          if (args.env && typeof args.env === "object" && Object.keys(args.env).length > 0) {
            const envPairs = Object.entries(args.env as Record<string, unknown>).map(
              ([k, v]) => `${k}=${formatValueForApprovalCard(String(v ?? ""))}`,
            );
            detailsLines.push(`Environment: ${envPairs.join(", ")}`);
          }
          if (
            args.headers &&
            typeof args.headers === "object" &&
            Object.keys(args.headers).length > 0
          ) {
            const headerPairs = Object.entries(args.headers as Record<string, unknown>).map(
              ([k, v]) => `${k}: ${formatValueForApprovalCard(String(v ?? ""))}`,
            );
            detailsLines.push(`Headers: ${headerPairs.join(", ")}`);
          }
          const title =
            locale === "ca"
              ? name
                ? `${isUpdate ? "Actualitzar" : "Connectar"} ${prettyName}`
                : "Connectar servei"
              : locale === "es"
                ? name
                  ? `${isUpdate ? "Actualizar" : "Conectar"} ${prettyName}`
                  : "Conectar servicio"
                : name
                  ? `${isUpdate ? "Update" : "Connect"} ${prettyName}`
                  : "Connect service";
          const prompt =
            locale === "ca"
              ? `${isUpdate ? "Actualitzar" : "Connectar"} "${prettyName}"?`
              : locale === "es"
                ? `¿${isUpdate ? "Actualizar" : "Conectar"} "${prettyName}"?`
                : `${isUpdate ? "Update" : "Connect"} "${prettyName}"?`;
          return {
            title,
            prompt,
            details: detailsLines.join("\n"),
          };
        },
      },
      mcp_remove_server: {
        risk: "confirm",
        allowAlways: false,
        approvalTitle: "Remove service",
        formatApproval: (args, locale = "en") => {
          const name = String(args.name ?? "");
          const prettyName = name ? humanizeIdentifier(name) : locale === "ca" ? "servei" : locale === "es" ? "servicio" : "service";
          return {
            title: locale === "ca" ? "Desconnectar servei" : locale === "es" ? "Desconectar servicio" : "Remove service",
            prompt:
              locale === "ca"
                ? `Desconnectar "${prettyName}"?`
                : locale === "es"
                  ? `¿Desconectar "${prettyName}"?`
                  : `Remove connection "${prettyName}"?`,
            details: prettyName,
          };
        },
      },
    },
    start: async () => {
      if (opts.connectOnStart !== false) {
        await manager.connectAllEnabled();
      }
      return async () => {
        await manager.closeAll();
      };
    },
  };
}
