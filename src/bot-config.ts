import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_BOT_CONFIG_COMMAND_OPTIONS,
  MAX_BOT_CONFIG_COMMANDS,
  MAX_BOT_CONFIG_PERMISSIONS,
  MAX_DOC_CONTENT_CODE_POINTS,
  MAX_ROUTINE_PROMPT_CODE_POINTS,
  parseIncomingBotConfigAction,
  sanitizeBotConfigText as sanitizeText,
  type BotConfigAction,
  type BotConfigCommand,
  type BotConfigDocument,
  type BotConfigPermission,
  type BotConfigRoutine,
  type BotConfigRoutineDetail,
  type BotConfigRoutineLastStatus,
  type BotConfigRoutineScheduleSpec,
  type BotConfigSetting,
  type BotConfigSnapshot,
} from "agent-chat-controls";
import {
  MAX_UPDATE_BYTES as MAX_BOT_CONFIG_UPDATE_BYTES,
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
} from "webxdc-native";
import {
  isSymlinkPath,
  MAX_STYLE_BYTES,
  MAX_STYLE_CHARS,
  validateStyleContent,
} from "./modules/identity.ts";
import {
  computeRoutineRev,
  deleteRoutineFile,
  formatRoutineSchedule,
  getSystemDefaultTimeZone,
  loadRoutines,
  setRoutineEnabled,
  updateRoutineFile,
  type RoutineDefinition,
  type RoutineRuntimeState,
} from "./modules/routines.ts";

export {
  MAX_BOT_CONFIG_COMMAND_OPTIONS,
  MAX_BOT_CONFIG_COMMANDS,
  MAX_BOT_CONFIG_PERMISSIONS,
  MAX_BOT_CONFIG_UPDATE_BYTES,
  MAX_DOC_CONTENT_CODE_POINTS,
  MAX_ROUTINE_PROMPT_CODE_POINTS,
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
  parseIncomingBotConfigAction,
  type BotConfigAction,
  type BotConfigCommand,
  type BotConfigDocument,
  type BotConfigPermission,
  type BotConfigRoutine,
  type BotConfigRoutineDetail,
  type BotConfigRoutineLastStatus,
  type BotConfigRoutineScheduleSpec,
  type BotConfigSetting,
  type BotConfigSnapshot,
};

const ALLOWED_DOCS: ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly editable: boolean;
  readonly maxChars?: number;
  readonly maxBytes?: number;
}> = [
  { id: "soul", name: "Personality", file: "SOUL.md", editable: true },
  { id: "style", name: "Writing style", file: "STYLE.md", editable: true, maxChars: MAX_STYLE_CHARS, maxBytes: MAX_STYLE_BYTES },
  { id: "memory", name: "Memory", file: "MEMORY.md", editable: true },
];

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const CTRL_MULTI_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;

function computeRev(content: string): string {
  return `r-${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8)}`;
}

function formatRoutineLabel(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ")
    .slice(0, 60);
}

export function sanitizeBotConfigCommands(rawCommands?: readonly BotConfigCommand[]): BotConfigCommand[] {
  const commands: BotConfigCommand[] = [];
  const seenNames = new Set<string>();
  for (const raw of rawCommands ?? []) {
    if (typeof raw.name !== "string" || !ID_RE.test(raw.name)) continue;
    const lower = raw.name.toLowerCase();
    if (seenNames.has(lower)) continue;
    seenNames.add(lower);

    const description =
      raw.description !== undefined
        ? sanitizeText(raw.description, { min: 0, max: 100 }) ?? undefined
        : undefined;
    const args =
      raw.args !== undefined
        ? sanitizeText(raw.args, { min: 1, max: 60 }) ?? undefined
        : undefined;

    let options: string[] | undefined;
    if (Array.isArray(raw.options)) {
      const seenOpt = new Set<string>();
      const cleaned: string[] = [];
      for (const opt of raw.options) {
        const s = sanitizeText(opt, { min: 1, max: 40 });
        if (!s) continue;
        const optLower = s.toLowerCase();
        if (seenOpt.has(optLower)) continue;
        seenOpt.add(optLower);
        cleaned.push(s);
        if (cleaned.length >= MAX_BOT_CONFIG_COMMAND_OPTIONS) break;
      }
      if (cleaned.length > 0) options = cleaned;
    }

    commands.push({
      name: raw.name,
      ...(description ? { description } : {}),
      ...(args ? { args } : {}),
      ...(options ? { options } : {}),
    });
    if (commands.length >= MAX_BOT_CONFIG_COMMANDS) break;
  }
  return commands;
}

