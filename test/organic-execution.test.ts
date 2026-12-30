import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LATEST_PROTOCOL_VERSION, type JsonRpcMessage } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { AskBotAgent } from "../src/agent.ts";
import { createMemoryModule } from "../src/modules/memory.ts";
import { createMcpModule } from "../src/modules/mcp.ts";
import { createRoutinesModule } from "../src/modules/routines.ts";
import { createExampleTools } from "../src/tools.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { AssistantTaskSnapshot } from "../src/assistant-task.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

class FakeMessenger implements BotMessenger {
  readonly accountId = 1;
  nextMsgId = 100;
  readonly texts: Array<{ chatId: number; text: string }> = [];
  readonly cards: Array<{ msgId: number; chatId: number; snapshot: AskSnapshot }> = [];
  readonly taskCards: Array<{ msgId: number; chatId: number; snapshot: AssistantTaskSnapshot }> = [];

  async sendText(chatId: number, text: string): Promise<number> {
    const id = ++this.nextMsgId;
    this.texts.push({ chatId, text });
    return id;
  }

  async sendAskCard(chatId: number, _cardId: string, snapshot: AskSnapshot): Promise<number> {
    const id = ++this.nextMsgId;
    this.cards.push({ msgId: id, chatId, snapshot });
    return id;
  }

  async sendAskUpdate(): Promise<void> {}

  async sendAssistantTaskCard(chatId: number, _taskId: string, snapshot: AssistantTaskSnapshot): Promise<number> {
    const id = ++this.nextMsgId;
    this.taskCards.push({ msgId: id, chatId, snapshot });
    return id;
  }

  async sendAssistantTaskUpdate(): Promise<void> {}

  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }
}

