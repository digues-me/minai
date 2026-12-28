import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AskBotAgent,
  createConfiguredModels,
  parseFallbackModels,
  parseModelPresets,
} from "./agent.ts";
import { DeltaChatTransport } from "./deltachat.ts";
import { createChatMediaModule } from "./modules/chat-media.ts";
import { createIdentityModule } from "./modules/identity.ts";
import { createMcpModule } from "./modules/mcp.ts";
import { createMemoryModule } from "./modules/memory.ts";
import { createRoutinesModule } from "./modules/routines.ts";
import { createSkillsModule } from "./modules/skills.ts";
import { ensureWorkspaceSeeded, type BotModule } from "./modules/types.ts";
import { createExampleTools } from "./tools.ts";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseAllowlist(raw: string): Set<string> {
  const entries = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("ALLOWED_CONTACTS must contain at least one authorized 1:1 email address");
  }
  return new Set(entries);
}

async function main(): Promise<void> {
  const dataDir = process.env.DATA_DIR?.trim() || "./data";
  const accountsDir = process.env.DC_ACCOUNTS_DIR?.trim() || join(dataDir, "accounts");
  const notesDir = join(dataDir, "notes");
  mkdirSync(dataDir, { recursive: true });

  const allowedContacts = parseAllowlist(requireEnv("ALLOWED_CONTACTS"));
  const provider = process.env.AI_PROVIDER?.trim() || "anthropic";
  const modelId = process.env.AI_MODEL?.trim() || "claude-sonnet-5-6";
  const baseUrl = process.env.AI_BASE_URL?.trim() || undefined;
  const apiKey = process.env.AI_API_KEY?.trim() || undefined;
  const defaultModel = { provider, modelId };
  const modelPresets = parseModelPresets(process.env.AI_MODELS, defaultModel);
  const autoFallback = (process.env.AI_AUTO_FALLBACK?.trim().toLowerCase() ?? "true") !== "false";
  const fallbackModels = parseFallbackModels(
    process.env.AI_FALLBACK_MODELS,
    modelPresets,
    defaultModel,
    autoFallback,
  );

  const localAiBaseUrl = process.env.LOCAL_AI_BASE_URL?.trim() || undefined;
  const localAiModelIds = Array.from(
    new Set([
      ...(process.env.LOCAL_AI_MODEL?.trim() ? [process.env.LOCAL_AI_MODEL.trim()] : []),
      ...(process.env.LOCAL_AI_MODELS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      ...modelPresets.filter((p) => p.provider === "local-ai").map((p) => p.modelId),
      ...fallbackModels.filter((m) => m.provider === "local-ai").map((m) => m.modelId),
      ...(provider === "local-ai" ? [modelId] : []),
    ]),
  );
  const localAiContextWindow = Number(process.env.LOCAL_AI_CONTEXT_WINDOW ?? "131072");
  const localAiMaxTokens = Number(process.env.LOCAL_AI_MAX_TOKENS ?? "8192");

  const defaultAvatarPack = fileURLToPath(new URL("../assets/minai.avatar.xdc", import.meta.url));
  const avatarPackPath =
    process.env.BOT_AVATAR_PACK?.trim() ||
    (existsSync(defaultAvatarPack) ? defaultAvatarPack : undefined);

  const dc = await DeltaChatTransport.create({
    accountsDir,
    tempDir: join(dataDir, "tmp"),
    accountUri: process.env.DC_ACCOUNT_URI?.trim() || undefined,
    botName: process.env.DC_BOT_NAME?.trim() || "Minai",
    avatarPath: fileURLToPath(new URL("../assets/minai.png", import.meta.url)),
    avatarPackPath,
    allowedContacts,
  });

  const models = createConfiguredModels({
    provider,
    modelId,
    baseUrl,
    apiKey,
    credentialsPath: join(dataDir, "oauth.json"),
    localAi:
      localAiBaseUrl && localAiModelIds.length > 0
        ? {
            baseUrl: localAiBaseUrl,
            modelIds: localAiModelIds,
            apiKey: process.env.LOCAL_AI_API_KEY?.trim() || undefined,
            contextWindow: Number.isFinite(localAiContextWindow) && localAiContextWindow > 0 ? localAiContextWindow : 131_072,
            maxTokens: Number.isFinite(localAiMaxTokens) && localAiMaxTokens > 0 ? localAiMaxTokens : 8_192,
          }
        : undefined,
  });
  const tools = createExampleTools(notesDir);

  const profile = (process.env.BOT_PROFILE?.trim() || "personal").toLowerCase();
  const templatesDir = fileURLToPath(new URL("../templates", import.meta.url));
  const workspaceDir = join(dataDir, "workspace");
  const modules: BotModule[] = [];
  const timeZone = process.env.BOT_TZ?.trim() || undefined;
  const maxDailyCostUsd = Number(process.env.MAX_DAILY_COST_USD ?? process.env.MAX_COST_USD ?? "0.50");
  const maxBackgroundCostUsd = process.env.MAX_BACKGROUND_COST_USD?.trim()
    ? Number(process.env.MAX_BACKGROUND_COST_USD.trim())
    : undefined;
  if (profile === "personal") {
    ensureWorkspaceSeeded(templatesDir, workspaceDir);
    modules.push(
      createIdentityModule(workspaceDir),
      createMemoryModule(workspaceDir),
      createSkillsModule([join(workspaceDir, "skills")]),
      createChatMediaModule(dc),
      createRoutinesModule(workspaceDir, { timeZone }),
      createMcpModule(workspaceDir, {
        configPath: process.env.MCP_CONFIG_PATH?.trim() || undefined,
      }),
    );
  }

  const agent = await AskBotAgent.open({
    sqlitePath: join(dataDir, "bot.sqlite"),
    models,
    model: defaultModel,
    modelPresets,
    fallbackModels,
    messenger: dc,
    tools,
    modules,
    workspaceDir: profile === "personal" ? workspaceDir : undefined,
    botName: (await dc.getDisplayName())?.trim() || process.env.DC_BOT_NAME?.trim() || "Bot",
    rulesPath: fileURLToPath(new URL("../rules.md", import.meta.url)),
    askTimeoutMs: Number(process.env.ASK_TIMEOUT_SECONDS ?? "3600") * 1000,
    maxReplyChars: Number(process.env.MAX_REPLY_CHARS ?? "900"),
    maxTurns: Number(process.env.MAX_TURNS ?? "8"),
    maxDailyCostUsd,
    maxBackgroundCostUsd,
    timeZone,
  });

  // Startup order: sync Delta Chat and deliver pending card signals BEFORE resuming pi-durable
  // so approvals clicked while the bot was offline do not falsely expire.
  const openCards = await agent.getOpenCards();
  await dc.startIoAndCatchUp(
    {
      onTextMessage: (msg) => agent.handleIncomingText(msg.chatId, msg.msgId, msg.text),
      onWebxdcUpdate: async (u) => {
        await agent.handleWebxdcUpdate(u.chatId, u.msgId, u.serial, u.payload);
      },
    },
    openCards,
  );
  agent.resume();
  await agent.startModules();

  const addr = await dc.getAddress();
  const qr = await dc.getInviteQr();
  console.log(`minai online as ${addr ?? "unknown"}`);
  console.log(`Invite URI: ${qr}`);

  const shutdown = async () => {
    await agent.close();
    await dc.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
