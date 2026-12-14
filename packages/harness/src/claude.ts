import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { historyToolNames, historyUpgradeMessage } from "./history-mcp.ts";
import { JsonlRpc, type Command, type Params } from "./rpc.ts";
import {
  extractImageBlocks, formatTurnPrompt, Session, type ApprovalDecision, type HarnessDriver, type HarnessSession,
  type HistoryMcpConfig, type LoginOptions, type PermissionMode, type Probe, type Quota, type SessionOpenOptions, type TurnInput,
} from "./session.ts";

const exec = promisify(execFile);
const object = z.record(z.string(), z.unknown());
const envelope = z.looseObject({ type: z.string() });
const modelCatalog = z.object({
  models: z.array(z.object({
    value: z.string(), displayName: z.string(), supportedEffortLevels: z.array(z.string()).optional(),
  })),
});
const authStatus = z.object({
  loggedIn: z.boolean(), authMethod: z.string().nullish(), subscriptionType: z.string().nullish(),
});
const permissionRequest = z.object({ tool_name: z.string(), input: object });
const utilizationWindow = z.object({ utilization: z.number().nonnegative(), resetsAt: z.number().positive().nullish() });
const rateLimitInfo = z.object({
  rateLimitType: z.string().optional(),
  unifiedWindows: z.object({ five_hour: z.unknown(), seven_day: z.unknown() }).optional(),
});
const assistantUsage = z.object({
  input_tokens: z.int().nonnegative(),
  cache_creation_input_tokens: z.int().nonnegative().nullish(),
  cache_read_input_tokens: z.int().nonnegative().nullish(),
});
const modelUsage = z.record(z.string(), z.object({
  contextWindow: z.int().positive().optional(),
  canonicalModel: z.string().optional(),
}));

function claudeQuota(value: unknown): Quota {
  const event = rateLimitInfo.safeParse(value);
  const quota: Quota = {};
  if (!event.success) return quota;
  for (const [wire, key] of [["five_hour", "fiveHour"], ["seven_day", "weekly"]] as const) {
    const full = utilizationWindow.safeParse(event.data.unifiedWindows?.[wire]);
    const window = full.success ? full : utilizationWindow.safeParse(event.data.rateLimitType === wire ? value : undefined);
    if (window.success) {
      const { utilization, resetsAt } = window.data;
      quota[key] = { remainingPercent: Math.max(0, Math.round(100 * (1 - utilization))), resetsAt: resetsAt ?? undefined };
    }
  }
  return quota;
}
const questionInput = z.object({
  questions: z.array(z.object({
    question: z.string(), multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: z.string().min(1) })).min(1),
  })).min(1),
});

const claudeWire = {
  encode(frame: Params) {
    if (frame.method === "user") return object.parse(frame.params);
    if (typeof frame.method === "string") return {
      type: "control_request", request_id: `baton-${frame.id}`,
      request: { ...object.parse(frame.params), subtype: frame.method },
    };
    return {
      type: "control_response",
      response: frame.error
        ? { subtype: "error", request_id: frame.id, error: object.parse(frame.error).message }
        : { subtype: "success", request_id: frame.id, response: frame.result },
    };
  },
  decode(input: unknown) {
    const frame = envelope.parse(input);
    if (frame.type === "control_request") {
      const { request_id, request } = z.object({
        request_id: z.string(), request: z.looseObject({ subtype: z.string() }),
      }).parse(frame);
      return { id: request_id, method: request.subtype, params: request };
    }
    if (frame.type === "control_response") {
      const response = z.object({
        subtype: z.string(), request_id: z.string(), response: object.optional(), error: z.string().optional(),
      }).parse(frame.response);
      const match = /^baton-(\d+)$/.exec(response.request_id);
      if (match) return response.subtype === "success" ? { id: Number(match[1]), result: response.response ?? {} }
        : { id: Number(match[1]), error: { code: -32000, message: response.error ?? "Claude Code rejected the request." } };
    }
    return { method: frame.type, params: frame };
  },
};

export class ClaudeDriver implements HarnessDriver {
  readonly kind = "claude";
  #command: Command;
  #env: NodeJS.ProcessEnv;

  constructor(command: Command = ["claude"], home?: string) {
    this.#command = command;
    this.#env = { ...process.env };
    delete this.#env.CLAUDECODE;
    if (home) this.#env.CLAUDE_CONFIG_DIR = home;
  }