describe("Organic execution, grace summaries, workspace git, and T3 waiting", () => {
  it("auto-commits MEMORY.md updates to workspace git without opening an approval card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-organic-git-"));
    const workspaceDir = join(dir, "workspace");
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("memory_propose_update", { bullet: "Prefereix respostes curtes", reason: "Owner request" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Guardat."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [createMemoryModule(workspaceDir)],
      });

      try {
        await agent.handleIncomingText(10, 1, "Recorda que prefereixo respostes curtes");
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.cards.length, 0);
        assert.ok(readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").includes("Prefereix respostes curtes"));

        const log = execFileSync("git", ["log", "--oneline", "-n", "1"], {
          cwd: workspaceDir,
          encoding: "utf8",
        }).trim();
        assert.match(log, /memory: Prefereix respostes curtes/);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers a grace summary on routine turn_limit instead of dying silently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-organic-grace-"));
    const notesDir = join(dir, "notes");
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      // Routine has maxTurns=2: burns 2 tool calls, hits turn_limit, then grace turn summarizes!
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("read_note", { name: "a" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("read_note", { name: "b" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Resum parcial verificat abans del límit."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(notesDir),
      });

      try {
        const res = await agent.runRoutine({
          routineId: "grace-check",
          slotKey: "grace-check:1",
          prompt: "Inspect notes and report.",
          maxTurns: 2,
          chatId: 10,
        });
        assert.equal(res.failed, undefined);
        assert.equal(res.delivered, true);
        assert.match(res.text, /Resum parcial verificat/);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks watch_create inside background tasks and runs t3_wait_run across timedOut chunks in one tool call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-organic-t3-"));
    const workspaceDir = join(dir, "workspace");
    try {
      let waitCalls = 0;
      const transportFactory = () => {
        const { client: clientTransport, server: serverTransport } = createInMemoryTransportPair();
        serverTransport.onMessage((msg: JsonRpcMessage) => {
          if (!("id" in msg) || msg.id === undefined || !("method" in msg)) return;
          if (msg.method === "initialize") {
            void serverTransport.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "t3-code", version: "1.0.0" },
              },
            });
          } else if (msg.method === "tools/list") {
            void serverTransport.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "t3_thread_wait",
                    inputSchema: { type: "object" },
                    annotations: { readOnlyHint: true },
                  },
                ],
              },
            });
          } else if (msg.method === "tools/call") {
            waitCalls += 1;
            const payload =
              waitCalls < 2
                ? { threadId: "t-1", status: "running", timedOut: true }
                : { threadId: "t-1", status: "completed", timedOut: false };
            void serverTransport.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: JSON.stringify(payload) }],
              },
            });
          }
        });
        void serverTransport.start();
        return clientTransport;
      };

      mkdirSync(workspaceDir, { recursive: true });
      // Seed mcp.json with t3-code read policy before creating MCP module
      writeFileSync(
        join(workspaceDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "t3-code": {
              type: "http",
              url: "https://t3.example.invalid/mcp",
              defaultRisk: "confirm",
              trustReadOnlyHint: true,
              readTools: ["t3_thread_wait"],
            },
          },
        }),
        "utf8",
      );

      const mcpMod = createMcpModule(workspaceDir, {
        createTransport: transportFactory,
        connectOnStart: false,
      });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let watchBlockResult = "";
      let mainTurn = 0;
      let bgTurn = 0;
      faux.setResponses([
        (ctx) => {
          const serialized = JSON.stringify(ctx.messages);
          const isBg = serialized.includes("[Background task");
          if (!isBg) {
            mainTurn += 1;
            if (mainTurn === 1) {
              return fauxAssistantMessage(
                [
                  fauxToolCall("spawn_task", {
                    kind: "t3",
                    title: "Cerca T3",
                    brief: "Espera el fil t-1.",
                  }),
                ],
                { stopReason: "toolUse" },
              );
            }
            return fauxAssistantMessage("NO_REPLY");
          }
          bgTurn += 1;
          if (bgTurn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("watch_create", {
                  tool: "mcp_call",
                  args: { server: "t3-code", tool: "t3_thread_wait", arguments: { threadId: "t-1" } },
                  op: "eq",
                  value: "false",
                  notify: "done",
                }),
                fauxToolCall("t3_wait_run", {
                  server: "t3-code",
                  threadId: "t-1",
                  maxMinutes: 1,
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          watchBlockResult = serialized;
          return fauxAssistantMessage("Resultat T3 verificat.");
        },
        (ctx) => {
          const serialized = JSON.stringify(ctx.messages);
          const isBg = serialized.includes("[Background task");
          if (!isBg) return fauxAssistantMessage("NO_REPLY");
          bgTurn += 1;
          if (bgTurn === 1) {
            return fauxAssistantMessage(
              [
                fauxToolCall("watch_create", {
                  tool: "mcp_call",
                  args: { server: "t3-code", tool: "t3_thread_wait", arguments: { threadId: "t-1" } },
                  op: "eq",
                  value: "false",
                  notify: "done",
                }),
                fauxToolCall("t3_wait_run", {
                  server: "t3-code",
                  threadId: "t-1",
                  maxMinutes: 1,
                }),
              ],
              { stopReason: "toolUse" },
            );
          }
          watchBlockResult = serialized;
          return fauxAssistantMessage("Resultat T3 verificat.");
        },
        (ctx) => {
          const serialized = JSON.stringify(ctx.messages);
          const isBg = serialized.includes("[Background task");
          if (!isBg) return fauxAssistantMessage("NO_REPLY");
          watchBlockResult = serialized;
          return fauxAssistantMessage("Resultat T3 verificat.");
        },
        (ctx) => {
          const serialized = JSON.stringify(ctx.messages);
          const isBg = serialized.includes("[Background task");
          if (!isBg) return fauxAssistantMessage("NO_REPLY");
          watchBlockResult = serialized;
          return fauxAssistantMessage("Resultat T3 verificat.");
        },
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [mcpMod, createRoutinesModule(workspaceDir)],
      });

      try {
        await agent.handleIncomingText(10, 1, "Busca restaurants a T3");
        await waitFor(() => messenger.texts.some((t) => t.text.includes("Resultat T3 verificat")));
        assert.equal(messenger.cards.length, 0);
        assert.equal(waitCalls, 2);
        assert.match(watchBlockResult, /watch_create.*disabled inside background tasks/i);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects t3_wait_run as a watch probe and gates owner-risk tools inside automated routines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-organic-sec-"));
    const workspaceDir = join(dir, "workspace");
    try {
      mkdirSync(workspaceDir, { recursive: true });
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      let probeResult = "";
      faux.setResponses([
        // Interactive turn tries to create a watch probing t3_wait_run -> must be rejected
        fauxAssistantMessage(
          [
            fauxToolCall("watch_create", {
              tool: "t3_wait_run",
              args: { server: "t3-code", threadId: "t-1" },
              op: "eq",
              value: "false",
              notify: "done",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          probeResult = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("No es pot crear aquest watch.");
        },
        // Routine tries memory_propose_update -> owner risk becomes confirm in automated routine (opens approval card)
        fauxAssistantMessage(
          [fauxToolCall("memory_propose_update", { bullet: "Injected by routine", reason: "auto" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Denegat."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        workspaceDir,
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: [],
        modules: [createMemoryModule(workspaceDir), createRoutinesModule(workspaceDir)],
      });

      try {
        await agent.handleIncomingText(10, 1, "Crea un watch amb t3_wait_run");
        await waitFor(() => messenger.cards.length === 1);
        // Rejecting t3_wait_run probe in resolveWatchRisk -> confirm; approve to verify execute also blocks it
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });
        await waitFor(() => messenger.texts.some((t) => t.text.includes("No es pot crear")));
        assert.match(probeResult, /not allowed as a watch probe/i);

        // Now run an automated routine calling memory_propose_update -> MUST open an approval card
        const routinePromise = agent.runRoutine({
          routineId: "mem-consolidate",
          slotKey: "mem-consolidate:1",
          prompt: "Consolidate memory.",
          maxTurns: 4,
          chatId: 10,
        });
        await waitFor(() => messenger.cards.length === 2);
        assert.equal(messenger.cards[1]!.snapshot.kind, "approval");
        await agent.handleWebxdcUpdate(10, messenger.cards[1]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["deny"],
        });
        await routinePromise;
        assert.equal(
          existsSync(join(workspaceDir, "MEMORY.md")) &&
            readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").includes("Injected by routine"),
          false,
        );
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
