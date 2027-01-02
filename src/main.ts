import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import {
  AskBotAgent,
  createConfiguredModels,
  parseFallbackModels,
  parseModelPresets,
  parseModelRef,
} from "./agent.ts";
import { DeltaChatTransport } from "./deltachat.ts";
import { createChatMediaModule } from "./modules/chat-media.ts";
import { createIdentityModule } from "./modules/identity.ts";
import { createMcpModule } from "./modules/mcp.ts";
import { createMemoryModule } from "./modules/memory.ts";
import { createRoutinesModule } from "./modules/routines.ts";
import { createSkillsModule } from "./modules/skills.ts";
import { createTopicsModule } from "./modules/topics.ts";
import { ensureWorkspaceSeeded, type BotModule } from "./modules/types.ts";
import { createVoiceModule } from "./modules/voice.ts";
import { createSpeechClientFromEnv, parseVoiceReplyMode } from "./speech.ts";
import { SecretManager, type SecretsVaultBackend } from "./secrets.ts";
import { FormManager } from "./form.ts";
import { createExampleTools, type RegisteredBotTool } from "./tools.ts";
import { parseBotLocale } from "./i18n.ts";
import { createPlacesSearchTool } from "./places.ts";
import { createWebSearchTool } from "./web-search.ts";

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
  const routineModel = parseModelRef(process.env.AI_ROUTINE_MODEL, modelPresets);
  const narratorModel =
    parseModelRef(process.env.AI_NARRATOR_MODEL, modelPresets) ?? {
      provider: "openai",
      modelId: "gpt-6-luna",
    };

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
      ...(routineModel?.provider === "local-ai" ? [routineModel.modelId] : []),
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
  const profile = (process.env.BOT_PROFILE?.trim() || "personal").toLowerCase();
  const templatesDir = fileURLToPath(new URL("../templates", import.meta.url));
  const workspaceDir = join(dataDir, "workspace");
  const modules: BotModule[] = [];
  const timeZone = process.env.BOT_TZ?.trim() || undefined;
  const maxDailyCostUsd = Number(process.env.MAX_DAILY_COST_USD ?? process.env.MAX_COST_USD ?? "0.50");
  const maxBackgroundCostUsd = process.env.MAX_BACKGROUND_COST_USD?.trim()
    ? Number(process.env.MAX_BACKGROUND_COST_USD.trim())
    : undefined;
  const compactThresholdTokens = process.env.COMPACT_THRESHOLD_TOKENS?.trim()
    ? Number(process.env.COMPACT_THRESHOLD_TOKENS.trim())
    : undefined;
  const compactKeepRecentTokens = process.env.COMPACT_KEEP_RECENT_TOKENS?.trim()
    ? Number(process.env.COMPACT_KEEP_RECENT_TOKENS.trim())
    : undefined;
  const replyBubbleDelayMs = process.env.REPLY_BUBBLE_DELAY_MS?.trim()
    ? Number(process.env.REPLY_BUBBLE_DELAY_MS.trim())
    : undefined;

  const speech = createSpeechClientFromEnv();
  const defaultVoiceReplyMode = parseVoiceReplyMode(process.env.VOICE_REPLIES, "off");
  const imageProcessor = await createNodePhotonImages().catch((err) => {
    console.warn("[media] Photon image processor unavailable; large images will be skipped:", err instanceof Error ? err.message : String(err));
    return undefined;
  });

  const tools: RegisteredBotTool[] = [...createExampleTools(notesDir, { saveNoteRisk: "owner" })];
  const webSearchApiKey =
    process.env.GEMINI_API_KEY?.trim() || (provider === "google" ? apiKey : undefined);
  if (webSearchApiKey) {
    tools.push(
      createWebSearchTool({
        apiKey: webSearchApiKey,
        model: process.env.WEB_SEARCH_MODEL?.trim() || undefined,
        timeZone,
      }),
    );
  }
  const googlePlacesApiKey = process.env.GOOGLE_PLACES_API_KEY?.trim();
  if (googlePlacesApiKey) {
    tools.push(
      createPlacesSearchTool({
        apiKey: googlePlacesApiKey,
      }),
    );
  }
  const enableLocalTools = (process.env.ENABLE_LOCAL_TOOLS?.trim().toLowerCase() ?? "true") !== "false";
  if (enableLocalTools) {
    const absWorkspaceDir = resolve(workspaceDir);
    mkdirSync(absWorkspaceDir, { recursive: true });
    const bashRisk =
      process.env.BASH_TOOL_RISK?.trim().toLowerCase() === "confirm" ? "confirm" : "read";
    const safeShellEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.USER ? { USER: process.env.USER } : {}),
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
      ...(process.env.LC_ALL ? { LC_ALL: process.env.LC_ALL } : {}),
      ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      ...(timeZone ? { TZ: timeZone } : {}),
    };
    tools.push(
      {
        tool: createReadTool({ images: imageProcessor }),
        policy: { risk: "read" },
      },
      {
        tool: createBashTool({
          prepare: (exec) => {
            exec.cwd = absWorkspaceDir;
            exec.inheritEnv = false;
            exec.env = { ...safeShellEnv };
          },
        }),
        policy: {
          risk: bashRisk,
          approvalTitle: "Run command",
          formatApproval: (args, locale = "en") => ({
            title: locale === "ca" ? "Executar acció" : locale === "es" ? "Ejecutar acción" : "Run command",
            prompt:
              locale === "ca"
                ? "Vols que executi aquesta comanda?"
                : locale === "es"
                  ? "¿Quieres que ejecute este comando?"
                  : "Run this command?",
            details: String(args.command ?? ""),
          }),
        },
      },
    );
  }

  const secretsBackendEnv = process.env.SECRETS_BACKEND?.trim().toLowerCase();
  const secretsBackend: SecretsVaultBackend =
    secretsBackendEnv === "1password" ||
    (!secretsBackendEnv && Boolean(process.env.MINAI_OP_VAULT?.trim() && process.env.OP_SERVICE_ACCOUNT_TOKEN?.trim()))
      ? "1password"
      : "local";
  const secrets = new SecretManager({
    secretsDir: join(dataDir, "secrets"),
    backend: secretsBackend,
    opVault: process.env.MINAI_OP_VAULT?.trim() || "Minai",
    localVaultKeyHex: process.env.MINAI_VAULT_KEY?.trim() || undefined,
  });
  secrets.startSweeper();

  let getVoiceReplyMode = async () => defaultVoiceReplyMode;
  if (profile === "personal") {
    ensureWorkspaceSeeded(templatesDir, workspaceDir);
    modules.push(
      createIdentityModule(workspaceDir),
      createMemoryModule(workspaceDir),
      createSkillsModule([join(workspaceDir, "skills")]),
      createTopicsModule(workspaceDir, dc, {
        defaultOwnerAddr: allowedContacts.values().next().value,
      }),
      createChatMediaModule(dc, { workspaceDir }),
      createRoutinesModule(workspaceDir, { timeZone }),
      createMcpModule(workspaceDir, {
        configPath: process.env.MCP_CONFIG_PATH?.trim() || undefined,
        secrets,
      }),
    );
  }
  if (speech && defaultVoiceReplyMode !== "off") {
    modules.push(
      createVoiceModule(dc, {
        speech,
        getMode: () => getVoiceReplyMode(),
      }),
    );
  }

  const forms = new FormManager({
    sink: {
      sendSnapshot: (chatId, msgId, snapshot, isOpening) =>
        dc.sendFormUpdate(chatId, msgId, snapshot, isOpening),
    },
  });
  forms.startSweeper();

  const agent = await AskBotAgent.open({
    sqlitePath: join(dataDir, "bot.sqlite"),
    models,
    model: defaultModel,
    modelPresets,
    fallbackModels,
    routineModel,
    narratorModel,
    messenger: dc,
    tools,
    modules,
    workspaceDir: profile === "personal" ? workspaceDir : undefined,
    botName: (await dc.getDisplayName())?.trim() || process.env.DC_BOT_NAME?.trim() || "Minai",
    rulesPath: fileURLToPath(new URL("../rules.md", import.meta.url)),
    askTimeoutMs: Number(process.env.ASK_TIMEOUT_SECONDS ?? "3600") * 1000,
    maxReplyChars: Number(process.env.MAX_REPLY_CHARS ?? "900"),
    replyBubbleDelayMs,
    maxTurns: Number(process.env.MAX_TURNS ?? "24"),
    maxDailyCostUsd,
    maxBackgroundCostUsd,
    compactThresholdTokens,
    compactKeepRecentTokens,
    timeZone,
    locale: parseBotLocale(process.env.BOT_LANG),
    speech,
    defaultVoiceReplyMode,
    imageProcessor,
    secrets,
    forms,
  });
  getVoiceReplyMode = () => agent.getVoiceReplyMode();

  // Startup order: bind module runtimes before catch-up so tools like remind/watch/chat-media
  // have runtimeRef ready for incoming messages, while still delivering offline card clicks
  // BEFORE resuming pi-durable so approvals clicked offline do not falsely expire.
  const openCards = await agent.getOpenCards();
  await agent.startModules();
  await dc.startIoAndCatchUp(
    {
      onMessage: (msg) => agent.handleIncomingMessage(msg),
      onWebxdcUpdate: async (u) => {
        await agent.handleWebxdcUpdate(u.chatId, u.msgId, u.serial, u.payload);
      },
      onChatRevoked: (chatId, chatName, reason) => agent.handleChatRevoked(chatId, chatName, reason),
      onPendingGroupGuest: (guest) => agent.handlePendingGroupGuest(guest),
    },
    openCards,
  );
  await agent.expireOrphanedSecretCards();
  agent.resume();

  const addr = await dc.getAddress();
  const qr = await dc.getInviteQr();
  console.log(`minai online as ${addr ?? "unknown"}`);
  console.log(`Invite URI: ${qr}`);

  const shutdown = async () => {
    forms.stopSweeper();
    secrets.stop();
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