function summarizeRoutinePrompt(prompt: string): string | undefined {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  const cleaned = sanitizeText(firstLine, { min: 1, max: 120 });
  if (cleaned) return cleaned;
  const trimmed = Array.from(firstLine.replace(CTRL_SINGLE_RE, "").replace(BIDI_RE, "").trim())
    .slice(0, 119)
    .join("")
    .trim();
  return trimmed ? `${trimmed}…` : undefined;
}

export function buildWorkspaceConfigSnapshot(
  workspaceDir: string,
  opts: {
    seq: number;
    title?: string;
    state?: "open" | "closed";
    notice?: string;
    settings?: readonly BotConfigSetting[];
    permissions?: readonly BotConfigPermission[];
    commands?: readonly BotConfigCommand[];
    routineStates?: Readonly<Record<string, RoutineRuntimeState>>;
    routineDetailId?: string;
    defaultTz?: string;
    topic?: { readonly slug: string; readonly name: string; readonly chatId: number; readonly dir: string };
    isTopicChat?: (chatId: number) => boolean;
  },
): BotConfigSnapshot {
  const title = sanitizeText(opts.title ?? "Bot settings", { min: 1, max: 80 }) ?? "Bot settings";
  const notice = opts.notice ? sanitizeText(opts.notice, { min: 1, max: 200 }) ?? undefined : undefined;
  const state = opts.state ?? "open";

  if (state === "closed") {
    return {
      v: 1,
      seq: opts.seq,
      state: "closed",
      title,
      ...(notice ? { notice } : {}),
      documents: [],
      routines: [],
      settings: [],
    };
  }

  const seenSettingIds = new Set<string>();
  const settings: BotConfigSetting[] = [];
  for (const rawSetting of opts.settings ?? []) {
    if (!ID_RE.test(rawSetting.id) || seenSettingIds.has(rawSetting.id)) continue;
    const label = sanitizeText(rawSetting.label, { min: 1, max: 60 });
    if (!label) continue;
    if (rawSetting.kind === "toggle" && typeof rawSetting.value === "boolean") {
      seenSettingIds.add(rawSetting.id);
      settings.push({ id: rawSetting.id, label, kind: "toggle", value: rawSetting.value });
    } else if (rawSetting.kind === "select" && Array.isArray(rawSetting.options)) {
      const options = Array.from(
        new Set(
          rawSetting.options
            .map((o) => sanitizeText(o, { min: 1, max: 40 }))
            .filter((o): o is string => o !== null),
        ),
      ).slice(0, 8);
      if (options.length < 2) continue;
      const value =
        typeof rawSetting.value === "string" && options.includes(rawSetting.value)
          ? rawSetting.value
          : options[0]!;
      let optionLabels: Record<string, string> | undefined;
      if (rawSetting.optionLabels && typeof rawSetting.optionLabels === "object") {
        const cleaned: Record<string, string> = {};
        for (const opt of options) {
          const rawLabel = rawSetting.optionLabels[opt];
          if (typeof rawLabel !== "string") continue;
          const cleanLabel = sanitizeText(rawLabel, { min: 1, max: 120 });
          if (cleanLabel) cleaned[opt] = cleanLabel;
        }
        if (Object.keys(cleaned).length > 0) {
          optionLabels = cleaned;
        }
      }
      seenSettingIds.add(rawSetting.id);
      settings.push({
        id: rawSetting.id,
        label,
        kind: "select",
        value,
        options,
        ...(optionLabels ? { optionLabels } : {}),
      });
    }
    if (settings.length >= 8) break;
  }

  const seenPermissionIds = new Set<string>();
  const permissions: BotConfigPermission[] = [];
  // Global always-allow grants belong to the parent bot; omit them from subbot config cards.
  for (const rawPerm of opts.topic ? [] : opts.permissions ?? []) {
    if (!ID_RE.test(rawPerm.id) || seenPermissionIds.has(rawPerm.id)) continue;
    const label = sanitizeText(rawPerm.label, { min: 1, max: 60 });
    if (!label) continue;
    const grantedAt = rawPerm.grantedAt ? sanitizeText(rawPerm.grantedAt, { min: 1, max: 40 }) ?? undefined : undefined;
    seenPermissionIds.add(rawPerm.id);
    permissions.push({ id: rawPerm.id, label, ...(grantedAt ? { grantedAt } : {}) });
    if (permissions.length >= MAX_BOT_CONFIG_PERMISSIONS) break;
  }

  const loadedRoutines = loadRoutines(join(workspaceDir, "routines"), {
    defaultTz: opts.defaultTz ?? getSystemDefaultTimeZone(),
  }).filter((r) => {
    if (opts.topic) {
      return r.ownerChatId === opts.topic.chatId;
    }
    if (opts.isTopicChat && r.ownerChatId !== undefined) {
      return !opts.isTopicChat(r.ownerChatId);
    }
    return true;
  });
  const seenRoutineIds = new Set<string>();
  const routines: BotConfigRoutine[] = loadedRoutines
    .filter((r) => ID_RE.test(r.id) && !seenRoutineIds.has(r.id) && (seenRoutineIds.add(r.id), true))
    .slice(0, 12)
    .map((r) => {
      const rt = opts.routineStates?.[r.id];
      const summary = summarizeRoutinePrompt(r.prompt);
      const nextRunAt = rt && Number.isFinite(rt.nextAt) && rt.nextAt > 0 ? new Date(rt.nextAt).toISOString() : undefined;
      const lastRunAt = rt && rt.lastAt && Number.isFinite(rt.lastAt) ? new Date(rt.lastAt).toISOString() : undefined;
      const lastError = rt?.lastError
        ? sanitizeText(rt.lastError, { min: 1, max: 160 }) ??
          Array.from(rt.lastError.replace(CTRL_SINGLE_RE, "").replace(BIDI_RE, "").trim()).slice(0, 159).join("")
        : undefined;
      return {
        id: r.id,
        label: formatRoutineLabel(r.id),
        schedule: formatRoutineSchedule(r),
        enabled: r.enabled,
        canRunNow: true,
        canEdit: true,
        canDelete: true,
        ...(summary ? { summary } : {}),
        rev: computeRoutineRev(r.contentHash),
        ...(r.schedule.kind === "daily" && r.schedule.times && r.schedule.times.length > 1
          ? {}
          : { spec: r.schedule }),
        ...(nextRunAt ? { nextRunAt } : {}),
        ...(lastRunAt ? { lastRunAt } : {}),
        ...(rt?.lastStatus ? { lastStatus: rt.lastStatus } : {}),
        ...(lastError ? { lastError } : {}),
        ...(rt && Number.isInteger(rt.failStreak) && rt.failStreak >= 0 ? { failStreak: rt.failStreak } : {}),
        ...(rt && Number.isInteger(rt.runs) && rt.runs >= 0 ? { runs: rt.runs } : {}),
      };
    });

  let routineDetail: BotConfigRoutineDetail | undefined;
  if (opts.routineDetailId) {
    const match = loadedRoutines.find((r) => r.id === opts.routineDetailId);
    if (match) {
      const normalized = match.prompt.replace(/\r\n?/g, "\n").replace(CTRL_MULTI_RE, "").replace(BIDI_RE, "");
      const cps = Array.from(normalized);
      const fitsLimit = cps.length <= MAX_ROUTINE_PROMPT_CODE_POINTS;
      routineDetail = {
        id: match.id,
        rev: computeRoutineRev(match.contentHash),
        prompt: fitsLimit ? normalized : cps.slice(0, MAX_ROUTINE_PROMPT_CODE_POINTS).join(""),
        editable: fitsLimit,
      };
    }
  }

  const commands = sanitizeBotConfigCommands(opts.commands);

  // Load allowlisted docs and fit within the 8,192 UTF-8 byte update limit.
  const docSpecs: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly filePath: string;
    readonly editable: boolean;
    readonly maxChars?: number;
    readonly maxBytes?: number;
  }> = opts.topic
    ? [
        { id: "topic", name: "TOPIC.md", filePath: join(opts.topic.dir, "TOPIC.md"), editable: false },
        { id: "memory", name: "MEMORY.md", filePath: join(opts.topic.dir, "MEMORY.md"), editable: false },
      ]
    : ALLOWED_DOCS.map((spec) => ({
        id: spec.id,
        name: spec.name,
        filePath: join(workspaceDir, spec.file),
        editable: spec.editable,
        maxChars: spec.maxChars,
        maxBytes: spec.maxBytes,
      }));

  const rawDocs: BotConfigDocument[] = [];
  for (const spec of docSpecs) {
    const filePath = spec.filePath;
    const symlink = isSymlinkPath(filePath);
    const raw = !symlink && existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const normalized = raw.replace(/\r\n?/g, "\n").replace(CTRL_MULTI_RE, "").replace(BIDI_RE, "");
    const cps = Array.from(normalized);
    const maxChars = spec.maxChars ?? MAX_DOC_CONTENT_CODE_POINTS;
    const fitsBytes = spec.maxBytes === undefined || Buffer.byteLength(normalized, "utf8") <= spec.maxBytes;
    const fitsLimit = !symlink && cps.length <= maxChars && fitsBytes && normalized === raw.replace(/\r\n?/g, "\n");
    const content = cps.length <= maxChars
      ? normalized
      : cps.slice(0, maxChars).join("");
    rawDocs.push({
      id: spec.id,
      name: spec.name,
      rev: computeRev(raw),
      editable: spec.editable && fitsLimit,
      content,
    });
  }

  // Ensure serialized envelope stays <= 8,192 UTF-8 bytes deterministically even in worst case
  // (12 routines + 20 permissions + 3 docs + 20 commands + routineDetail).
  const documents: BotConfigDocument[] = [...rawDocs];
  const fittedCommands: BotConfigCommand[] = commands.map((c) => ({
    ...c,
    ...(c.options ? { options: [...c.options] } : {}),
  }));
  const fittedRoutines: BotConfigRoutine[] = routines.map((r) => ({ ...r }));
  const fittedPermissions: BotConfigPermission[] = permissions.map((p) => ({ ...p }));
  let fittedDetail = routineDetail;
  for (let guard = 0; guard < 128; guard += 1) {
    const candidate: BotConfigSnapshot & { readonly subbot?: boolean } = {
      v: 1,
      seq: opts.seq,
      state: "open",
      title,
      ...(opts.topic ? { subbot: true } : {}),
      ...(notice ? { notice } : {}),
      documents,
      routines: fittedRoutines,
      ...(fittedDetail ? { routineDetail: fittedDetail } : {}),
      ...(fittedPermissions.length > 0 ? { permissions: fittedPermissions } : {}),
      settings,
      ...(fittedCommands.length > 0 ? { commands: fittedCommands } : {}),
    };
    const bytes = Buffer.byteLength(
      JSON.stringify(buildBotConfigEnvelope(candidate, { isOpening: opts.seq === 1 })),
      "utf8",
    );
    if (bytes <= MAX_BOT_CONFIG_UPDATE_BYTES) {
      return candidate;
    }
    // 1. Trim commands metadata/options first (lowest impact on editing).
    const withOptionsIdx = fittedCommands.findIndex((c) => c.options && c.options.length > 0);
    if (withOptionsIdx !== -1) {
      const { options: _dropped, ...rest } = fittedCommands[withOptionsIdx]!;
      fittedCommands[withOptionsIdx] = rest;
      continue;
    }
    const withMetaIdx = fittedCommands.findIndex((c) => c.description || c.args);
    if (withMetaIdx !== -1) {
      fittedCommands[withMetaIdx] = { name: fittedCommands[withMetaIdx]!.name };
      continue;
    }
    if (fittedCommands.length > 0) {
      fittedCommands.pop();
      continue;
    }
    // 2. Trim optional routine metadata (lastError, then summary) before truncating editable docs.
    const withErrIdx = fittedRoutines.findIndex((r) => r.lastError !== undefined);
    if (withErrIdx !== -1) {
      const { lastError: _dropped, ...rest } = fittedRoutines[withErrIdx]!;
      fittedRoutines[withErrIdx] = rest;
      continue;
    }
    const withSummaryIdx = fittedRoutines.findIndex((r) => r.summary !== undefined);
    if (withSummaryIdx !== -1) {
      const { summary: _dropped, ...rest } = fittedRoutines[withSummaryIdx]!;
      fittedRoutines[withSummaryIdx] = rest;
      continue;
    }
    // 3. Trim largest document content.
    let largestIdx = -1;
    let largestBytes = 0;
    for (let i = 0; i < documents.length; i += 1) {
      const docBytes = Buffer.byteLength(documents[i]!.content, "utf8");
      if (docBytes > largestBytes) {
        largestBytes = docBytes;
        largestIdx = i;
      }
    }
    if (largestIdx !== -1) {
      const target = documents[largestIdx]!;
      const cps = Array.from(target.content);
      const nextCount = Math.max(0, Math.floor(cps.length * 0.5) - 32);
      documents[largestIdx] = {
        ...target,
        editable: false,
        content: cps.slice(0, nextCount).join(""),
      };
      continue;
    }
    // 4. Trim routineDetail prompt if still over budget.
    if (fittedDetail && fittedDetail.prompt.length > 0) {
      const cps = Array.from(fittedDetail.prompt);
      const nextCount = Math.max(0, Math.floor(cps.length * 0.5) - 32);
      fittedDetail = {
        ...fittedDetail,
        editable: false,
        prompt: cps.slice(0, nextCount).join(""),
      };
      continue;
    }
    // 5. Trim tail permissions and secondary routine runtime fields as last resort.
    if (fittedPermissions.length > 0) {
      fittedPermissions.pop();
      continue;
    }
    const withExtraRtIdx = fittedRoutines.findIndex(
      (r) => r.nextRunAt !== undefined || r.lastRunAt !== undefined || r.lastStatus !== undefined,
    );
    if (withExtraRtIdx !== -1) {
      const { nextRunAt: _n, lastRunAt: _l, lastStatus: _s, failStreak: _f, runs: _r, ...rest } =
        fittedRoutines[withExtraRtIdx]!;
      fittedRoutines[withExtraRtIdx] = rest;
      continue;
    }
    if (fittedDetail) {
      fittedDetail = undefined;
      continue;
    }
    break;
  }

  return {
    v: 1,
    seq: opts.seq,
    state: "open",
    title,
    ...(notice ? { notice } : {}),
    documents,
    routines: fittedRoutines,
    ...(fittedDetail ? { routineDetail: fittedDetail } : {}),
    ...(fittedPermissions.length > 0 ? { permissions: fittedPermissions } : {}),
    settings,
    ...(fittedCommands.length > 0 ? { commands: fittedCommands } : {}),
  };
}

