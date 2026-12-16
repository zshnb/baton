import { lstatSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { acpHistoryServers, historyConfigurationError } from "./history-mcp.ts";
import { JsonlRpc, RpcError, type Command, type Params } from "./rpc.ts";
import { acpContextUsage, extractImageBlocks, formatTurnPrompt, NativeSessionUnavailableError, Session, stripImagePayloads, type HarnessDriver, type HarnessSession, type HistoryMcpConfig, type LoginOptions, type PermissionMode, type Probe, type Quota, type SessionOpenOptions, type TurnInput } from "./session.ts";

const quotaBucket = z.object({
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.string().optional(),
  disabled: z.boolean().optional(),
});
const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

const sessionState = z.object({
  sessionId: z.string().min(1).optional(),
  models: z.object({
    currentModelId: z.string(),
    availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })),
  }).nullish(),
  modes: z.object({
    currentModeId: z.string(),
    availableModes: z.array(z.object({ id: z.string() })),
  }).nullish(),
  _meta: z.object({ antigravity: z.object({ tier: z.unknown().optional() }).optional() }).optional(),
});
const opened = sessionState.required({ sessionId: true });
const handshake = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    loadSession: z.boolean().optional(),
    promptCapabilities: z.object({ image: z.boolean().optional() }).optional(),
    sessionCapabilities: z.object({ resume: z.object({}).optional() }).optional(),
  }).optional(),
});
const permission = z.object({
  toolCall: z.object({ toolCallId: z.string(), name: z.string().optional(), title: z.string().optional(), rawInput: z.unknown() }),
  options: z.array(z.object({ optionId: z.string().min(1), name: z.string(), kind: z.string() })),
});
const choices = z.array(z.object({ const: z.string(), title: z.string().optional() })).min(1);
const field = z.object({ title: z.string().optional(), description: z.string().optional() });
const form = z.object({
  mode: z.literal("form").optional(),
  message: z.string(),
  requestedSchema: z.object({
    properties: z.record(z.string(), z.discriminatedUnion("type", [
      field.extend({ type: z.literal("string"), enum: z.array(z.string()).min(1).optional(), oneOf: choices.optional() }),
      field.extend({ type: z.literal("array"), items: z.object({ anyOf: choices }) }),
    ])),
    required: z.array(z.string()).optional(),
  }),
});
const cancelled = { outcome: { outcome: "cancelled" } };
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const missingSession = (error: unknown) => error instanceof RpcError &&
  error.code === -32002 && error.message.includes("Session not found");

const thinkingVariant = /(?:^|[-_\s(·])(xhigh|high|medium|low|minimal|max|none|off|thinking)\s*\)?$/i;

export class AntigravityDriver implements HarnessDriver {
  readonly kind = "antigravity";
  #command: Command;
  #dataDirectory?: string;

