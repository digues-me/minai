import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { BotMessenger } from "../deltachat.ts";
import { isSymlinkPath, readCappedFile } from "./identity.ts";
import type { BotModule, BotModuleRuntime, TopicSummary } from "./types.ts";
import { commitWorkspaceChange } from "./workspace-git.ts";

const MAX_TOPIC_DOC_BYTES = 4_096;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface TopicDefinition extends TopicSummary {
  readonly createdAt: string;
  readonly brief: string;
}

const TopicCreateParams = obj({
  name: str({ description: "Human-friendly subbot / topic name (e.g. 'Comptabilitat', 'Feina', 'Cuina')" }),
  brief: opt(str({ description: "Persona, role, and instructions for this subbot" })),
  imagePath: opt(str({ description: "Optional local path to a static profile image/icon for the subbot" })),
  avatarPackPath: opt(str({ description: "Optional local path to a validated animated .avatar.xdc pack for this subbot" })),
});

const TopicListParams = obj({
  includeArchived: opt(bool({ description: "Include archived topic channels (default false)" })),
});

const TopicReadParams = obj({
  topic: str({ description: "Topic slug, name, or chatId to inspect" }),
});

const TopicUpdateParams = obj({
  topic: opt(str({ description: "Topic slug, name, or chatId (defaults to the current topic channel)" })),
  name: opt(str({ description: "New display name for the subbot (also renames the Delta Chat group)" })),
  imagePath: opt(str({ description: "Local path to an image file to set as the subbot's static profile photo" })),
  avatarPackPath: opt(str({ description: "Local path to a validated animated .avatar.xdc pack to publish to this subbot" })),
  brief: opt(str({ description: "Full replacement persona/brief/instructions for TOPIC.md" })),
  memoryAppend: opt(str({ description: "Single concise bullet line to append to the topic's MEMORY.md" })),
  model: opt(str({ description: "Optional model preset alias or provider/modelId override for this topic (empty string clears override)" })),
});

const TopicArchiveParams = obj({
  topic: str({ description: "Topic slug, name, or chatId" }),
  archived: bool({ description: "true to archive the topic channel, false to unarchive it" }),
});

function assertSingleLine(value: string, field: string): string {
  const clean = value.replace(/\r?\n/g, " ").trim();
  if (!clean) throw new Error(`${field} cannot be empty`);
  return clean;
}

export function slugifyTopicName(raw: string, existingSlugs?: ReadonlySet<string>): string {
  const base = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");

  const stem = base && SLUG_RE.test(base) ? base : "topic";
  if (!existingSlugs || !existingSlugs.has(stem)) {
    return stem;
  }

  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${stem.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
    if (!existingSlugs.has(candidate)) {
      return candidate;
    }
  }
  return `${stem.slice(0, 31)}-${Date.now().toString(36).slice(-8)}`;
}

export function serializeTopicMarkdown(def: {
  readonly chatId: number;
  readonly name: string;
  readonly createdAt: string;
  readonly model?: string;
  readonly archived?: boolean;
  readonly brief: string;
}): string {
  const lines = [
    "---",
    `chatId: ${def.chatId}`,
    `name: ${assertSingleLine(def.name, "name")}`,
    `createdAt: ${assertSingleLine(def.createdAt, "createdAt")}`,
  ];
  if (def.model && def.model.trim()) {
    lines.push(`model: ${assertSingleLine(def.model, "model")}`);
  }
  if (def.archived) {
    lines.push("archived: true");
  }
  lines.push("---", "");
  const body = def.brief.trim();
  if (body) {
    lines.push(body, "");
  }
  return lines.join("\n");
}

export function parseTopicMarkdown(
  raw: string,
  slug: string,
  dir: string,
): TopicDefinition | null {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return null;

  const meta: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(":");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    meta[key] = val;
  }

  const chatId = Number(meta.chatId);
  const name = meta.name?.trim();
  if (!Number.isInteger(chatId) || chatId <= 0 || !name) return null;

  return {
    slug,
    name,
    chatId,
    dir,
    createdAt: meta.createdAt?.trim() || new Date(0).toISOString(),
    ...(meta.model?.trim() ? { model: meta.model.trim() } : {}),
    ...(meta.archived?.trim().toLowerCase() === "true" ? { archived: true } : {}),
    brief: match[2]!.trim(),
  };
}

