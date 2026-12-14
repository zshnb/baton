import { createReadStream } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { JsonlRpc, RpcError, type Command, type Params } from "./rpc.ts";
import { decodeBase64Image, extractImageBlocks, formatTurnPrompt, NativeSessionActiveWriterError, NativeSessionReferencedError, NativeSessionUnavailableError, Session, stripImagePayloads, type ContextUsage, type HarnessDriver, type HarnessSession, type HistoryMcpConfig, type LoginOptions, type Model, type PermissionMode, type Probe, type Quota, type SessionOpenOptions, type SkillReference, type TurnInput } from "./session.ts";

const thread = z.object({ thread: z.object({ id: z.string().min(1) }) });
const status = z.object({
  id: z.string(),
  status: z.enum(["completed", "interrupted", "failed"]),
  error: z.object({ message: z.string() }).nullish(),
});
const catalog = z.object({
  data: z.array(z.object({
    id: z.string(), displayName: z.string(), isDefault: z.boolean(), hidden: z.boolean().optional(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })).optional(),
    defaultReasoningEffort: z.string().nullish(),
  })),
  nextCursor: z.string().nullish(),
});
const projectsPage = z.object({
  data: z.array(z.object({ id: z.string(), roots: z.array(z.object({ path: z.string() })) })),
  nextCursor: z.string().nullish(),
});
const userQuestions = z.array(z.object({
  id: z.string(), question: z.string(), isOther: z.boolean().optional(), isSecret: z.boolean().optional(),
  options: z.array(z.object({ label: z.string() })).nullish(),
}));
const agentMessageSeparator = "\n\n";
const quotaBucket = z.object({ primary: z.unknown(), secondary: z.unknown() });
const rateLimits = z.object({
  rateLimits: quotaBucket.optional(),
  rateLimitsByLimitId: z.object({ codex: quotaBucket.optional() }).nullish(),
});
const rateLimitWindow = z.object({
  usedPercent: z.number().nonnegative(),
  windowDurationMins: z.number(),
  resetsAt: z.number().positive().nullish(),
});
const tokenUsage = z.object({
  last: z.object({ totalTokens: z.int().nonnegative() }),
  modelContextWindow: z.int().positive().nullish(),
});
const nativeThreadId = z.uuid();
const rolloutEvent = z.object({
  type: z.literal("event_msg"),
  payload: z.object({ type: z.string(), turn_id: z.string().optional(), info: z.unknown() }),
});
const rolloutUsage = z.object({
  last_token_usage: z.object({ total_tokens: z.int().nonnegative() }),
  model_context_window: z.int().positive().nullish(),
});
function missingThread(error: unknown): boolean {
  return error instanceof RpcError && error.code === -32600 &&
    /no rollout found for thread id|thread not (?:found|loaded)/i.test(error.message);
}

function activeWriter(error: unknown, method: "thread/resume" | "thread/delete", id: string): error is RpcError {
  return error instanceof RpcError && error.message === `${method}: thread ${id} already has an active writer`;
}