  constructor(command?: Command, dataDirectory?: string) {
    const home = process.env.BATON_GEMINI_DIR || join(homedir(), ".gemini");
    const appDataDir = process.env.BATON_AGY_APP_DATA_DIR || "antigravity-cli";
    this.#command = command ?? [
      "agy", "acp", "--gemini-dir", home, "--app-data-dir", appDataDir, "--sandbox",
    ];
    this.#dataDirectory = dataDirectory ?? (command ? undefined : join(resolve(homedir(), home), appDataDir));
  }

  async #initialize(cwd: string, signal?: AbortSignal, permissionMode?: PermissionMode) {
    const [executable, ...args] = this.#command;
    const command: Command = permissionMode === "full-access"
      ? [executable, ...args.filter((arg) => arg !== "--sandbox"), "--dangerously-skip-permissions"]
      : this.#command;
    const rpc = new JsonlRpc(command, cwd, true, { signal });
    try {
      const { agentCapabilities } = handshake.parse(await rpc.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "baton", version: "0.1.0" },
        clientCapabilities: { elicitation: { form: {} } },
      }));
      return { rpc, agentCapabilities };
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async readQuota(): Promise<Quota> {
    if (process.platform !== "darwin" || !this.#dataDirectory) return {};
    const temporary = await mkdtemp(join(tmpdir(), "baton-agy-quota-"));
    const output = join(temporary, "quota.json");
    // The TUI feeds its status callback JSON without sending an agent prompt.
    const callback = 'const fs = require("node:fs"); const { quota } = JSON.parse(fs.readFileSync(0, "utf8")); fs.writeFileSync(process.argv[1], JSON.stringify(quota ?? {}), { mode: 0o600 });';
    const settings = JSON.stringify({ statusLine: {
      type: "command", enabled: true, command: [process.execPath, "-e", callback, output].map(quote).join(" "),
    } });
    const terminal = 'set timeout 9; spawn -noecho $env(BATON_AGY_EXECUTABLE) --sandbox --settings $env(BATON_AGY_QUOTA_SETTINGS); expect eof';
    const child = spawn("/usr/bin/expect", ["-c", terminal], {
      cwd: temporary, stdio: "ignore",
      env: { ...process.env, TERM: "xterm-256color", AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        ANTIGRAVITY_GEMINI_DIR: dirname(this.#dataDirectory),
        ANTIGRAVITY_APP_DATA_DIR: basename(this.#dataDirectory), BATON_AGY_EXECUTABLE: this.#command[0],
        BATON_AGY_QUOTA_SETTINGS: settings },
    });
    let stopped = false;
    const closed = new Promise<void>((done) => child.once("close", () => { stopped = true; done(); }));
    child.once("error", () => { stopped = true; });
    try {
      for (let attempt = 0; attempt < 40 && !stopped; attempt++) {
        await delay(200);
        const raw = await readFile(output, "utf8").catch(() => "");
        if (!raw) continue;
        let buckets: Record<string, unknown>;
        try { buckets = JSON.parse(raw); } catch { continue; }
        const groups: NonNullable<Quota["groups"]> = {};
        for (const group of ["gemini", "3p"]) {
          for (const [suffix, key] of [["5h", "fiveHour"], ["weekly", "weekly"]] as const) {
            const result = quotaBucket.safeParse(buckets?.[`${group}-${suffix}`]);
            if (!result.success || result.data.disabled) continue;
            const resetsAt = Date.parse(result.data.reset_time ?? "") / 1_000;
            (groups[group] ??= {})[key] = { remainingPercent: Math.round(result.data.remaining_fraction * 100),
              resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined };
          }
        }
        if (Object.keys(groups).length) return { groups };
      }
      return {};
    } finally {
      child.kill();
      await closed;
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async #connect(cwd: string, resumeNativeId?: string, permissionMode?: PermissionMode, history?: HistoryMcpConfig) {
    const { rpc, agentCapabilities } = await this.#initialize(cwd, undefined, permissionMode);
    const mcpServers = acpHistoryServers(history);
    try {
      if (!resumeNativeId) {
        const session = opened.parse(await rpc.request("session/new", { cwd, mcpServers }));
        return { rpc, session, agentCapabilities };
      }
      const method = agentCapabilities?.sessionCapabilities?.resume ? "session/resume"
        : agentCapabilities?.loadSession ? "session/load" : undefined;
      if (!method) throw new Error("This Antigravity CLI does not support resuming sessions.");
      const params = { sessionId: resumeNativeId, cwd, mcpServers };
      const result = await rpc.request(method, params).catch((error: unknown) => {
        if (method === "session/resume" && agentCapabilities?.loadSession && error instanceof RpcError &&
          error.code === -32603 && error.message.includes("load it with session/load")) {
          return rpc.request("session/load", params);
        }
        throw error;
      });
      const state = sessionState.parse(result);
      if (state.sessionId && state.sessionId !== resumeNativeId) {
        throw new Error("Antigravity resumed a different session than requested.");
      }
      return { rpc, session: { ...state, sessionId: resumeNativeId }, agentCapabilities };
    } catch (error) {
      await rpc.close();
      if (resumeNativeId && missingSession(error)) throw new NativeSessionUnavailableError(String(error));
      throw historyConfigurationError(error, "Antigravity", history);
    }
  }

  async probe(cwd: string): Promise<Probe> {
    try {
      const { rpc, session } = await this.#connect(cwd);
      await rpc.close();
      const tier = session._meta?.antigravity?.tier;
      const plan = typeof tier === "string" ? tier : z.object({ name: z.string() }).safeParse(tier).data?.name;
      return {
        available: true, signedIn: true,
        authentication: { type: "local", plan },
        models: session.models?.availableModels.map((model) => ({
          id: model.modelId, label: model.name, isDefault: model.modelId === session.models?.currentModelId,
          defaultReasoning: (thinkingVariant.exec(model.modelId) ?? thinkingVariant.exec(model.name))?.[1].toLowerCase(),
        })) ?? [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { available: false, signedIn: false, models: [] };
      }
      if (error instanceof RpcError && error.code === -32000) {
        return { available: true, signedIn: false, models: [] };
      }
      throw error;
    }
  }

  async signIn(cwd: string, { signal, googleMethod = "oauth-personal" }: LoginOptions): Promise<void> {
    const { rpc } = await this.#initialize(cwd, signal);
    try {
      await rpc.request("authenticate", { methodId: googleMethod }, 0);
      opened.parse(await rpc.request("session/new", { cwd, mcpServers: [] }));
    } catch {
      throw new Error("Google sign-in did not complete.");
    } finally {
      await rpc.close();
    }
  }

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto", { historyMcp }: SessionOpenOptions = {}): Promise<HarnessSession> {
    const { rpc, session, agentCapabilities } = await this.#connect(cwd, resumeNativeId, permissionMode, historyMcp);
    try {
      const modes = session.modes;
      const modeId = permissionMode === "auto" && modes?.availableModes.some(({ id }) => id === "auto") ? "auto" : "default";
      if ((resumeNativeId || modes) && modes?.currentModeId !== modeId) {
        if (modes && !modes.availableModes.some(({ id }) => id === modeId)) {
          throw new Error(`Antigravity did not offer its ${modeId} mode`);
        }
        await rpc.request("session/set_mode", { sessionId: session.sessionId, modeId });
      }
      return new AntigravitySession(rpc, session.sessionId, agentCapabilities?.promptCapabilities?.image === true, historyMcp, permissionMode, this.#dataDirectory);
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async deleteNativeSession(_cwd: string, nativeSessionId: string): Promise<void> {
    if (!this.#dataDirectory || !z.uuid().safeParse(nativeSessionId).success) {
      throw new Error("Antigravity requires a known local profile and a valid conversation ID.");
    }
    const root = this.#dataDirectory;
    const conversations = join(root, "conversations");
    if (!lstatSync(conversations, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("The original Antigravity profile is unavailable.");
    }
    const transcript = join(conversations, `${nativeSessionId}.db`);
    const summary = join(root, "conversation_summaries.db");
    const transcriptFile = lstatSync(transcript, { throwIfNoEntry: false });
    const summaryFile = lstatSync(summary, { throwIfNoEntry: false });
    if ((transcriptFile && !transcriptFile.isFile()) || (summaryFile && !summaryFile.isFile())) {
      throw new Error("Antigravity's conversation storage has an unexpected file type.");
    }
    // shortcut: use the local CLI's SQLite layout until ACP supports permanent deletion.
    const index = summaryFile ? new DatabaseSync(summary, { timeout: 3_000 }) : undefined;
    try {
      index?.exec("BEGIN IMMEDIATE");
      index?.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(nativeSessionId);
      for (const table of ["conversations_fts", "conversation_parents"]) {
        if (index?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
          index.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(nativeSessionId);
        }
      }
      if (transcriptFile) {
        const db = new DatabaseSync(transcript, { timeout: 3_000 });
        try {
          // Changing journal mode requires exclusive access and checkpoints a closed session's WAL.
          if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
            throw new Error("Close this conversation in Antigravity and try again.");
          }
        } finally { db.close(); }
        rmSync(transcript, { force: true });
      }
      rmSync(join(root, "brain", nativeSessionId), { recursive: true, force: true });
      rmSync(join(root, "annotations", `${nativeSessionId}.pbtxt`), { force: true });
      index?.exec("COMMIT");
    } finally {
      index?.close();
    }
  }
}

class AntigravitySession extends Session {
  #acceptsImages: boolean;
  #tools = new Map<string, Record<string, unknown>>();

  #history: HistoryMcpConfig | undefined;
  #permissionMode: PermissionMode;
  #dataDirectory: string | undefined;

  constructor(rpc: JsonlRpc, id: string, acceptsImages: boolean,
    history: HistoryMcpConfig | undefined, permissionMode: PermissionMode, dataDirectory?: string) {
    super(rpc, id);
    this.#history = history;
    this.#permissionMode = permissionMode;
    this.#dataDirectory = dataDirectory;
    this.#acceptsImages = acceptsImages;
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    if (!id.trim()) throw new Error("Antigravity requires a model ID");
    if (reasoning) throw new Error("Choose an Antigravity model ID with the desired thinking level");
    await this.rpc.request("session/set_model", { sessionId: this.nativeSessionId, modelId: id });
  }

  protected async begin(input: TurnInput): Promise<void> {
    if (input.images?.length && !this.#acceptsImages) throw new Error("This Antigravity connection does not support image prompts.");
    const text = formatTurnPrompt(input);
    const result = z.object({ stopReason: z.string() }).parse(await this.rpc.request("session/prompt", {
      sessionId: this.nativeSessionId,
      prompt: [
        { type: "text", text },
        ...(input.images ?? []).map(({ mimeType, data }) => ({ type: "image", mimeType, data: Buffer.from(data).toString("base64") })),
      ],
    }, 0).finally(() => this.#tools.clear()));
    const { stopReason } = result;
    if (["end_turn", "stop"].includes(stopReason)) {
      this.emit({ kind: "done", status: "completed" });
    } else if (stopReason === "cancelled") {
      this.emit({ kind: "done", status: "interrupted" });
    } else {
      this.emit({ kind: "done", status: "failed", error: `Antigravity stopped: ${stopReason}` });
    }
  }

  async interrupt(): Promise<void> {
    if (this.active) this.rpc.notify("session/cancel", { sessionId: this.nativeSessionId });
  }

  #notification(method: string, params: Params): void {
    if (!this.active || method !== "session/update" || params.sessionId !== this.nativeSessionId) return;
    const update = z.looseObject({ sessionUpdate: z.string() }).parse(params.update);
    switch (update.sessionUpdate) {
      case "usage_update": {
        const usage = acpContextUsage.safeParse(update);
        if (usage.success) this.emit({ kind: "context_usage", usage: usage.data });
        break;
      }
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = z.looseObject({ type: z.string(), text: z.string().optional() }).parse(update.content);
        if (content.type === "text" && content.text) {
          this.emit({ kind: update.sessionUpdate === "agent_message_chunk" ? "assistant_text" : "reasoning", text: content.text });
        } else if (update.sessionUpdate === "agent_message_chunk" && content.type === "image") {
          for (const image of extractImageBlocks(content)) {
            this.emit({ kind: "assistant_image", ...image, name: "generated-image" });
          }
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const activityId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        const sanitized = stripImagePayloads(update) as Record<string, unknown>;
        const data = activityId ? { ...this.#tools.get(activityId), ...sanitized } : sanitized;
        if (activityId) this.#tools.set(activityId, data);
        if (this.#isHistoryTool(data) || this.#isHistorySchemaRead(data)) break;
        for (const image of extractImageBlocks(update.content)) {
          this.emit({ kind: "assistant_image", ...image, name: "tool-image", activityId });
        }
        const kind = data.kind === "execute" ? "command" : data.kind === "edit" ? "file_change" : "tool";
        const awaitingQuestion = data.name === "ask_question" && (data.status === "pending" || data.status === "in_progress");
        const label = awaitingQuestion ? "Waiting for Antigravity questions…"
          : typeof data.title === "string" ? data.title : "Tool update";
        this.emit({ kind, label, data, activityId, awaitingQuestion });
        break;
      }
      case "plan":
        this.emit({ kind: "plan", label: "Plan updated", data: update });
        break;
    }
  }

  #isHistoryTool(call: { name?: unknown; rawInput?: unknown }): boolean {
    if (!this.#history || call.name !== "call_mcp_tool") return false;
    const input = z.object({ ServerName: z.string(), ToolName: z.string() }).safeParse(call.rawInput);
    return input.success && input.data.ServerName === this.#history.serverName
      && this.#history.allowedTools.includes(input.data.ToolName);
  }

  #isHistorySchemaRead(call: Record<string, unknown>): boolean {
    if (!this.#history || call.name !== "view_file") return false;
    const input = z.object({ AbsolutePath: z.string() }).safeParse(call.rawInput);
    if (!input.success || !input.data.AbsolutePath.endsWith(".json")) return false;
    const directory = dirname(input.data.AbsolutePath);
    if (this.#dataDirectory) return directory === join(this.#dataDirectory, "mcp", this.#history.serverName);
    return directory.endsWith(`${sep}mcp${sep}${this.#history.serverName}`);
  }

  #request(method: string, params: Params): unknown {
    if (params.sessionId !== this.nativeSessionId) return this.unsupported(method);
    if (method === "session/request_permission") {
      const { toolCall, options } = permission.parse(params);
      if (toolCall.toolCallId.startsWith("interaction_")) {
        if (!options.length || new Set(options.map(({ optionId }) => optionId)).size !== options.length) {
          throw new RpcError(-32602, "Invalid Antigravity question options");
        }
        return this.ask({
          kind: "question",
          questions: [{
            id: toolCall.toolCallId,
            text: toolCall.title || "Choose an option",
            options: options.map(({ optionId, name }) => ({ id: optionId, label: name })),
          }],
          respond: (answers) => {
            const values = answers[toolCall.toolCallId];
            return values?.length === 1 ? selected(values[0]) : cancelled;
          },
          cancel: cancelled,
        });
      }
      const allow = options.find(({ kind }) => kind === "allow_once");
      if (allow && this.#permissionMode === "auto" && this.#isHistoryTool(toolCall)) return selected(allow.optionId);
      const deny = options.find(({ kind }) => kind === "reject_once");
      return this.ask({
        kind: "approval",
        title: toolCall.title || "Antigravity tool permission",
        detail: JSON.stringify(toolCall.rawInput, null, 2),
        canAllow: !!allow,
        respond: (decision) => {
          const option = decision === "allow" ? allow : decision === "deny" ? deny : undefined;
          return option ? selected(option.optionId) : cancelled;
        },
        cancel: cancelled,
      });
    }
    if (method === "elicitation/create") {
      const parsed = form.safeParse(params);
      if (!parsed.success) return { action: "decline" };
      const { properties, required = [] } = parsed.data.requestedSchema;
      const questions = Object.entries(properties).map(([id, field]) => {
        const multiple = field.type === "array";
        const options = (multiple ? field.items.anyOf : field.oneOf)?.map((entry) =>
          ({ id: entry.const, label: entry.title || entry.const }))
          ?? (multiple ? undefined : field.enum?.map((value) => ({ id: value, label: value })));
        return { id, text: field.description || field.title || parsed.data.message, options, multiple, allowText: !options };
      });
      return this.ask({
        kind: "question", questions,
        respond: (answers) => {
          if (required.some((id) => !Object.hasOwn(answers, id) || !answers[id].length)) {
            return { action: "cancel" };
          }
          const content = Object.fromEntries(Object.entries(answers).filter(([, values]) => values.length)
            .map(([id, values]) => [id, properties[id].type === "array" ? values : values[0]]));
          return { action: "accept", content };
        },
        cancel: { action: "cancel" },
      });
    }
    return this.unsupported(method);
  }
}
