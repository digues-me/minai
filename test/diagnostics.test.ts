import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  formatBotDiagnostics,
  readDeployedCommit,
  summarizeBackgroundTaskDeliveredMedia,
  summarizeBackgroundTaskDiagnostics,
} from "../src/diagnostics.ts";

describe("bot diagnostics and deployed commit metadata", () => {
  it("summarizes background task tool traces, errors, anti-bot walls, and zero-tool runs", () => {
    assert.equal(
      summarizeBackgroundTaskDiagnostics([
        { role: "user", content: "find links" },
        { role: "assistant", content: [{ type: "text", text: "could not verify" }] },
      ]),
      "tools=0 (no tools executed)",
    );

    const trace = summarizeBackgroundTaskDiagnostics([
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "curl amazon.es" } },
          {
            type: "toolCall",
            name: "mcp_call",
            arguments: { server: "chrome-devtools", tool: "new_page" },
          },
        ],
      },
      {
        role: "toolResult",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "<title>&nbsp;</title>" }],
      },
      {
        role: "toolResult",
        toolName: "mcp_call",
        isError: true,
        content: [{ type: "text", text: "navigation timeout after 15s" }],
      },
    ]);
    assert.ok(trace.includes("tools=2"));
    assert.ok(trace.includes("bash:1"));
    assert.ok(trace.includes("mcp:chrome-devtools/new_page:1"));
    assert.ok(trace.includes("errors=1 (mcp_call: navigation timeout after 15s)"));
    assert.ok(trace.includes("empty_or_blocked=1"));
  });

  it("summarizes successful send_file media deliveries for background tasks that finish with NO_REPLY", () => {
    assert.equal(summarizeBackgroundTaskDeliveredMedia([]), undefined);

    const summary = summarizeBackgroundTaskDeliveredMedia([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "send_file",
            arguments: { url: "https://example.com/a.jpg", caption: "Logitech MX Vertical - 89 EUR [Amazon](https://amazon.es/dp/A)" },
          },
          {
            type: "toolCall",
            id: "call-2",
            name: "send_file",
            arguments: { url: "https://example.com/bad.jpg", caption: "Broken item" },
          },
          {
            type: "toolCall",
            id: "call-3",
            name: "send_file",
            arguments: { path: "outbox/chart.png" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "send_file",
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ ok: true, msgId: 101, filename: "a.jpg", bytes: 4096 }) }],
      },
      {
        role: "toolResult",
        toolCallId: "call-2",
        toolName: "send_file",
        isError: true,
        content: [{ type: "text", text: "Failed to download file (HTTP 404)" }],
      },
      {
        role: "toolResult",
        toolCallId: "call-3",
        toolName: "send_file",
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ ok: true, msgId: 102, filename: "chart.png", bytes: 8192 }) }],
      },
    ]);

    assert.ok(summary);
    assert.ok(summary.includes("Sent 2 attachments:"));
    assert.ok(summary.includes("Logitech MX Vertical - 89 EUR"));
    assert.ok(summary.includes("chart.png"));
    assert.equal(summary.includes("Broken item"), false);
  });

  it("reads .deployed-commit and formats active model, rules, style, and skills", () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-diag-"));
    try {
      const appRoot = join(dir, "app");
      const workspaceDir = join(dir, "workspace");
      mkdirSync(join(workspaceDir, "skills", "gog"), { recursive: true });
      mkdirSync(join(workspaceDir, "skills", "summarize"), { recursive: true });
      mkdirSync(appRoot, { recursive: true });
      // Ensure AppleDouble or hidden files are ignored in skill listing
      writeFileSync(join(workspaceDir, "skills", "._bot-avatar"), "junk", "utf8");
      writeFileSync(join(workspaceDir, "RULES.md"), "- custom owner rule\n", "utf8");
      writeFileSync(join(workspaceDir, "STYLE.md"), "# writing style\n- Sense punts finals\n", "utf8");
      writeFileSync(join(workspaceDir, "MEMORY.md"), "# memory\n- Marc\n", "utf8");
      writeFileSync(
        join(appRoot, ".deployed-commit"),
        JSON.stringify({ commit: "577c983", branch: "main", deployedAt: "2026-12-29T22:50:00Z" }),
        "utf8",
      );

      const meta = readDeployedCommit(appRoot);
      assert.equal(meta?.commit, "577c983");
      assert.equal(meta?.branch, "main");

      const report = formatBotDiagnostics({
        appRootDir: appRoot,
        workspaceDir,
        activeModel: { provider: "opencode-go", modelId: "muse-ember-1.1" },
        activeTasksCount: 2,
        hasIdentityModule: true,
      });
      assert.ok(report.includes("commit: 577c983 (main), 2026-12-29T22:50:00Z"));
      assert.ok(report.includes("model: opencode-go/muse-ember-1.1"));
      assert.ok(report.includes("system-rules (templates/RULES.md) + owner-rules"));
      assert.ok(report.includes("no-trailing-period: on"));
      assert.ok(report.includes("skills: gog, summarize"));
      assert.equal(report.includes("._bot-avatar"), false);
      assert.ok(report.includes("active tasks: 2"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
