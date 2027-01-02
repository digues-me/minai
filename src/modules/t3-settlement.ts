import { MCP_OUTPUT_MAX_BYTES, type McpClient, type Tool } from "@earendil-works/pi-mcp";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Data = Record<string, unknown>;
type Result = Awaited<ReturnType<McpClient["callTool"]>>;
type Target = { threadId: string; environmentId?: string };

function record(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

function payload(result: Result): Data {
  if (result.isError) return {};
  if (result.structuredContent != null) return record(result.structuredContent);
  const block = result.content?.[0];
  if (result.content?.length === 1 && block?.type === "text") {
    try { return record(JSON.parse(block.text)); } catch { /* Not a T3 response. */ }
  }
  return {};
}

export function settlementTool(tools: readonly Tool[]) {
  for (const name of ["t3_thread_update", "t3_thread_organize"]) {
    const schema = tools.find(t => t.name === name)?.inputSchema;
    const action = record(record(schema?.properties).action);
    if (Array.isArray(action.enum) && action.enum.includes("settle")) return name;
  }
}

function ready(thread: Data, target: Target, runId: string) {
  return thread.threadId === target.threadId && thread.latestRunId === runId &&
    thread.status === "completed" && thread.activeRunId === null &&
    thread.archived === false && thread.settled === false && !thread.movedTo &&
    !thread.readOnly && !thread.blockedOnThreadWait && !thread.snoozed &&
    thread.pendingRequestCount === 0 &&
    // External T3 clients omit empty background work. The delegated wait below is mandatory.
    (thread.pendingBackgroundTasks === undefined ||
      (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length === 0)) &&
    (!thread.pendingQuestionRequestIds || (Array.isArray(thread.pendingQuestionRequestIds) &&
      thread.pendingQuestionRequestIds.length === 0)) &&
    (!thread.pullRequests || (Array.isArray(thread.pullRequests) &&
      !thread.pullRequests.some(pr => record(pr).watching)));
}

function key(server: string, target: Target) {
  return JSON.stringify([server, target.environmentId ?? null, target.threadId]);
}

export const MAX_OWNED_THREADS = 200;

// Launch receipts survive restarts (bounded LRU) so follow-up sends on owned threads can still settle.
// A review is valid for one observed revision.
export class T3Settlement {
  readonly #path: string;
  readonly #maxOwned: number;
  readonly #owned = new Set<string>();
  readonly #ownedConversation = new Map<string, number>();
  readonly #readOnce = new Set<string>();
  readonly #reviews = new Map<string, { runId: string; updatedAt: string; conversationId: number; checking?: boolean }>();

  constructor(path: string, maxOwned = MAX_OWNED_THREADS) {
    this.#path = path;
    this.#maxOwned = Number.isFinite(maxOwned) ? Math.max(1, Math.floor(maxOwned)) : MAX_OWNED_THREADS;
    if (!existsSync(path)) return;
    try {
      const keys: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (Array.isArray(keys)) for (const k of keys) if (typeof k === "string") this.#touchOwned(k);
    } catch { console.warn("Could not load T3 launch receipts. Ignoring prior launches."); }
  }

  #touchOwned(id: string) {
    this.#owned.delete(id);
    this.#owned.add(id);
    while (this.#owned.size > this.#maxOwned) {
      const oldest = this.#owned.values().next().value;
      if (oldest === undefined) break;
      this.#owned.delete(oldest);
      this.#ownedConversation.delete(oldest);
      this.#readOnce.delete(oldest);
      this.#reviews.delete(oldest);
    }
  }

  #save() {
    mkdirSync(dirname(this.#path), { recursive: true });
    const temp = this.#path + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify([...this.#owned]), { mode: 0o600 });
    renameSync(temp, this.#path);
  }

  observe(server: string, tool: string, args: Data, result: Result, conversationId: number, textBytes: number): string | undefined {
    if (!conversationId) return; // A polling probe has no agent reviewing the answer.
    if (!["create_threads", "t3_thread_launch", "t3_thread_send", "t3_thread_read", "t3_thread_wait"].includes(tool)) return;
    const data = payload(result);
    if (tool === "create_threads" && Array.isArray(data.threads)) {
      if (!Array.isArray(args.threads) || args.threads.length !== data.threads.length) return;
      for (const [index, entry] of data.threads.map(record).entries()) {
        const environmentId = record(record(args.threads[index]).target).environmentId;
        if (environmentId != null && typeof environmentId !== "string") continue;
        if (typeof entry.threadId === "string" && entry.threadId.trim() && "runId" in entry) {
          const k = key(server, { threadId: entry.threadId, environmentId: environmentId ?? undefined });
          this.#touchOwned(k);
          this.#ownedConversation.set(k, conversationId);
          this.#readOnce.delete(k);
          this.#reviews.delete(k);
        }
      }
      this.#save();
      return "Read and verify each launched thread independently before reporting success.";
    }
    const threadId = tool === "t3_thread_launch" ? data.threadId : args.threadId;
    if (typeof threadId !== "string" || !threadId.trim()) return;
    const target = { threadId, environmentId: args.environmentId as string | undefined };
    const id = key(server, target);
    if (tool === "t3_thread_launch") {
      if (typeof data.projectId !== "string" || !data.projectId || !("runId" in data)) return;
      this.#touchOwned(id);
      this.#ownedConversation.set(id, conversationId);
      this.#readOnce.delete(id);
      this.#reviews.delete(id);
      this.#save();
      return "Follow this launch through completion. Wait for it with t3_wait_run, read its final answer in one call with t3_thread_read passing maxCharsPerItem: 15000 (without itemId) before reporting success, and call verify_t3_completion when verified.";
    }
    if (!this.#owned.has(id)) return;
    if (tool === "t3_thread_send") {
      const hasSendReceipt = "runId" in data || "taskId" in data || data.queued === true || data.steered === true;
      if (result.isError || !hasSendReceipt || (data.threadId != null && data.threadId !== threadId)) return;
      this.#reviews.delete(id);
      this.#readOnce.delete(id);
      this.#ownedConversation.set(id, conversationId);
      this.#touchOwned(id);
      this.#save();
      return "Follow this follow-up run through completion. Wait for it with t3_wait_run, read its final answer in one call with t3_thread_read passing maxCharsPerItem: 15000 (without itemId) before reporting success, and call verify_t3_completion when verified.";
    }
    this.#reviews.delete(id);
    if (tool === "t3_thread_wait" && data.status === "completed" && data.timedOut === false && !data.next) {
      return "Read the full final answer with t3_thread_read passing maxCharsPerItem: 15000 (without itemId) and verify the whole assignment. A finished run alone is insufficient.";
    }
    if (tool !== "t3_thread_read" || args.textOffset || !Array.isArray(data.items)) return;
    const thread = record(data.thread);
    const runId = thread.latestRunId;
    const last = data.items.map(record).sort((a, b) => Number(b.position) - Number(a.position))[0];
    const isTruncated = textBytes > MCP_OUTPUT_MAX_BYTES || Boolean(last?.textTruncated);
    const isPartial = data.hasMore !== false || Boolean(args.itemId) || args.beforePosition != null;
    if (typeof runId !== "string" || !runId || typeof thread.updatedAt !== "string" ||
        !ready(thread, target, runId)) {
      if (thread.threadId === target.threadId && thread.activeRunId === null && thread.status !== "running" &&
          !isTruncated && !isPartial) {
        this.#readOnce.add(id);
      }
      return;
    }
    if (isTruncated) {
      return "The answer may be truncated. Call t3_thread_read with threadId and maxCharsPerItem: 15000 (without itemId) before verifying.";
    }
    if (isPartial) {
      return "Read the latest messages with t3_thread_read passing threadId and maxCharsPerItem: 15000 (without itemId or beforePosition) before calling verify_t3_completion.";
    }
    if (!last || last.runId !== runId || last.type !== "assistant_message" ||
        (last.sourceThreadId !== undefined && last.sourceThreadId !== threadId) ||
        (last.status !== undefined && last.status !== "completed") ||
        last.nextTextOffset != null || last.visibility === "inherited" ||
        typeof last.text !== "string" || !last.text.trim()) return;
    this.#readOnce.add(id);
    this.#reviews.set(id, { runId, updatedAt: thread.updatedAt, conversationId });
    return "Check the final answer against the entire request and all subsequent instructions. " +
      "If and only if verified complete, call verify_t3_completion now with server, threadId, " +
      "environmentId if supplied, runId and verification evidence. Never do so for blocked work, " +
      "missing input, unverified results or outstanding follow-up (including outside T3).";
  }

  async verify(server: string, target: Target, runId: string, client: McpClient, tool: string, conversationId: number) {
    const id = key(server, target);
    const review = this.#reviews.get(id);
    if (!conversationId || !this.#owned.has(id) || !review || review.runId !== runId || review.conversationId !== conversationId) {
      throw Error("No matching T3 launch and final answer review.");
    }
    if (review.checking) throw Error("Verification already attempted. Read the latest answer again before retrying.");
    review.checking = true;
    const wait = payload(await client.callTool("t3_thread_wait", {
      ...target, runId, untilDelegatedWorkSettled: true, timeoutMs: 1000,
    }));
    const final = record(wait.resultRun);
    if (wait.threadId !== target.threadId || wait.runId !== runId || wait.status !== "completed" ||
        wait.timedOut !== false || wait.next || final.runId !== runId || final.status !== "completed") {
      throw Error("T3 has not confirmed completion of all delegated work.");
    }
    const read = async () => record(payload(await client.callTool("t3_thread_read", {
      ...target, limit: 1, runLimit: 1,
    })).thread);
    const before = await read();
    if (!ready(before, target, runId) || before.updatedAt !== review.updatedAt || this.#reviews.get(id) !== review) {
      throw Error("T3 thread changed or still has pending work.");
    }
    const result = payload(await client.callTool(tool, { ...target, action: "settle" }));
    if (!Number.isSafeInteger(result.sequence) || Number(result.sequence) < 0 ||
        (result.threadId != null && result.threadId !== target.threadId) ||
        (result.action != null && result.action !== "settle")) throw Error("T3 did not acknowledge settle.");
    const after = await read();
    if (after.threadId !== target.threadId || after.latestRunId !== runId ||
        after.settled !== true || after.archived !== false || after.activeRunId !== null || after.status !== "completed") throw Error("T3 settle could not be verified.");
    this.#reviews.delete(id);
    this.#ownedConversation.delete(id);
    this.#readOnce.delete(id);
  }

  hasPendingLaunchForConversation(conversationId: number): boolean {
    if (!conversationId) return false;
    for (const [id, convId] of this.#ownedConversation.entries()) {
      if (convId === conversationId && this.#owned.has(id) && !this.#readOnce.has(id)) {
        return true;
      }
    }
    return false;
  }
}
