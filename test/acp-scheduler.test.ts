import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkspaceMcpServers } from "../src/acp-mcp-config.ts";
import { AcpScheduler } from "../src/acp-scheduler.ts";

describe("loadWorkspaceMcpServers", () => {
  it("loads HTTP and stdio servers from mcp.json, expands env vars, and skips disabled/excluded ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-mcp-cfg-"));
    try {
      writeFileSync(
        join(dir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "t3-code": {
              type: "http",
              url: "http://127.0.0.1:8787/mcp",
              headers: { Authorization: "Bearer ${TEST_TOK}" },
            },
            gog: {
              type: "stdio",
              command: "/usr/local/bin/gog",
              args: ["mcp"],
              env: { ACCOUNT: "${ACC}" },
            },
            disabledOne: { type: "stdio", command: "true", disabled: true },
            "minai-chat": { type: "http", url: "http://127.0.0.1:1/mcp" },
          },
        }),
        "utf8",
      );

      const loaded = loadWorkspaceMcpServers(dir, {
        env: { TEST_TOK: "sec123", ACC: "personal" },
        excludeNames: new Set(["minai-chat"]),
      });

      assert.equal(loaded.length, 2);
      assert.deepEqual(loaded[0], {
        name: "t3-code",
        type: "http",
        url: "http://127.0.0.1:8787/mcp",
        headers: [{ name: "Authorization", value: "Bearer sec123" }],
      });
      assert.deepEqual(loaded[1], {
        name: "gog",
        command: "/usr/local/bin/gog",
        args: ["mcp"],
        env: [{ name: "ACCOUNT", value: "personal" }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AcpScheduler", () => {
  it("delivers due reminders and watches with 0 LLM turns and records recent notices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-sched-"));
    try {
      const ws = join(dir, "workspace");
      mkdirSync(join(ws, "routines"), { recursive: true });
      let nowMs = 1_700_000_000_000;
      const sent: Array<{ chatId: number; text: string }> = [];
      let probeCalls = 0;

      const scheduler = new AcpScheduler({
        statePath: join(dir, "acp-schedules.json"),
        workspaceDir: ws,
        now: () => nowMs,
        getDefaultChatId: () => 10,
        sendText: async (chatId, text) => {
          sent.push({ chatId, text });
        },
        runRoutineTurn: async () => ({ reply: "NO_REPLY" }),
        runWatchProbe: async () => {
          probeCalls += 1;
          return probeCalls >= 2 ? JSON.stringify({ status: "ready" }) : JSON.stringify({ status: "pending" });
        },
      });

      scheduler.addReminder({ ownerChatId: 10, at: nowMs + 30_000, text: "treure el pa" });
      scheduler.addWatch({
        ownerChatId: 10,
        everySeconds: 20,
        probe: { tool: "http", args: {}, path: "status" },
        until: { op: "eq", value: "ready" },
        notify: "Estat: {{value}}",
      });

      nowMs += 25_000;
      await scheduler.tick();
      assert.equal(sent.length, 0);
      assert.equal(probeCalls, 1);

      nowMs += 25_000;
      await scheduler.tick();
      assert.equal(probeCalls, 2);
      assert.deepEqual(
        sent.map((s) => s.text),
        ["treure el pa", "Estat: ready"],
      );

      const notices = scheduler.consumeRecentNotices(10);
      assert.equal(notices.length, 2);
      assert.equal(scheduler.consumeRecentNotices(10).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs routines, stays silent on NO_REPLY, and delivers real alerts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-sched-routine-"));
    try {
      const ws = join(dir, "workspace");
      mkdirSync(join(ws, "routines"), { recursive: true });
      writeFileSync(
        join(ws, "routines", "check.md"),
        "---\nid: check\nenabled: true\nintervalMinutes: 15\n---\nCheck status\n",
        "utf8",
      );

      const sent: string[] = [];
      let nextReply = "NO_REPLY";
      const scheduler = new AcpScheduler({
        statePath: join(dir, "acp-schedules.json"),
        workspaceDir: ws,
        getDefaultChatId: () => 10,
        sendText: async (_chatId, text) => {
          sent.push(text);
        },
        runRoutineTurn: async () => ({ reply: nextReply }),
      });

      await scheduler.triggerRoutineNow("check", 10);
      assert.equal(sent.length, 0);
      assert.equal(scheduler.getRoutineStates().check?.lastStatus, "no_reply");

      nextReply = "tens 2 correus urgents";
      await scheduler.triggerRoutineNow("check", 10);
      assert.deepEqual(sent, ["tens 2 correus urgents"]);
      assert.equal(scheduler.getRoutineStates().check?.lastStatus, "ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