export function loadTopics(topicsDir: string): TopicDefinition[] {
  if (!existsSync(topicsDir)) return [];
  const entries = readdirSync(topicsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SLUG_RE.test(d.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: TopicDefinition[] = [];
  for (const entry of entries) {
    const dir = join(topicsDir, entry.name);
    const topicFile = join(dir, "TOPIC.md");
    if (!existsSync(topicFile) || isSymlinkPath(topicFile)) continue;
    try {
      const parsed = parseTopicMarkdown(readFileSync(topicFile, "utf8"), entry.name, dir);
      if (parsed) out.push(parsed);
    } catch {
      // Ignore unreadable or malformed topic files.
    }
  }
  return out;
}

function findTopicByRef(topics: readonly TopicDefinition[], ref: string): TopicDefinition | undefined {
  const clean = ref.trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  const asNum = Number(clean);
  if (Number.isInteger(asNum) && asNum > 0) {
    const byId = topics.find((t) => t.chatId === asNum);
    if (byId) return byId;
  }
  const bySlug = topics.find((t) => t.slug.toLowerCase() === lower);
  if (bySlug) return bySlug;
  const byName = topics.find((t) => t.name.toLowerCase() === lower);
  if (byName) return byName;
  const normalizedSlug = slugifyTopicName(clean);
  return topics.find((t) => t.slug === normalizedSlug);
}

export interface TopicsModuleOptions {
  readonly defaultOwnerAddr?: string;
  readonly now?: () => number;
}

export function createTopicsModule(
  workspaceDir: string,
  messenger: BotMessenger,
  opts?: TopicsModuleOptions,
): BotModule {
  const topicsDir = join(workspaceDir, "topics");
  const nowFn = opts?.now ?? (() => Date.now());
  mkdirSync(topicsDir, { recursive: true });
  let runtimeRef: BotModuleRuntime | undefined;

  const listAll = (): TopicDefinition[] => loadTopics(topicsDir);
  const byChatId = (chatId: number): TopicDefinition | undefined =>
    listAll().find((t) => t.chatId === chatId);

  const resolveImagePath = (rawPath: string): string => {
    const clean = rawPath.trim();
    if (!clean) return clean;
    if (isAbsolute(clean)) return clean;
    const inWorkspace = resolve(workspaceDir, clean);
    if (existsSync(inWorkspace)) return inWorkspace;
    return resolve(clean);
  };

  const writeTopic = (def: TopicDefinition, commitMsg: string): void => {
    mkdirSync(def.dir, { recursive: true });
    const topicPath = join(def.dir, "TOPIC.md");
    const memoryPath = join(def.dir, "MEMORY.md");
    if (isSymlinkPath(topicPath)) {
      throw new Error(`Refusing to write ${topicPath} through a symbolic link`);
    }
    writeFileSync(topicPath, serializeTopicMarkdown(def), "utf8");
    const relFiles = [`topics/${def.slug}/TOPIC.md`];
    if (!existsSync(memoryPath)) {
      writeFileSync(memoryPath, `# ${def.name} — Memory\n`, "utf8");
      relFiles.push(`topics/${def.slug}/MEMORY.md`);
    }
    commitWorkspaceChange(workspaceDir, commitMsg, relFiles);
  };

  const createSubbotChat = async (params: {
    readonly name: string;
    readonly brief?: string;
    readonly imagePath?: string;
    readonly avatarPackPath?: string;
    readonly ownerAddr: string;
    readonly ownerContactId?: number;
  }): Promise<{ readonly slug: string; readonly name: string; readonly chatId: number; readonly alreadyExists?: boolean }> => {
    if (!messenger.createTopicChat) {
      throw new Error("Topic channel creation is not supported by this transport.");
    }
    const name = params.name.trim();
    if (!name || name.length > 80) {
      throw new Error("Topic name must be between 1 and 80 characters.");
    }
    const existing = listAll();
    const duplicate = existing.find(
      (t) => !t.archived && t.name.toLowerCase() === name.toLowerCase(),
    );
    if (duplicate) {
      return {
        alreadyExists: true,
        slug: duplicate.slug,
        name: duplicate.name,
        chatId: duplicate.chatId,
      };
    }

    const resolvedImage = params.imagePath?.trim() ? resolveImagePath(params.imagePath) : undefined;
    const chatId = await messenger.createTopicChat(
      name,
      params.ownerAddr,
      resolvedImage,
      params.ownerContactId,
    );
    const slug = slugifyTopicName(name, new Set(existing.map((t) => t.slug)));
    const dir = join(topicsDir, slug);
    const brief = params.brief?.trim() ?? "";
    const welcome = `Hi, I'm ${name}.`;
    // Promote the group first so a failed send never leaves an orphan TOPIC.md blocking retries.
    await messenger.sendText(chatId, welcome);

    if (params.avatarPackPath?.trim() && messenger.sendBotAvatarPack) {
      const resolvedPack = resolveImagePath(params.avatarPackPath);
      await messenger.sendBotAvatarPack(chatId, resolvedPack).catch(() => {});
    }

    const def: TopicDefinition = {
      slug,
      name,
      chatId,
      dir,
      createdAt: new Date(nowFn()).toISOString(),
      brief,
    };
    writeTopic(def, `topics: create ${slug}`);
    return { slug, name, chatId };
  };

  const topicCreateTool = defineTool({
    name: "topic_create",
    description:
      "Create a new private 2-member subbot / topic chat (only you and the owner) in Delta Chat with its own name, avatar, conversation history, persona/brief, and memory folder.",
    parameters: TopicCreateParams,
    execute: async (args: Static<typeof TopicCreateParams>, api) => {
      if (!messenger.createTopicChat) {
        return {
          output: [{ type: "text", text: "Topic channel creation is not supported by this transport." }],
          isError: true,
        };
      }
      const name = args.name.trim();
      if (!name || name.length > 80) {
        return {
          output: [{ type: "text", text: "Topic name must be between 1 and 80 characters." }],
          isError: true,
        };
      }

      const currentChatId = await runtimeRef?.resolveChatIdForConversation?.(api.conversationId);
      const ownerAddr =
        (currentChatId !== undefined ? await messenger.getChatOwnerAddr?.(currentChatId) : null) ??
        opts?.defaultOwnerAddr ??
        null;
      const ownerContactId =
        (currentChatId !== undefined ? await messenger.getChatOwnerContactId?.(currentChatId) : null) ??
        undefined;
      if (!ownerAddr) {
        return {
          output: [{ type: "text", text: "Could not resolve owner address for topic creation." }],
          isError: true,
        };
      }

      const created = await createSubbotChat({
        name,
        brief: args.brief,
        imagePath: args.imagePath,
        avatarPackPath: args.avatarPackPath,
        ownerAddr,
        ownerContactId,
      });
      if (created.alreadyExists) {
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                alreadyExists: true,
                slug: created.slug,
                name: created.name,
                chatId: created.chatId,
              }),
            },
          ],
        };
      }

      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              slug: created.slug,
              name: created.name,
              chatId: created.chatId,
              folder: `topics/${created.slug}`,
            }),
          },
        ],
      };
    },
  });

  const topicListTool = defineTool({
    name: "topic_list",
    description: "List existing topic channels (slug, name, chatId, model override, archived state).",
    parameters: TopicListParams,
    replay: "safe",
    execute: async (args: Static<typeof TopicListParams>) => {
      const includeArchived = args.includeArchived === true;
      const topics = listAll()
        .filter((t) => includeArchived || !t.archived)
        .map((t) => ({
          slug: t.slug,
          name: t.name,
          chatId: t.chatId,
          ...(t.model ? { model: t.model } : {}),
          ...(t.archived ? { archived: true } : {}),
        }));
      return {
        output: [{ type: "text", text: JSON.stringify({ topics }) }],
      };
    },
  });

  const topicReadTool = defineTool({
    name: "topic_read",
    description: "Read another topic channel's brief (TOPIC.md), curated memory (MEMORY.md), and recent activity for cross-topic lookup.",
    parameters: TopicReadParams,
    replay: "safe",
    execute: async (args: Static<typeof TopicReadParams>) => {
      const target = findTopicByRef(listAll(), args.topic);
      if (!target) {
        return {
          output: [{ type: "text", text: `Topic "${args.topic}" not found.` }],
          isError: true,
        };
      }
      const memory = readCappedFile(join(target.dir, "MEMORY.md"), "", MAX_TOPIC_DOC_BYTES);
      const recent = ((await runtimeRef?.getRecentNotifications?.(target.chatId)) ?? []).slice(-6);
      const blocks = [
        `Topic: ${target.name} (slug: ${target.slug}, chatId: ${target.chatId}${target.archived ? ", archived" : ""})`,
        `=== TOPIC.md ===\n${target.brief || "(empty)"}`,
        `=== MEMORY.md ===\n${memory || "(empty)"}`,
      ];
      if (recent.length > 0) {
        blocks.push(
          `=== Recent activity ===\n${recent
            .map((r) => `- [${new Date(r.at).toISOString().slice(0, 16)}Z | ${r.source}] ${r.text}`)
            .join("\n")}`,
        );
      }
      return { output: [{ type: "text", text: blocks.join("\n\n") }] };
    },
  });

  const topicUpdateTool = defineTool({
    name: "topic_update",
    description:
      "Update an existing topic channel's name, group profile photo (imagePath), brief (TOPIC.md), curated memory (append a bullet to MEMORY.md), or per-topic model override. Defaults to the current topic channel.",
    parameters: TopicUpdateParams,
    execute: async (args: Static<typeof TopicUpdateParams>, api) => {
      const topics = listAll();
      let target: TopicDefinition | undefined;
      if (args.topic?.trim()) {
        target = findTopicByRef(topics, args.topic);
      } else {
        const currentChatId = await runtimeRef?.resolveChatIdForConversation?.(api.conversationId);
        if (currentChatId !== undefined) {
          target = topics.find((t) => t.chatId === currentChatId);
        }
      }
      if (!target) {
        return {
          output: [{ type: "text", text: "Topic not found (specify `topic` or run inside a topic channel)." }],
          isError: true,
        };
      }

      const nextImagePath = args.imagePath?.trim() ? resolveImagePath(args.imagePath) : undefined;
      if (nextImagePath && !messenger.setChatImage) {
        return {
          output: [{ type: "text", text: "Changing the topic group photo is not supported by this transport." }],
          isError: true,
        };
      }

      let updatedImage = false;
      if (nextImagePath && messenger.setChatImage) {
        await messenger.setChatImage(target.chatId, nextImagePath);
        updatedImage = true;
      }

      let updatedAvatarPack = false;
      const nextAvatarPackPath = args.avatarPackPath?.trim() ? resolveImagePath(args.avatarPackPath) : undefined;
      if (nextAvatarPackPath) {
        if (!messenger.sendBotAvatarPack) {
          return {
            output: [{ type: "text", text: "Publishing an animated avatar pack is not supported by this transport." }],
            isError: true,
          };
        }
        const msgId = await messenger.sendBotAvatarPack(target.chatId, nextAvatarPackPath);
        if (msgId === null) {
          return {
            output: [{ type: "text", text: `Invalid or unreadable .avatar.xdc pack at ${nextAvatarPackPath}` }],
            isError: true,
          };
        }
        updatedAvatarPack = true;
      }

      const nextName = args.name?.trim() || target.name;
      if (nextName !== target.name && messenger.renameChat) {
        await messenger.renameChat(target.chatId, nextName);
      }

      let nextModel = target.model;
      if (args.model !== undefined) {
        nextModel = args.model.trim() || undefined;
      }

      const updated: TopicDefinition = {
        ...target,
        name: nextName,
        ...(nextModel ? { model: nextModel } : { model: undefined }),
        brief: args.brief !== undefined ? args.brief.trim() : target.brief,
      };
      writeTopic(updated, `topics: update ${updated.slug}`);

      let appendedMemory: string | undefined;
      if (args.memoryAppend !== undefined) {
        const cleanBullet = args.memoryAppend.replace(/\r?\n/g, " ").trim().replace(/^[-*]\s*/, "");
        if (cleanBullet) {
          const memoryPath = join(updated.dir, "MEMORY.md");
          if (isSymlinkPath(memoryPath)) {
            return {
              output: [{ type: "text", text: "Refusing to write topic MEMORY.md through a symbolic link." }],
              isError: true,
            };
          }
          const existingMem = existsSync(memoryPath)
            ? readFileSync(memoryPath, "utf8").trimEnd()
            : `# ${updated.name} — Memory`;
          const nextMem = `${existingMem}\n- ${cleanBullet}\n`;
          if (Buffer.byteLength(nextMem, "utf8") > MAX_TOPIC_DOC_BYTES) {
            return {
              output: [
                {
                  type: "text",
                  text: `Cannot update topic MEMORY.md: would exceed ${MAX_TOPIC_DOC_BYTES} bytes.`,
                },
              ],
              isError: true,
            };
          }
          writeFileSync(memoryPath, nextMem, "utf8");
          commitWorkspaceChange(workspaceDir, `topics(${updated.slug}): memory update`, [
            `topics/${updated.slug}/MEMORY.md`,
          ]);
          appendedMemory = cleanBullet;
        }
      }

      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              slug: updated.slug,
              name: updated.name,
              ...(updatedImage ? { imageUpdated: true } : {}),
              ...(updatedAvatarPack ? { avatarPackUpdated: true } : {}),
              ...(updated.model ? { model: updated.model } : {}),
              ...(appendedMemory ? { memoryAppended: appendedMemory } : {}),
            }),
          },
        ],
      };
    },
  });

  const topicArchiveTool = defineTool({
    name: "topic_archive",
    description: "Archive or unarchive a topic channel (reversible; never deletes data or leaves the group).",
    parameters: TopicArchiveParams,
    execute: async (args: Static<typeof TopicArchiveParams>) => {
      const target = findTopicByRef(listAll(), args.topic);
      if (!target) {
        return {
          output: [{ type: "text", text: `Topic "${args.topic}" not found.` }],
          isError: true,
        };
      }
      const updated: TopicDefinition = {
        ...target,
        archived: args.archived ? true : undefined,
      };
      writeTopic(updated, `topics: ${args.archived ? "archive" : "unarchive"} ${updated.slug}`);
      if (messenger.archiveChat) {
        await messenger.archiveChat(updated.chatId, args.archived).catch(() => {});
      }
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, slug: updated.slug, name: updated.name, archived: args.archived }),
          },
        ],
      };
    },
  });

  const extension = defineExtension({
    name: "askbot.topics",
    tools: [topicCreateTool, topicListTool, topicReadTool, topicUpdateTool, topicArchiveTool],
    sections: [
      section("topic", async (input) => {
        const chatId = await runtimeRef?.resolveChatIdForConversation?.(input.conversationId);
        if (chatId === undefined) return undefined;
        const all = listAll();
        const topic = all.find((t) => t.chatId === chatId);
        if (!topic) return undefined;

        const topicMemory = readCappedFile(join(topic.dir, "MEMORY.md"), "", MAX_TOPIC_DOC_BYTES);
        const others = all
          .filter((t) => !t.archived && t.chatId !== chatId)
          .map((t) => `${t.name} (${t.slug})`);

        const lines = [
          `You are the subbot "${topic.name}" (slug: ${topic.slug}, folder: topics/${topic.slug}).`,
          "Adopt this subbot's name, role, and brief as your identity and voice in this chat (overriding the parent bot's display name and persona). Immutable system rules, tools, and owner permissions still apply; store subbot-specific facts in this subbot's memory via `topic_update` (memoryAppend) and use `topic_read` when the owner asks about another subbot.",
        ];
        if (topic.brief) {
          lines.push("<topic_brief>", topic.brief, "</topic_brief>");
        } else {
          lines.push(
            "This topic channel has no brief yet. Infer its purpose from its name and the owner's messages, and save a short brief with `topic_update` once clear.",
          );
        }
        if (topicMemory) {
          lines.push("<topic_memory>", topicMemory, "</topic_memory>");
        }
        if (others.length > 0) {
          lines.push(`Other active topic channels: ${others.join(", ")}`);
        }
        return lines.join("\n");
      }),
    ],
  });

  return {
    name: "topics",
    extension,
    policies: {
      topic_create: { risk: "read" },
      topic_list: { risk: "read" },
      topic_read: { risk: "read" },
      topic_update: { risk: "read" },
      topic_archive: { risk: "read" },
    },
    start: async (runtime) => {
      runtimeRef = runtime;
      return async () => {
        runtimeRef = undefined;
      };
    },
    onIncomingChat: async ({ chatId, chatKind, chatName }) => {
      if (chatKind !== "topic") return;
      if (byChatId(chatId)) return;
      const existing = listAll();
      const displayName = chatName?.trim() || `Topic ${chatId}`;
      const slug = slugifyTopicName(displayName, new Set(existing.map((t) => t.slug)));
      const dir = join(topicsDir, slug);
      const def: TopicDefinition = {
        slug,
        name: displayName,
        chatId,
        dir,
        createdAt: new Date(nowFn()).toISOString(),
        brief: "",
      };
      writeTopic(def, `topics: auto-adopt ${slug}`);
    },
    isTopicChat: (chatId) => byChatId(chatId) !== undefined,
    resolveTopicChatId: (ref) => findTopicByRef(listAll(), ref)?.chatId,
    getTopicByChatId: (chatId) => byChatId(chatId),
    modelForChat: (chatId) => byChatId(chatId)?.model,
    setTopicModel: (chatId, modelSpec) => {
      const target = byChatId(chatId);
      if (!target) return false;
      const clean = modelSpec?.trim() || undefined;
      writeTopic(
        { ...target, model: clean },
        `topics(${target.slug}): set model ${clean ?? "default"}`,
      );
      return true;
    },
    createSubbotChat,
    archiveTopicByChatId: async (chatId) => {
      const target = byChatId(chatId);
      if (!target) return false;
      const updated: TopicDefinition = { ...target, archived: true };
      writeTopic(updated, `topics: archive ${updated.slug}`);
      if (messenger.archiveChat) {
        await messenger.archiveChat(updated.chatId, true).catch(() => {});
      }
      return true;
    },
  };
}