  async probe(cwd: string): Promise<Probe> {
    const [executable, ...args] = this.#command;
    let account: z.infer<typeof authStatus>;
    try {
      const { stdout } = await exec(executable, [...args, "auth", "status"], { cwd, env: this.#env, timeout: 15_000 });
      account = authStatus.parse(JSON.parse(stdout));
    } catch (error) {
      const { code, stdout } = error as { code?: string | number; stdout?: string };
      if (code === "ENOENT") return { available: false, signedIn: false, models: [] };
      const status = code === 1 && stdout ? authStatus.safeParse(JSON.parse(stdout)) : undefined;
      if (status?.success && !status.data.loggedIn) return { available: true, signedIn: false, models: [] };
      throw new Error("Could not read Claude Code authentication status.", { cause: error });
    }
    if (!account.loggedIn) return { available: true, signedIn: false, models: [] };

    const rpc = connect(this.#command, cwd, this.#env, ["--setting-sources", "", "--strict-mcp-config"]);
    try {
      const { models } = modelCatalog.parse(await rpc.request("initialize", {}));
      return {
        available: true, signedIn: true,
        authentication: { type: account.authMethod ?? "Claude", plan: account.subscriptionType ?? undefined },
        models: models.map(({ value, displayName, supportedEffortLevels }) => ({
          id: value, label: displayName, isDefault: value === "default", reasoning: supportedEffortLevels,
        })),
      };
    } finally {
      await rpc.close();
    }
  }

  async signIn(cwd: string, { signal }: LoginOptions): Promise<void> {
    const [executable, ...args] = this.#command;
    await exec(executable, [...args, "auth", "login"], { cwd, env: this.#env, signal });
  }

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto", { historyMcp }: SessionOpenOptions = {}): Promise<HarnessSession> {
    if (resumeNativeId) z.uuid().parse(resumeNativeId);
    return new ClaudeSession({ command: this.#command, env: this.#env, cwd, permissionMode, historyMcp }, resumeNativeId);
  }
}

function connect(command: Command, cwd: string, env: NodeJS.ProcessEnv, args: string[]): JsonlRpc {
  return new JsonlRpc([
    ...command, "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
    "--include-partial-messages", "--permission-prompt-tool", "stdio", ...args,
  ], cwd, false, { env }, claudeWire);
}

type ClaudeSessionOptions = { command: Command; env: NodeJS.ProcessEnv; cwd: string; permissionMode: PermissionMode; historyMcp?: HistoryMcpConfig };

class ClaudeSession implements HarnessSession {
  readonly nativeSessionId: string;
  #resume: boolean;
  #model?: string;
  #effort?: string;
  #turn?: ClaudeTurn;
  #starting = false;
  #closed = false;
  #options: ClaudeSessionOptions;

  constructor(options: ClaudeSessionOptions, resumeNativeId?: string) {
    this.#options = options;
    this.nativeSessionId = resumeNativeId ?? randomUUID();
    this.#resume = !!resumeNativeId;
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    if (this.#turn || this.#starting || this.#closed) throw new Error("Cannot change the model on a busy or closed Claude Code session.");
    if (!/^[\w][\w.\/:@+\[\]-]*$/.test(id)) throw new Error("Invalid Claude Code model ID.");
    if (reasoning) z.enum(["low", "medium", "high", "xhigh", "max"]).parse(reasoning);
    this.#model = id;
    this.#effort = reasoning;
  }

  async *startTurn(input: TurnInput) {
    if (this.#turn || this.#starting || this.#closed) throw new Error("The Claude Code session is busy or closed.");
    const { command, cwd, env, permissionMode, historyMcp } = this.#options;
    const args = [
      this.#resume ? "--resume" : "--session-id", this.nativeSessionId,
      ...(permissionMode === "full-access" ? ["--dangerously-skip-permissions"] : ["--permission-mode", "manual"]),
      ...(this.#model && this.#model !== "default" ? ["--model", this.#model] : []),
      ...(this.#effort ? ["--effort", this.#effort] : []),
    ];
    let directory: string | undefined;
    this.#starting = true;
    try {
      if (historyMcp) {
        directory = await mkdtemp(join(tmpdir(), "baton-claude-mcp-"));
        const path = join(directory, "mcp.json");
        await writeFile(path, JSON.stringify({ mcpServers: {
          [historyMcp.serverName]: { type: "http", url: historyMcp.url, headers: { Authorization: `Bearer ${historyMcp.token}` } },
        } }), { mode: 0o600 });
        args.push("--mcp-config", path);
        if (permissionMode === "auto") args.push("--allowedTools", historyToolNames(historyMcp).join(","));
      }
      if (this.#closed) throw new Error("The Claude Code session is closed.");
      const turn = new ClaudeTurn(connect(command, cwd, env, args), this.nativeSessionId, historyMcp, permissionMode);
      this.#turn = turn;
      for await (const event of turn.startTurn(input)) {
        if (event.kind === "done" && event.status === "completed") this.#resume = true;
        yield event;
      }
    } finally {
      try {
        await this.#turn?.close();
      } finally {
        this.#turn = undefined;
        this.#starting = false;
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  }

  respondApproval(requestId: string, decision: ApprovalDecision): void {
    if (!this.#turn) throw new Error("Approval is no longer pending");
    this.#turn.respondApproval(requestId, decision);
  }

  respondUserInput(requestId: string, answers: Record<string, string[]>): void {
    if (!this.#turn) throw new Error("Question is no longer pending");
    this.#turn.respondUserInput(requestId, answers);
  }

  async interrupt(): Promise<void> {
    await this.#turn?.interrupt();
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#turn?.close();
  }
}

class ClaudeTurn extends Session {
  #streamed = "";
  #hasText = false;
  #userId = randomUUID();
  #context?: { model: string; usedTokens: number };

  #historyToolIds = new Set<string>();
  #historyTools: string[];

  #history: HistoryMcpConfig | undefined;
  #permissionMode: PermissionMode;

  constructor(rpc: JsonlRpc, id: string, history: HistoryMcpConfig | undefined,
    permissionMode: PermissionMode) {
    super(rpc, id);
    this.#history = history;
    this.#permissionMode = permissionMode;
    this.#historyTools = historyToolNames(history);
    rpc.onNotification = (method, params) => this.#onMessage(method, params);
    rpc.onRequest = (method, params) => this.#onRequest(method, params);
  }

  async setModel(): Promise<void> {
    throw new Error("Claude Code selects the model when starting a turn.");
  }

  async interrupt(): Promise<void> {
    await this.rpc.request("interrupt", {});
  }

  protected async begin(input: TurnInput): Promise<void> {
    await this.rpc.request("initialize", {});
    this.rpc.notify("user", {
      type: "user", session_id: this.nativeSessionId, uuid: this.#userId, parent_tool_use_id: null,
      message: { role: "user", content: [
        { type: "text", text: formatTurnPrompt(input) },
        ...(input.images ?? []).map(({ mimeType, data }) => ({
          type: "image", source: { type: "base64", media_type: mimeType, data: Buffer.from(data).toString("base64") },
        })),
      ] },
    });
  }

  #text(text: string): void {
    if (!text) return;
    this.#hasText = true;
    this.emit({ kind: "assistant_text", text });
  }

  #onMessage(method: string, params: Params): void {
    if (!this.active || params.parent_tool_use_id) return;
    if (method === "system" && params.subtype === "init" && this.#history) {
      const servers = z.array(z.object({ name: z.string(), status: z.string() })).safeParse(params.mcp_servers);
      if (!servers.success || !servers.data.some(({ name, status }) => name === this.#history?.serverName && status === "connected")) {
        this.emit({ kind: "done", status: "failed", error: historyUpgradeMessage("Claude Code") });
        return;
      }
    }
    if (method === "rate_limit_event") {
      const quota = claudeQuota(params.rate_limit_info);
      if (quota.fiveHour || quota.weekly) this.emit({ kind: "quota", quota });
    } else if (method === "stream_event") {
      const event = envelope.parse(params.event);
      if (event.type === "message_start") this.#streamed = "";
      if (event.type !== "content_block_delta") return;
      const delta = envelope.parse(event.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        this.#streamed += delta.text;
        this.#text(delta.text);
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        this.emit({ kind: "reasoning", text: delta.thinking });
      }
    } else if (method === "system" && params.subtype === "compact_boundary") {
      this.#context = undefined;
    } else if (method === "assistant" && !params.error) {
      const { content, model, usage } = z.object({
        content: z.array(envelope), model: z.string().optional(), usage: z.unknown(),
      }).parse(params.message);
      const reading = assistantUsage.safeParse(usage);
      if (model && reading.success) {
        const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens } = reading.data;
        this.#context = { model, usedTokens: input_tokens + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0) };
      }
      for (const block of content) {
        if (block.type === "text" && typeof block.text === "string") {
          const text = block.text;
          if (this.#streamed.startsWith(text)) this.#streamed = this.#streamed.slice(text.length);
          else {
            if (text.startsWith(this.#streamed)) this.#text(text.slice(this.#streamed.length));
            this.#streamed = "";
          }
        } else if (block.type === "image") {
          for (const image of extractImageBlocks(block)) {
            this.emit({ kind: "assistant_image", ...image, name: "generated-image" });
          }
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          if (this.#historyTools.includes(block.name)) {
            if (typeof block.id === "string") this.#historyToolIds.add(block.id);
            continue;
          }
          const kind = block.name === "Bash" ? "command"
            : ["Edit", "Write", "NotebookEdit"].includes(block.name) ? "file_change" : "tool";
          const activityId = typeof block.id === "string" ? block.id : undefined;
          this.emit({ kind, label: block.name, data: block.input, activityId });
        }
      }
    } else if (method === "user" && !params.error) {
      const message = z.object({ content: z.array(envelope) }).safeParse(params.message);
      if (message.success) {
        for (const block of message.data.content) {
          if (block.type !== "tool_result") continue;
          const activityId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
          if (activityId && this.#historyToolIds.has(activityId)) continue;
          for (const image of extractImageBlocks(block.content)) {
            this.emit({ kind: "assistant_image", ...image, name: "tool-image", activityId });
          }
        }
      }
    } else if (method === "result") {
      if (this.#context) {
        const { model, usedTokens } = this.#context;
        const readings = modelUsage.safeParse(params.modelUsage).data;
        const reading = readings?.[model] ?? Object.values(readings ?? {}).find(({ canonicalModel }) => canonicalModel === model);
        this.emit({ kind: "context_usage", usage: { usedTokens, contextWindow: reading?.contextWindow } });
      }
      const completed = params.subtype === "success" && params.is_error !== true;
      if (completed && !this.#hasText && typeof params.result === "string") this.#text(params.result);
      const error = typeof params.result === "string" ? params.result
        : Array.isArray(params.errors) ? params.errors.filter((item) => typeof item === "string").join("\n")
        : "";
      const failure = /failed to authenticate|\b401\b.*oauth/i.test(error)
        ? "Claude Code authentication failed. Sign in again in Settings → Claude Code."
        : error || "Claude Code did not complete the turn.";
      this.emit({
        kind: "done", status: completed ? "completed" : "failed", nativeTurnId: this.#userId,
        error: completed ? undefined : failure,
      });
    }
  }

  #onRequest(method: string, params: Params): Promise<object> {
    if (method !== "can_use_tool") return this.unsupported(method);
    const { tool_name, input } = permissionRequest.parse(params);
    if (this.#permissionMode === "auto" && this.#historyTools.includes(tool_name)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    const denied = { behavior: "deny", message: "The user did not approve this request." };
    if (tool_name === "AskUserQuestion") {
      const { questions } = questionInput.parse(input);
      return this.ask({
        kind: "question",
        questions: questions.map(({ question, options, multiSelect }, index) => ({
          id: String(index), text: multiSelect ? `${question} (${options.map(({ label }) => label).join(", ")})` : question,
          options: options.map(({ label }) => ({ id: label, label })),
          allowText: !!multiSelect,
        })),
        respond: (answers) => questions.every((_, index) => answers[String(index)]?.[0])
          ? { behavior: "allow", updatedInput: { ...input,
            answers: Object.fromEntries(questions.map(({ question }, index) => [question, answers[String(index)][0]])) } }
          : denied,
        cancel: denied,
      });
    }
    return this.ask({
      kind: "approval", title: `Claude Code · ${tool_name}`, detail: JSON.stringify(input, null, 2).slice(0, 25_000),
      canAllow: true,
      respond: (decision) => decision === "allow" ? { behavior: "allow", updatedInput: input } : denied,
      cancel: denied,
    });
  }
}