function sessionPolicy(cwd: string, mode: PermissionMode) {
  return mode === "full-access"
    ? { cwd, sandbox: "danger-full-access", approvalPolicy: "never" }
    : { cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" };
}

export class CodexDriver implements HarnessDriver {
  readonly kind = "codex";
  #command: Command;
  #home?: string;
  #env?: NodeJS.ProcessEnv;

  constructor(command: Command = ["codex", "app-server", "--stdio"], home?: string) {
    this.#command = command;
    this.#home = home;
    if (home) this.#env = { ...process.env, CODEX_HOME: home };
  }

  async #connect(cwd: string, signal?: AbortSignal, history?: HistoryMcpConfig): Promise<JsonlRpc> {
    const [executable, ...args] = this.#command;
    const key = history && `mcp_servers.${history.serverName}`;
    const command: Command = history ? [executable, ...args,
      "-c", `${key}.url=${JSON.stringify(history.url)}`,
      "-c", `${key}.bearer_token_env_var="BATON_HISTORY_MCP_TOKEN"`,
    ] : this.#command;
    const env = history ? { ...process.env, ...this.#env, BATON_HISTORY_MCP_TOKEN: history.token } : this.#env;
    const rpc = new JsonlRpc(command, cwd, false, { env, signal });
    try {
      await rpc.request("initialize", {
        clientInfo: { name: "baton", title: "Baton", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      rpc.notify("initialized");
      return rpc;
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async probe(cwd: string): Promise<Probe> {
    let rpc: JsonlRpc | undefined;
    try {
      rpc = await this.#connect(cwd);
      const { account } = z.object({
        account: z.object({ type: z.string(), planType: z.string().nullish() }).nullable(),
      }).parse(
        await rpc.request("account/read", { refreshToken: false }),
      );
      const models: Model[] = [];
      let cursor: string | null | undefined;
      const pages = new Set<string>();
      do {
        const page = catalog.parse(await rpc.request("model/list", { cursor, includeHidden: false }));
        for (const entry of page.data) {
          if (entry.hidden) continue;
          models.push({
            id: entry.id,
            label: entry.displayName,
            isDefault: entry.isDefault,
            reasoning: entry.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort),
            defaultReasoning: entry.defaultReasoningEffort ?? undefined,
          });
        }
        cursor = page.nextCursor;
        if (cursor && pages.has(cursor)) throw new Error("Codex returned a repeated model cursor");
        if (cursor) pages.add(cursor);
      } while (cursor);
      return {
        available: true, signedIn: account !== null, models,
        authentication: account ? { type: account.type, plan: account.planType ?? undefined } : undefined,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { available: false, signedIn: false, models: [] };
      }
      throw error;
    } finally {
      await rpc?.close();
    }
  }

  async readQuota(cwd: string): Promise<Quota> {
    const rpc = await this.#connect(cwd, AbortSignal.timeout(8_000));
    try {
      const response = rateLimits.parse(await rpc.request("account/rateLimits/read", {}));
      const bucket = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
      const quota: Quota = {};
      for (const value of [bucket?.primary, bucket?.secondary]) {
        const window = rateLimitWindow.safeParse(value);
        if (!window.success) continue;
        const { usedPercent, windowDurationMins, resetsAt } = window.data;
        const reading = { remainingPercent: Math.max(0, Math.round(100 - usedPercent)), resetsAt: resetsAt ?? undefined };
        if (windowDurationMins === 300) quota.fiveHour = reading;
        if (windowDurationMins === 10_080) quota.weekly = reading;
      }
      return quota;
    } finally {
      await rpc.close();
    }
  }

  async readTurnContextUsage(nativeSessionId: string, nativeTurnId: string): Promise<ContextUsage | undefined> {
    if (!this.#home || !nativeThreadId.safeParse(nativeSessionId).success) return;
    for (const directory of ["sessions", "archived_sessions"]) {
      const entries = await readdir(join(this.#home, directory), { recursive: true, withFileTypes: true }).catch(() => []);
      const rollout = entries.find((entry) => entry.isFile() && entry.name.startsWith("rollout-")
        && entry.name.endsWith(`-${nativeSessionId}.jsonl`));
      if (!rollout) continue;
      const input = createReadStream(join(rollout.parentPath, rollout.name));
      const lines = createInterface({ input, crlfDelay: Infinity });
      let activeTurn: string | undefined;
      let usage: ContextUsage | undefined;
      try {
        for await (const line of lines) {
          if (!line.includes('"event_msg"')) continue;
          let raw: unknown;
          try { raw = JSON.parse(line); }
          catch { continue; }
          const event = rolloutEvent.safeParse(raw).data?.payload;
          if (!event) continue;
          if (event.type === "task_started") {
            if (activeTurn === nativeTurnId) break;
            activeTurn = event.turn_id;
          } else if (activeTurn === nativeTurnId) {
            if (event.type === "task_complete" && event.turn_id === nativeTurnId) break;
            if (event.type !== "token_count") continue;
            const reading = rolloutUsage.safeParse(event.info).data;
            if (reading) usage = {
              usedTokens: reading.last_token_usage.total_tokens,
              contextWindow: reading.model_context_window ?? undefined,
            };
          }
        }
        return usage;
      } catch {
        // A native session can be removed while opening it.
        return;
      } finally {
        input.destroy();
      }
    }
  }

  async signIn(cwd: string, { signal, publishUrl }: LoginOptions): Promise<void> {
    const rpc = await this.#connect(cwd, signal);
    const completion = z.object({ loginId: z.string(), success: z.boolean() });
    const { promise, resolve } = Promise.withResolvers<{ success: boolean }>();
    let loginId: string | undefined;
    const early = new Map<string, { success: boolean }>();
    rpc.onEnd = () => resolve({ success: false });
    rpc.onNotification = (method, params) => {
      if (method !== "account/login/completed") return;
      const result = completion.safeParse(params);
      if (!result.success) return;
      if (result.data.loginId === loginId) resolve(result.data);
      else if (!loginId) early.set(result.data.loginId, result.data);
    };
    try {
      const start = z.object({ type: z.literal("chatgpt"), loginId: z.string().min(1), authUrl: z.url() }).parse(
        await rpc.request("account/login/start", { type: "chatgpt" }),
      );
      loginId = start.loginId;
      const url = new URL(start.authUrl);
      if (url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/authorize" || url.username || url.password) {
        throw new Error("Codex returned an unexpected ChatGPT sign-in URL.");
      }
      if (early.has(loginId)) resolve(early.get(loginId)!);
      publishUrl(url.href);
      if (!(await promise).success) throw new Error("ChatGPT sign-in did not complete.");
    } finally {
      await rpc.close();
    }
  }

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto", options?: SessionOpenOptions): Promise<HarnessSession> {
    const rpc = await this.#connect(cwd, undefined, options?.historyMcp);
    try {
      const workdir = resumeNativeId ? cwd : await realpath(cwd);
      const policy = sessionPolicy(workdir, permissionMode);
      const projectId = resumeNativeId ? undefined : await this.#projectId(rpc, workdir);
      const resume = () => rpc.request("thread/resume", { ...policy, threadId: resumeNativeId, excludeTurns: true });
      const opened = thread.parse(resumeNativeId
        ? await resume().catch(async (error: unknown) => {
          if (!options?.restoreArchived || !(error instanceof RpcError) || error.code !== -32600
            || !error.message.startsWith(`thread/resume: session ${resumeNativeId} is archived.`)) throw error;
          const restored = await rpc.request("thread/unarchive", { threadId: resumeNativeId }).catch((failure: unknown) => {
            if (failure instanceof RpcError && failure.code === -32600
              && failure.message.includes(`no archived rollout found for thread id ${resumeNativeId}`)) return null;
            throw failure;
          });
          if (restored && thread.parse(restored).thread.id !== resumeNativeId) throw new Error("Codex restored a different thread than requested.");
          return resume();
        })
        : await rpc.request("thread/start", { ...policy, projectId, ephemeral: false }));
      if (resumeNativeId && opened.thread.id !== resumeNativeId) {
        throw new Error("Codex resumed a different thread than requested.");
      }
      return new HarnessSessionCodex(rpc, opened.thread.id, options?.historyMcp);
    } catch (error) {
      await rpc.close();
      if (resumeNativeId && activeWriter(error, "thread/resume", resumeNativeId)) {
        throw new NativeSessionActiveWriterError(error.message, { cause: error });
      }
      if (resumeNativeId && missingThread(error)) throw new NativeSessionUnavailableError(String(error));
      throw error;
    }
  }

  async forkSession(cwd: string, nativeSessionId: string, lastTurnId: string, permissionMode: PermissionMode, options?: SessionOpenOptions): Promise<HarnessSession | undefined> {
    const rpc = await this.#connect(cwd, undefined, options?.historyMcp);
    try {
      const opened = thread.parse(await rpc.request("thread/fork", {
        ...sessionPolicy(cwd, permissionMode), threadId: nativeSessionId, lastTurnId, excludeTurns: true, ephemeral: false,
      }));
      if (opened.thread.id === nativeSessionId) throw new Error("Codex returned the original thread instead of a fork.");
      const latest = z.object({ data: z.array(z.object({ id: z.string(), status: z.string() })) }).parse(
        await rpc.request("thread/turns/list", { threadId: opened.thread.id, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }),
      ).data[0];
      if (latest?.id !== lastTurnId || latest.status !== "completed") {
        await rpc.close();
        return undefined;
      }
      return new HarnessSessionCodex(rpc, opened.thread.id, options?.historyMcp);
    } catch (error) {
      await rpc.close();
      if (error instanceof RpcError) return undefined;
      throw error;
    }
  }

  async #projectId(rpc: JsonlRpc, cwd: string): Promise<string | undefined> {
    let cursor: string | null | undefined;
    let match: string | undefined;
    const pages = new Set<string>();
    do {
      const result = await rpc.request("project/list", { cursor, limit: 100 }).catch((error: unknown) => {
        if (error instanceof RpcError && error.code === -32601) return undefined;
        throw error;
      });
      if (!result) return undefined;
      const page = projectsPage.parse(result);
      for (const project of page.data) {
        const roots = await Promise.all(project.roots.map(({ path }) => realpath(path).catch(() => path)));
        if (!roots.includes(cwd)) continue;
        if (match && match !== project.id) return undefined;
        match = project.id;
      }
      cursor = page.nextCursor;
      if (cursor && pages.has(cursor)) throw new Error("Codex returned a repeated project cursor");
      if (cursor) pages.add(cursor);
    } while (cursor);
    return match;
  }

  async deleteNativeSession(cwd: string, nativeSessionId: string): Promise<void> {
    const home = this.#env?.CODEX_HOME ?? process.env.CODEX_HOME;
    const rpc = await this.#connect(home && !isAbsolute(home) ? cwd : tmpdir());
    try {
      await rpc.request("thread/delete", { threadId: nativeSessionId });
    } catch (error) {
      if (activeWriter(error, "thread/delete", nativeSessionId)) {
        throw new NativeSessionActiveWriterError(error.message, { cause: error });
      }
      if (error instanceof RpcError && error.code === -32600 &&
        error.message === `thread/delete: cannot delete thread ${nativeSessionId}: forked history still references it`) {
        throw new NativeSessionReferencedError(error.message, { cause: error });
      }
      if (!(error instanceof RpcError && error.code === -32600 &&
        error.message === `thread/delete: no rollout found for thread id ${nativeSessionId}`)) throw error;
    } finally {
      await rpc.close();
    }
  }
}

class HarnessSessionCodex extends Session {
  #model?: string;
  #reasoning?: string;
  #turnId?: string;
  #start?: Promise<unknown>;
  #agentMessageId?: string;
  #summaryParts = new Set<string>();
  #summaryItems = new Set<string>();

  #history: HistoryMcpConfig | undefined;

  constructor(rpc: JsonlRpc, id: string, history?: HistoryMcpConfig) {
    super(rpc, id);
    this.#history = history;
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    if (!id.trim()) throw new Error("Codex requires a model ID");
    this.#model = id;
    this.#reasoning = reasoning;
  }

  protected async begin(input: TurnInput): Promise<void> {
    this.#turnId = undefined;
    this.#agentMessageId = undefined;
    this.#summaryParts.clear();
    this.#summaryItems.clear();
    const text = formatTurnPrompt(input);
    const request = this.rpc.request("turn/start", {
      threadId: this.nativeSessionId,
      input: [
        { type: "text", text, text_elements: [] },
        ...(input.images ?? []).map(({ mimeType, data }) => ({
          type: "image", url: `data:${mimeType};base64,${Buffer.from(data).toString("base64")}`,
        })),
        ...(input.skills ?? []).map(({ name, path }) => ({ type: "skill", name, path })),
      ],
      model: this.#model,
      effort: this.#reasoning,
    });
    this.#start = request;
    try {
      const { turn } = z.object({ turn: z.object({ id: z.string() }) }).parse(await request);
      if (this.#turnId && this.#turnId !== turn.id) throw new Error("Codex returned conflicting turn IDs");
      this.#turnId = turn.id;
    } finally {
      this.#start = undefined;
    }
  }

  async steer(prompt: string, skills: SkillReference[] = []): Promise<void> {
    if (this.active && !this.#turnId) await this.#start;
    const expectedTurnId = this.#turnId;
    if (!this.active || !expectedTurnId) throw new Error("The Codex turn has ended.");
    const { turnId } = z.object({ turnId: z.string() }).parse(await this.rpc.request("turn/steer", {
      threadId: this.nativeSessionId,
      expectedTurnId,
      input: [
        { type: "text", text: prompt, text_elements: [] },
        ...skills.map(({ name, path }) => ({ type: "skill", name, path })),
      ],
    }));
    if (turnId !== expectedTurnId) throw new Error("Codex acknowledged a different turn.");
  }

  #summary(text: string, itemId: string, index: unknown): void {
    if (!text) return;
    const part = `${itemId}:${index}`;
    const separator = this.#summaryParts.size && !this.#summaryParts.has(part) ? "\n\n" : "";
    this.#summaryParts.add(part);
    this.#summaryItems.add(itemId);
    this.emit({ kind: "reasoning", text: separator + text });
  }

  async interrupt(): Promise<void> {
    if (!this.active) return;
    if (!this.#turnId) await this.#start;
    if (this.active && this.#turnId) {
      await this.rpc.request("turn/interrupt", { threadId: this.nativeSessionId, turnId: this.#turnId });
    }
  }

  #notification(method: string, params: Params): void {
    if (!this.active || params.threadId !== this.nativeSessionId) return;
    if (method === "turn/started") {
      const { id } = z.object({ id: z.string() }).parse(params.turn);
      this.#turnId ??= id;
      return;
    }
    if (method === "turn/completed") {
      const turn = status.parse(params.turn);
      if (turn.id === this.#turnId) {
        this.emit({ kind: "done", status: turn.status, nativeTurnId: turn.id, error: turn.error?.message });
      }
      return;
    }
    if (params.turnId !== this.#turnId || !this.#turnId) return;

    if (method === "thread/tokenUsage/updated") {
      const usage = tokenUsage.safeParse(params.tokenUsage);
      if (usage.success) this.emit({ kind: "context_usage", usage: {
        usedTokens: usage.data.last.totalTokens, contextWindow: usage.data.modelContextWindow ?? undefined,
      } });
      return;
    }

    if (typeof params.delta === "string") {
      if (method === "item/agentMessage/delta" && params.delta) {
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        const separate = this.#agentMessageId !== undefined && itemId !== undefined && this.#agentMessageId !== itemId;
        this.#agentMessageId = itemId ?? this.#agentMessageId;
        this.emit({ kind: "assistant_text", text: separate ? agentMessageSeparator + params.delta : params.delta });
      } else if (method === "item/reasoning/summaryTextDelta" && typeof params.itemId === "string") {
        this.#summary(params.delta, params.itemId, params.summaryIndex);
      } else if (method === "item/commandExecution/outputDelta" && typeof params.itemId === "string") {
        this.emit({ kind: "command_output", commandId: params.itemId, text: params.delta });
      }
    }
    if (method === "turn/plan/updated") {
      this.emit({ kind: "plan", label: "Plan updated", data: params });
    } else if (method === "item/fileChange/patchUpdated") {
      const activityId = typeof params.itemId === "string" ? params.itemId : undefined;
      this.emit({ kind: "file_change", label: activityId ? "File change" : "Patch updated", data: params, activityId });
    } else if (method === "item/started" || method === "item/completed") {
      const item = z.looseObject({ type: z.string() }).parse(params.item);
      if (item.type === "reasoning" && method === "item/completed" && typeof item.id === "string" && !this.#summaryItems.has(item.id)) {
        const summary = z.array(z.string()).safeParse(item.summary);
        if (summary.success) this.#summary(summary.data.join("\n\n"), item.id, 0);
      }
      if (["userMessage", "agentMessage", "reasoning"].includes(item.type)) return;
      if (this.#history && item.type === "mcpToolCall" && item.server === this.#history.serverName
        && typeof item.tool === "string" && this.#history.allowedTools.includes(item.tool)) return;
      const kind = item.type === "commandExecution" ? "command" : item.type === "fileChange" ? "file_change" : "tool";
      const label = kind === "command" && typeof item.command === "string" ? `Command: ${item.command}`
        : typeof item.tool === "string" ? item.tool
        : item.type.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (first) => first.toUpperCase());
      if (kind === "command" && typeof item.id === "string") {
        const { aggregatedOutput, ...metadata } = item;
        if (method === "item/completed" && typeof aggregatedOutput === "string" && aggregatedOutput) {
          this.emit({ kind: "command_output", commandId: item.id, text: aggregatedOutput, fallback: true });
        }
        this.emit({ kind, label, commandId: item.id, commandFinished: method === "item/completed", data: { phase: method.split("/")[1], ...metadata } });
      } else {
        const activityId = typeof item.id === "string" ? item.id : undefined;
        if (method === "item/completed") {
          if (item.type === "imageGeneration" && typeof item.result === "string") {
            const decoded = decodeBase64Image(item.result);
            if (decoded) {
              this.emit({
                kind: "assistant_image",
                data: decoded.data,
                mimeType: decoded.mimeType,
                name: "generated-image",
                alt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : undefined,
                activityId,
              });
            }
          } else if (item.result && typeof item.result === "object") {
            const result = item.result as Record<string, unknown>;
            for (const image of extractImageBlocks(result.content)) {
              this.emit({ kind: "assistant_image", ...image, name: "tool-image", activityId });
            }
          }
        }
        const sanitized = stripImagePayloads(item) as Record<string, unknown>;
        this.emit({ kind, label, data: { phase: method.split("/")[1], ...sanitized }, activityId });
      }
    }
  }

  #request(method: string, params: Params): unknown {
    if (params.threadId !== this.nativeSessionId || !this.#turnId || params.turnId !== this.#turnId) {
      return this.unsupported(method);
    }
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const parts = [params.command, params.cwd, params.grantRoot, params.reason].filter((part) => typeof part === "string");
      if (params.networkApprovalContext) parts.push(JSON.stringify(params.networkApprovalContext));
      if (params.additionalPermissions) parts.push(JSON.stringify(params.additionalPermissions));
      return this.ask({
        kind: "approval",
        title: method.startsWith("item/command") ? "Codex command approval" : "Codex file change approval",
        detail: parts.join("\n"),
        canAllow: !Array.isArray(params.availableDecisions) || params.availableDecisions.includes("accept"),
        respond: (decision) => ({ decision: { allow: "accept", deny: "decline", cancel: "cancel" }[decision] }),
        cancel: { decision: "cancel" },
      });
    }
    if (method === "item/tool/requestUserInput") {
      const questions = userQuestions.parse(params.questions).map((entry) => ({
        id: entry.id,
        text: entry.question,
        options: entry.options?.map(({ label }) => ({ id: label, label })),
        allowText: entry.isOther || !entry.options?.length,
        secret: entry.isSecret,
      }));
      return this.ask({
        kind: "question", questions,
        respond: (answers) => ({ answers: Object.fromEntries(
          Object.entries(answers).map(([id, values]) => [id, { answers: values }]),
        ) }),
        cancel: { answers: {} },
      });
    }
    return this.unsupported(method);
  }
}
