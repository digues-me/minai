import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AskBotAgent } from "../src/agent.ts";
import type { AskSnapshot } from "../src/ask.ts";
import type { BotMessenger } from "../src/deltachat.ts";
import { createIdentityModule } from "../src/modules/identity.ts";
import { createMemoryModule } from "../src/modules/memory.ts";
import { createRoutinesModule, loadRoutines } from "../src/modules/routines.ts";
import { createSkillsModule } from "../src/modules/skills.ts";
import { ensureWorkspaceSeeded } from "../src/modules/types.ts";
import { createExampleTools } from "../src/tools.ts";

class FakeMessenger implements BotMessenger {
  readonly accountId = 1;
  #nextMsgId = 200;
  readonly texts: Array<{ chatId: number; text: string }> = [];
  readonly cards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];

  async sendText(chatId: number, text: string): Promise<number> {
    this.texts.push({ chatId, text });
    return this.#nextMsgId++;
  }
  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.cards.push({ chatId, cardId, msgId, snapshot: openSnapshot });
    return msgId;
  }
  async sendAskUpdate(): Promise<void> {}
  async fetchWebxdcUpdates(): Promise<Array<{ serial: number; payload: unknown }>> {
    return [];
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("Personal agent modules (identity, memory, skills, routines)", () => {
  it("seeds workspace templates without overwriting user-edited files", () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-bot-seed-"));
    try {
      const templatesDir = fileURLToPath(new URL("../templates", import.meta.url));
      const workspaceDir = join(dir, "workspace");

      ensureWorkspaceSeeded(templatesDir, workspaceDir);
      assert.ok(readFileSync(join(workspaceDir, "SOUL.md"), "utf8").includes("Delta Chat"));
      assert.ok(readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").toLowerCase().includes("memory"));
      assert.equal(loadRoutines(join(workspaceDir, "routines")).length, 1);

      // Customize SOUL.md and re-seed -> user edits must be preserved
      writeFileSync(join(workspaceDir, "SOUL.md"), "Custom user soul", "utf8");
      ensureWorkspaceSeeded(templatesDir, workspaceDir);
      assert.equal(readFileSync(join(workspaceDir, "SOUL.md"), "utf8"), "Custom user soul");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs memory_log directly, gates memory_propose_update behind approval card, and loads skills on demand", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-bot-mod-"));
    try {
      const templatesDir = fileURLToPath(new URL("../templates", import.meta.url));
      const workspaceDir = join(dir, "workspace");
      ensureWorkspaceSeeded(templatesDir, workspaceDir);

      // Install a custom skill
      const skillDir = join(workspaceDir, "skills", "deploy-check");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: deploy-check\ndescription: Verify deploy checklist\n---\nAlways run tests before deploy.",
        "utf8",
      );

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("skill_read", { name: "deploy-check" }),
            fauxToolCall("memory_log", { note: "Checked deploy skill", source: "chat" }),
            fauxToolCall("memory_propose_update", {
              bullet: "Always run tests before deploy",
              reason: "Owner rule from deploy-check skill",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Updated MEMORY.md."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(join(dir, "notes")),
        modules: [
          createIdentityModule(workspaceDir),
          createMemoryModule(workspaceDir),
          createSkillsModule([join(workspaceDir, "skills")]),
          createRoutinesModule(workspaceDir),
        ],
      });

      try {
        await agent.handleIncomingText(10, 1, "Remember the deploy rule");
        await waitFor(() => messenger.cards.length === 1);

        // Curated MEMORY.md must NOT be edited before approval
        assert.equal(
          readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").includes("Always run tests before deploy"),
          false,
        );
        assert.equal(messenger.cards[0]!.snapshot.kind, "approval");

        // Approve the MEMORY.md update
        await agent.handleWebxdcUpdate(10, messenger.cards[0]!.msgId, 1, {
          v: 1,
          action: "answer",
          options: ["approve"],
        });

        await waitFor(() => messenger.texts.length === 1);
        assert.equal(
          readFileSync(join(workspaceDir, "MEMORY.md"), "utf8").includes("Always run tests before deploy"),
          true,
        );
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps routines silent on NO_REPLY and delivers real alerts to the owner chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-bot-routine-"));
    try {
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage("NO_REPLY"),
        fauxAssistantMessage("Server disk is at 92%."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(join(dir, "notes")),
        primaryChatId: 77,
      });

      try {
        const silent = await agent.runRoutine({
          routineId: "disk-check",
          slotKey: "routine:disk-check:1",
          prompt: "Check disk",
          maxTurns: 2,
        });
        assert.equal(silent.delivered, false);
        assert.equal(messenger.texts.length, 0);

        const alert = await agent.runRoutine({
          routineId: "disk-check",
          slotKey: "routine:disk-check:2",
          prompt: "Check disk",
          maxTurns: 2,
        });
        assert.equal(alert.delivered, true);
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.chatId, 77);
        assert.equal(messenger.texts[0]!.text, "Server disk is at 92%.");
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets the agent create and toggle routines with guardrails via routine tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-bot-routine-tools-"));
    try {
      const workspaceDir = join(dir, "workspace");
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const model = faux.getModel();

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("upsert_routine", {
              id: "morning-brief",
              prompt: "Summarize weather and calendar.",
              intervalMinutes: 5,
              maxTurns: 50,
              enabled: true,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("toggle_routine", { id: "morning-brief", enabled: false })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Created and paused morning-brief."),
      ]);

      const messenger = new FakeMessenger();
      const agent = await AskBotAgent.open({
        sqlitePath: join(dir, "bot.sqlite"),
        models,
        model: { provider: model.provider, modelId: model.id },
        messenger,
        tools: createExampleTools(join(dir, "notes"), { saveNoteRisk: "read" }),
        modules: [createRoutinesModule(workspaceDir)],
        workspaceDir,
      });

      try {
        await agent.handleIncomingText(88, 1, "Create morning-brief routine then pause it");
        await waitFor(() => messenger.texts.length === 1);
        assert.equal(messenger.texts[0]!.text, "Created and paused morning-brief.");
        const loaded = loadRoutines(join(workspaceDir, "routines"));
        assert.equal(loaded.length, 1);
        assert.equal(loaded[0]!.id, "morning-brief");
        assert.equal(loaded[0]!.intervalMinutes, 15);
        assert.equal(loaded[0]!.maxTurns, 16);
        assert.equal(loaded[0]!.enabled, false);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