export async function applyBotConfigAction(
  workspaceDir: string,
  current: BotConfigSnapshot,
  action: BotConfigAction,
  opts?: {
    onToggleRoutine?: (routineId: string, enabled: boolean) => Promise<void>;
    onRunRoutine?: (routineId: string) => Promise<void>;
    onUpdateRoutine?: (def: RoutineDefinition) => Promise<void>;
    onDeleteRoutine?: (routineId: string) => Promise<void>;
    onRevokePermission?: (
      id: string,
    ) => Promise<{ notice?: string; permissions?: readonly BotConfigPermission[]; settings?: readonly BotConfigSetting[] } | void>;
    onSetSetting?: (
      id: string,
      value: boolean | string,
    ) => Promise<{ notice?: string; settings?: readonly BotConfigSetting[]; permissions?: readonly BotConfigPermission[] } | void>;
    getSettings?: () => readonly BotConfigSetting[];
    getPermissions?: () => readonly BotConfigPermission[];
    getCommands?: () => readonly BotConfigCommand[];
    getRoutineStates?: () => Readonly<Record<string, RoutineRuntimeState>> | undefined;
  },
): Promise<BotConfigSnapshot> {
  const nextSeq = current.seq + 1;
  const currentSettings = () => opts?.getSettings?.() ?? current.settings;
  const currentPermissions = () => opts?.getPermissions?.() ?? current.permissions;
  const currentCommands = () => opts?.getCommands?.() ?? current.commands;
  const currentRoutineStates = () => opts?.getRoutineStates?.();

  if (action.action === "close") {
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      state: "closed",
    });
  }

  if (action.action === "update_document") {
    const spec = ALLOWED_DOCS.find((d) => d.id === action.id);
    if (!spec) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: "Unknown document.",
        settings: currentSettings(),
        permissions: currentPermissions(),
        commands: currentCommands(),
        routineStates: currentRoutineStates(),
      });
    }
    if (!spec.editable) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: `${spec.name} cannot be edited right now.`,
        settings: currentSettings(),
        permissions: currentPermissions(),
        commands: currentCommands(),
        routineStates: currentRoutineStates(),
      });
    }
    const filePath = join(workspaceDir, spec.file);
    if (isSymlinkPath(filePath)) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: `Could not save ${spec.name}.`,
        settings: currentSettings(),
        permissions: currentPermissions(),
        commands: currentCommands(),
        routineStates: currentRoutineStates(),
      });
    }
    const onDisk = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const currentRev = computeRev(onDisk);
    if (currentRev !== action.baseRev) {
      return buildWorkspaceConfigSnapshot(workspaceDir, {
        seq: nextSeq,
        title: current.title,
        notice: `${spec.name} changed recently. Reloaded the latest version.`,
        settings: currentSettings(),
        permissions: currentPermissions(),
        commands: currentCommands(),
        routineStates: currentRoutineStates(),
      });
    }
    let contentToWrite = action.content;
    if (spec.id === "style") {
      const checked = validateStyleContent(action.content, { allowEmpty: true });
      if (!checked.ok) {
        return buildWorkspaceConfigSnapshot(workspaceDir, {
          seq: nextSeq,
          title: current.title,
          notice: checked.error,
          settings: currentSettings(),
          permissions: currentPermissions(),
          commands: currentCommands(),
          routineStates: currentRoutineStates(),
        });
      }
      contentToWrite = checked.content ? `${checked.content}\n` : "";
    }
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(filePath, contentToWrite, "utf8");
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: `Saved ${spec.name}`,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
    });
  }

  if (action.action === "open_routine") {
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
      routineDetailId: action.id,
    });
  }

  if (action.action === "update_routine") {
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    const res = updateRoutineFile(
      join(workspaceDir, "routines"),
      action.id,
      { prompt: action.prompt, schedule: action.spec },
      action.baseRev,
    );
    if (res.ok && opts?.onUpdateRoutine) {
      await opts.onUpdateRoutine(res.def);
    }
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: res.ok ? `Saved ${label}` : res.message,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
      routineDetailId: action.id,
    });
  }

  if (action.action === "toggle_routine") {
    const ok = setRoutineEnabled(join(workspaceDir, "routines"), action.id, action.enabled);
    if (ok && opts?.onToggleRoutine) {
      await opts.onToggleRoutine(action.id, action.enabled);
    }
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: ok
        ? `${action.enabled ? "Enabled" : "Paused"} ${label}`
        : `Routine ${label} not found.`,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
      routineDetailId: current.routineDetail?.id === action.id ? action.id : undefined,
    });
  }

  if (action.action === "delete_routine") {
    const ok = deleteRoutineFile(join(workspaceDir, "routines"), action.id);
    if (ok && opts?.onDeleteRoutine) {
      await opts.onDeleteRoutine(action.id);
    }
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: ok ? `Deleted ${label}` : `Routine ${label} not found.`,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
    });
  }

  if (action.action === "run_routine") {
    const label = current.routines.find((r) => r.id === action.id)?.label ?? action.id;
    if (opts?.onRunRoutine) {
      await opts.onRunRoutine(action.id);
    }
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: `Started ${label}`,
      settings: currentSettings(),
      permissions: currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
      routineDetailId: current.routineDetail?.id === action.id ? action.id : undefined,
    });
  }

  if (action.action === "revoke_permission") {
    const perm = current.permissions?.find((p) => p.id === action.id);
    const result = opts?.onRevokePermission ? await opts.onRevokePermission(action.id) : undefined;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: result?.notice ?? `Revoked ${perm?.label ?? action.id}`,
      settings: result?.settings ?? currentSettings(),
      permissions: result?.permissions ?? currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
    });
  }

  if (action.action === "set_setting") {
    const setting = current.settings.find((s) => s.id === action.id);
    const result = opts?.onSetSetting
      ? await opts.onSetSetting(action.id, action.value)
      : undefined;
    return buildWorkspaceConfigSnapshot(workspaceDir, {
      seq: nextSeq,
      title: current.title,
      notice: result?.notice ?? `Updated ${setting?.label ?? action.id}`,
      settings: result?.settings ?? currentSettings(),
      permissions: result?.permissions ?? currentPermissions(),
      commands: currentCommands(),
      routineStates: currentRoutineStates(),
    });
  }

  return buildWorkspaceConfigSnapshot(workspaceDir, {
    seq: nextSeq,
    title: current.title,
    settings: currentSettings(),
    permissions: currentPermissions(),
    commands: currentCommands(),
    routineStates: currentRoutineStates(),
  });
}
