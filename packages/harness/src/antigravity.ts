import { lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { JsonlRpc, RpcError, type Command, type Params } from "./rpc.ts";
import { formatTurnPrompt, NativeSessionUnavailableError, Session, type HarnessDriver, type HarnessSession, type LoginOptions, type NativeTranscriptTurn, type PermissionMode, type Probe, type TurnInput } from "./session.ts";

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
  toolCall: z.object({ toolCallId: z.string(), title: z.string().optional(), rawInput: z.unknown() }),
  options: z.array(z.object({ optionId: z.string().min(1), name: z.string(), kind: z.string() })),
});
const form = z.object({
  mode: z.literal("form").optional(),
  message: z.string(),
  requestedSchema: z.object({
    properties: z.record(z.string(), z.object({
      type: z.literal("string"),
      title: z.string().optional(),
      description: z.string().optional(),
      enum: z.array(z.string()).optional(),
      oneOf: z.array(z.object({ const: z.string(), title: z.string().optional() })).optional(),
    })),
    required: z.array(z.string()).optional(),
  }),
});
const cancelled = { outcome: { outcome: "cancelled" } };
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const replayChunk = z.object({
  sessionUpdate: z.enum(["user_message_chunk", "agent_message_chunk"]),
  messageId: z.string().optional(),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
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

  async #connect(cwd: string, resumeNativeId?: string, permissionMode?: PermissionMode) {
    const { rpc, agentCapabilities } = await this.#initialize(cwd, undefined, permissionMode);
    try {
      if (!resumeNativeId) {
        const session = opened.parse(await rpc.request("session/new", { cwd, mcpServers: [] }));
        return { rpc, session, agentCapabilities };
      }
      const method = agentCapabilities?.sessionCapabilities?.resume ? "session/resume"
        : agentCapabilities?.loadSession ? "session/load" : undefined;
      if (!method) throw new Error("This Antigravity CLI does not support resuming sessions.");
      const params = { sessionId: resumeNativeId, cwd, mcpServers: [] };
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
      throw error;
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

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto"): Promise<HarnessSession> {
    const { rpc, session, agentCapabilities } = await this.#connect(cwd, resumeNativeId, permissionMode);
    try {
      const modes = session.modes;
      const modeId = permissionMode === "auto" && modes?.availableModes.some(({ id }) => id === "auto") ? "auto" : "default";
      if ((resumeNativeId || modes) && modes?.currentModeId !== modeId) {
        if (modes && !modes.availableModes.some(({ id }) => id === modeId)) {
          throw new Error(`Antigravity did not offer its ${modeId} mode`);
        }
        await rpc.request("session/set_mode", { sessionId: session.sessionId, modeId });
      }
      return new AntigravitySession(rpc, session.sessionId, agentCapabilities?.promptCapabilities?.image === true);
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async readNativeHistory(cwd: string, nativeSessionId: string): Promise<NativeTranscriptTurn[]> {
    const { rpc, agentCapabilities } = await this.#initialize(cwd);
    const turns: NativeTranscriptTurn[] = [];
    let current: NativeTranscriptTurn | undefined;
    let previousUserChunk = false;
    let previousMessageId: string | undefined;
    let length = 0;
    try {
      if (!agentCapabilities?.loadSession) throw new Error("Antigravity does not support loading session history.");
      rpc.onNotification = (method, params) => {
        if (method !== "session/update" || params.sessionId !== nativeSessionId) return;
        const chunk = replayChunk.safeParse(params.update);
        if (!chunk.success) return;
        const { sessionUpdate, content, messageId } = chunk.data;
        length += content.text.length;
        // shortcut: bound full ACP replays until the vendor exposes a history cursor.
        if (length > 16_000_000) throw new Error("Antigravity session history is too large to sync.");
        if (sessionUpdate === "user_message_chunk") {
          if (!current || !previousUserChunk || previousMessageId !== messageId) {
            current = { key: `position-${turns.length + 1}`, prompt: content.text, answer: "" };
            turns.push(current);
          } else if (messageId === undefined) {
            // Anonymous replay updates contain whole prompts. Keep the old fingerprint and position for saved imports.
            current.legacyCombinedPrompt = (current.legacyCombinedPrompt ?? current.prompt) + content.text;
            if (content.text.trim()) current.prompt = content.text;
          } else {
            current.prompt += content.text;
          }
          previousUserChunk = true;
          previousMessageId = messageId;
        } else {
          previousUserChunk = false;
          if (current) current.answer += content.text;
        }
      };
      await rpc.request("session/load", { sessionId: nativeSessionId, cwd, mcpServers: [] }, 45_000);
      return turns.filter(({ prompt, answer }) => prompt.trim() && answer.trim());
    } catch (error) {
      if (missingSession(error)) throw new NativeSessionUnavailableError(String(error));
      throw error;
    } finally {
      await rpc.close();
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

  constructor(rpc: JsonlRpc, id: string, acceptsImages: boolean) {
    super(rpc, id);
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
    }, 0));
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
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = z.object({ type: z.string(), text: z.string().optional() }).parse(update.content);
        if (content.type === "text" && content.text) {
          this.emit({ kind: update.sessionUpdate === "agent_message_chunk" ? "assistant_text" : "reasoning", text: content.text });
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const kind = update.kind === "execute" ? "command" : update.kind === "edit" ? "file_change" : "tool";
        this.emit({ kind, label: typeof update.title === "string" ? update.title : "Tool update", data: update });
        break;
      }
      case "plan":
        this.emit({ kind: "plan", label: "Plan updated", data: update });
        break;
    }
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
      // shortcut: string fields cover the current agy question form; extend when another field type is needed.
      const parsed = form.safeParse(params);
      if (!parsed.success) return { action: "decline" };
      const { properties, required = [] } = parsed.data.requestedSchema;
      const questions = Object.entries(properties).map(([id, field]) => {
        const options = field.oneOf?.map((entry) => ({ id: entry.const, label: entry.title || entry.const }))
          ?? field.enum?.map((value) => ({ id: value, label: value }));
        return { id, text: field.description || field.title || parsed.data.message, options, allowText: !options };
      });
      return this.ask({
        kind: "question", questions,
        respond: (answers) => {
          if (required.some((id) => !Object.hasOwn(answers, id) || answers[id].length !== 1)) {
            return { action: "cancel" };
          }
          const content = Object.fromEntries(Object.entries(answers).filter(([, values]) =>
            values.length === 1).map(([id, values]) => [id, values[0]]));
          return { action: "accept", content };
        },
        cancel: { action: "cancel" },
      });
    }
    return this.unsupported(method);
  }
}
