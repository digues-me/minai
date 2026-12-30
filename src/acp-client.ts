import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpTransport {
  send(message: JsonRpcMessage): void;
  onMessage(listener: (message: JsonRpcMessage) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): Promise<void>;
}

export interface AcpSpawnOptions {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly sandbox?: boolean;
  readonly processPerSession?: boolean;
  readonly logFile?: string;
  readonly onStderr?: (line: string) => void;
}

export class StdioAcpTransport implements AcpTransport {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #messageListeners = new Set<(message: JsonRpcMessage) => void>();
  readonly #closeListeners = new Set<(error?: Error) => void>();
  #closed = false;

  constructor(opts: AcpSpawnOptions = {}) {
    const command = opts.command ?? "agy";
    const args: string[] = opts.args
      ? [...opts.args]
      : [
          "acp",
          "--stdio",
          ...(opts.sandbox ? ["--sandbox"] : []),
          ...(opts.processPerSession ? ["--process-per-session"] : []),
          ...(opts.logFile ? ["--cli_log_file", opts.logFile] : []),
        ];

    this.#proc = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutRl = createInterface({ input: this.#proc.stdout, crlfDelay: Infinity });
    stdoutRl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcMessage;
        for (const listener of this.#messageListeners) {
          listener(parsed);
        }
      } catch {
        // Ignore non-JSON diagnostic lines on stdout.
      }
    });

    const stderrRl = createInterface({ input: this.#proc.stderr, crlfDelay: Infinity });
    stderrRl.on("line", (line) => {
      opts.onStderr?.(line);
    });

    this.#proc.once("error", (err) => {
      this.#notifyClose(err);
    });

    this.#proc.once("exit", (code, signal) => {
      const err =
        this.#closed || code === 0
          ? undefined
          : new Error(`ACP process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      this.#notifyClose(err);
    });
  }

  send(message: JsonRpcMessage): void {
    if (this.#closed || !this.#proc.stdin.writable) {
      throw new Error("ACP transport is closed");
    }
    this.#proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onMessage(listener: (message: JsonRpcMessage) => void): void {
    this.#messageListeners.add(listener);
  }

  onClose(listener: (error?: Error) => void): void {
    this.#closeListeners.add(listener);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#proc.stdin.end();
    } catch {
      // ignore
    }
    if (this.#proc.exitCode === null && !this.#proc.killed) {
      this.#proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.#proc.exitCode === null) {
            this.#proc.kill("SIGKILL");
          }
          resolve();
        }, 3_000);
        this.#proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  #notifyClose(error?: Error): void {
    if (this.#closed && !error) {
      for (const listener of this.#closeListeners) listener(undefined);
      this.#closeListeners.clear();
      return;
    }
    this.#closed = true;
    for (const listener of this.#closeListeners) {
      listener(error);
    }
    this.#closeListeners.clear();
  }
}

export type AcpPromptContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string };

export interface AcpHttpHeader {
  readonly name: string;
  readonly value: string;
}

export type AcpMcpServerConfig =
  | {
      readonly name: string;
      readonly type: "http";
      readonly url: string;
      readonly headers?: readonly AcpHttpHeader[];
    }
  | {
      readonly name: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: readonly AcpHttpHeader[];
    };

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentInfo?: { readonly name?: string; readonly version?: string };
  readonly agentCapabilities?: Record<string, unknown>;
  readonly authMethods?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly description?: string }>;
}

export interface AcpSessionConfigOption {
  readonly id: string;
  readonly name?: string;
  readonly currentValue?: string;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly name?: string }>;
}

export interface AcpSessionResult {
  readonly sessionId: string;
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes?: ReadonlyArray<{ readonly id: string; readonly name?: string }>;
  };
  readonly models?: {
    readonly currentModelId?: string;
    readonly availableModels?: ReadonlyArray<{ readonly modelId: string; readonly name?: string }>;
  };
  readonly configOptions?: readonly AcpSessionConfigOption[];
}

export interface AcpPromptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
}

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage?: AcpPromptUsage;
}

export interface AcpSessionUpdate {
  readonly sessionUpdate: string;
  readonly content?: { readonly type?: string; readonly text?: string };
  readonly toolCallId?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly [key: string]: unknown;
}

export interface AcpSessionUpdateEvent {
  readonly sessionId: string;
  readonly update: AcpSessionUpdate;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

export interface AcpPermissionRequest {
  readonly sessionId: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: unknown;
    readonly locations?: ReadonlyArray<{ readonly path: string; readonly line?: number }>;
  };
  readonly options: readonly AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => Promise<AcpPermissionOutcome> | AcpPermissionOutcome;

export interface AcpNewSessionOptions {
  readonly cwd: string;
  readonly mcpServers?: readonly AcpMcpServerConfig[];
  readonly systemPromptAppend?: string;
  readonly additionalDirectories?: readonly string[];
}

export interface AcpResumeSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers?: readonly AcpMcpServerConfig[];
  readonly systemPromptAppend?: string;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export class AcpClient {
  readonly #transport: AcpTransport;
  readonly #pending = new Map<number, PendingRpc>();
  readonly #updateListeners = new Set<(event: AcpSessionUpdateEvent) => void>();
  #permissionHandler: AcpPermissionHandler | undefined;
  #nextId = 1;
  #closed = false;

  constructor(transport: AcpTransport) {
    this.#transport = transport;
    this.#transport.onMessage((msg) => {
      void this.#handleMessage(msg);
    });
    this.#transport.onClose((err) => {
      this.#closed = true;
      const closeErr = err ?? new Error("ACP connection closed");
      for (const [, pending] of this.#pending) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(closeErr);
      }
      this.#pending.clear();
    });
  }

  static spawn(opts: AcpSpawnOptions = {}): AcpClient {
    return new AcpClient(new StdioAcpTransport(opts));
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  onSessionUpdate(listener: (event: AcpSessionUpdateEvent) => void): () => void {
    this.#updateListeners.add(listener);
    return () => {
      this.#updateListeners.delete(listener);
    };
  }

  setPermissionHandler(handler: AcpPermissionHandler | undefined): void {
    this.#permissionHandler = handler;
  }

  async initialize(
    clientInfo: { readonly name: string; readonly version: string } = { name: "minai", version: "0.1.0" },
  ): Promise<AcpInitializeResult> {
    return (await this.#request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo,
      },
      20_000,
    )) as AcpInitializeResult;
  }

  async newSession(opts: AcpNewSessionOptions): Promise<AcpSessionResult> {
    const params: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers: opts.mcpServers ?? [],
    };
    if (opts.additionalDirectories && opts.additionalDirectories.length > 0) {
      params.additionalDirectories = opts.additionalDirectories;
    }
    if (opts.systemPromptAppend) {
      params._meta = {
        antigravity: {
          systemPrompt: { append: opts.systemPromptAppend },
        },
      };
    }
    return (await this.#request("session/new", params, 30_000)) as AcpSessionResult;
  }

  async resumeSession(opts: AcpResumeSessionOptions): Promise<AcpSessionResult> {
    const params: Record<string, unknown> = {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      mcpServers: opts.mcpServers ?? [],
    };
    if (opts.systemPromptAppend) {
      params._meta = {
        antigravity: {
          systemPrompt: { append: opts.systemPromptAppend },
        },
      };
    }
    const res = (await this.#request("session/resume", params, 30_000)) as Partial<AcpSessionResult> | null;
    return {
      ...(res ?? {}),
      sessionId: res?.sessionId ?? opts.sessionId,
    };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return await this.#request(
      "session/set_config_option",
      { sessionId, configId, value },
      15_000,
    );
  }

  async setMode(sessionId: string, modeId: string): Promise<unknown> {
    return await this.#request("session/set_mode", { sessionId, modeId }, 15_000);
  }

  async prompt(
    sessionId: string,
    prompt: readonly AcpPromptContent[],
    opts: { readonly timeoutMs?: number } = {},
  ): Promise<AcpPromptResult> {
    return (await this.#request(
      "session/prompt",
      { sessionId, prompt },
      opts.timeoutMs,
    )) as AcpPromptResult;
  }

  cancel(sessionId: string): void {
    if (this.#closed) return;
    this.#transport.send({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (this.#closed) return;
    await this.#request("session/close", { sessionId }, 10_000);
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const [, pending] of this.#pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error("ACP client closed"));
    }
    this.#pending.clear();
    await this.#transport.close();
  }

  #request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new Error(`Cannot call ${method}: ACP client is closed`));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs !== undefined && timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#transport.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async #handleMessage(msg: JsonRpcMessage): Promise<void> {
    // Response to one of our outgoing requests
    if ("id" in msg && !("method" in msg)) {
      const numId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.#pending.get(numId);
      if (!pending) return;
      this.#pending.delete(numId);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from agent
    if ("method" in msg && !("id" in msg)) {
      if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
        const params = msg.params as { sessionId?: string; update?: AcpSessionUpdate };
        if (params.sessionId && params.update) {
          const event: AcpSessionUpdateEvent = {
            sessionId: params.sessionId,
            update: params.update,
          };
          for (const listener of this.#updateListeners) {
            listener(event);
          }
        }
      }
      return;
    }

    // Incoming request from agent (e.g. session/request_permission)
    if ("method" in msg && "id" in msg) {
      if (msg.method === "session/request_permission") {
        const req = msg.params as AcpPermissionRequest;
        let outcome: AcpPermissionOutcome = { outcome: "cancelled" };
        try {
          if (this.#permissionHandler) {
            outcome = await this.#permissionHandler(req);
          } else {
            const rejectOption = req.options?.find((o) => o.kind.includes("reject"));
            if (rejectOption) {
              outcome = { outcome: "selected", optionId: rejectOption.optionId };
            }
          }
        } catch {
          outcome = { outcome: "cancelled" };
        }
        if (!this.#closed) {
          this.#transport.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome },
          });
        }
        return;
      }

      if (!this.#closed) {
        this.#transport.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    }
  }
}
