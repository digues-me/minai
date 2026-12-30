import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ChatMcpToolContext {
  readonly chatId: number | undefined;
}

export interface ChatMcpToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface ChatMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly execute: (
    args: Record<string, unknown>,
    ctx: ChatMcpToolContext,
  ) => Promise<ChatMcpToolResult> | ChatMcpToolResult;
}

export interface ChatMcpServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly token?: string;
  readonly defaultChatId?: () => number | undefined;
  readonly tools: readonly ChatMcpToolDefinition[];
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks, total).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

export class ChatMcpServer {
  readonly #token: string;
  readonly #tokenBuf: Buffer;
  readonly #tools = new Map<string, ChatMcpToolDefinition>();
  readonly #defaultChatId?: () => number | undefined;
  readonly #server: Server;
  #url = "";

  constructor(opts: ChatMcpServerOptions) {
    this.#token = opts.token ?? randomBytes(24).toString("hex");
    this.#tokenBuf = Buffer.from(`Bearer ${this.#token}`, "utf8");
    this.#defaultChatId = opts.defaultChatId;
    for (const tool of opts.tools) {
      this.#tools.set(tool.name, tool);
    }
    this.#server = createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
  }

  get url(): string {
    return this.#url;
  }

  get token(): string {
    return this.#token;
  }

  get authHeader(): { readonly name: string; readonly value: string } {
    return { name: "Authorization", value: `Bearer ${this.#token}` };
  }

  mcpServerConfigForChat(chatId: number, name = "minai-chat"): {
    readonly name: string;
    readonly type: "http";
    readonly url: string;
    readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  } {
    return {
      name,
      type: "http",
      url: this.#url,
      headers: [
        this.authHeader,
        { name: "X-Minai-Chat-Id", value: String(chatId) },
      ],
    };
  }

  async start(host = "127.0.0.1", port = 0): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, host, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    const addr = this.#server.address() as AddressInfo;
    this.#url = `http://${addr.address}:${addr.port}/mcp`;
    return this.#url;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  #isAuthorized(req: IncomingMessage): boolean {
    const raw = req.headers.authorization;
    if (typeof raw !== "string") return false;
    const incoming = Buffer.from(raw, "utf8");
    if (incoming.byteLength !== this.#tokenBuf.byteLength) return false;
    return timingSafeEqual(incoming, this.#tokenBuf);
  }

  #resolveChatId(req: IncomingMessage): number | undefined {
    const header = req.headers["x-minai-chat-id"];
    if (typeof header === "string" && /^\d+$/.test(header.trim())) {
      return Number(header.trim());
    }
    return this.#defaultChatId?.();
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (urlPath !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (!this.#isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      sendJson(res, 413, { error: err instanceof Error ? err.message : "Body error" });
      return;
    }

    let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(rawBody) as { id?: number | string; method?: string; params?: Record<string, unknown> };
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const method = msg.method ?? "";
    const id = msg.id;

    // Notifications (no id)
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "minai-chat", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      const tools = [...this.#tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools } });
      return;
    }

    if (method === "tools/call") {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args =
        msg.params?.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments)
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const tool = this.#tools.get(name);
      if (!tool) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          },
        });
        return;
      }

      try {
        const result = await tool.execute(args, { chatId: this.#resolveChatId(req) });
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: result.text }],
            ...(result.isError ? { isError: true } : {}),
          },
        });
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          },
        });
      }
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
