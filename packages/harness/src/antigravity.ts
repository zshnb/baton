import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { JsonlRpc, RpcError, type Command, type Params } from "./rpc.ts";
import { Session, type HarnessDriver, type HarnessSession, type LoginOptions, type Probe, type TurnInput } from "./session.ts";

const opened = z.object({
  sessionId: z.string().min(1),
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

export class AntigravityDriver implements HarnessDriver {
  readonly kind = "antigravity";
  #command: Command;

  constructor(command?: Command) {
    this.#command = command ?? [
      "agy", "acp",
      "--gemini-dir", process.env.BATON_GEMINI_DIR || join(homedir(), ".gemini"),
      "--app-data-dir", process.env.BATON_AGY_APP_DATA_DIR || "antigravity-cli",
      "--sandbox",
    ];
  }

  async #initialize(cwd: string, signal?: AbortSignal) {
    const rpc = new JsonlRpc(this.#command, cwd, true, { signal });
    try {
      const version = z.object({ protocolVersion: z.literal(1) });
      version.parse(await rpc.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "baton", version: "0.1.0" },
        clientCapabilities: { elicitation: { form: {} } },
      }));
      return rpc;
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  async #connect(cwd: string) {
    const rpc = await this.#initialize(cwd);
    try {
      const session = opened.parse(await rpc.request("session/new", { cwd, mcpServers: [] }));
      return { rpc, session };
    } catch (error) {
      await rpc.close();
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
    const rpc = await this.#initialize(cwd, signal);
    try {
      await rpc.request("authenticate", { methodId: googleMethod }, 0);
      opened.parse(await rpc.request("session/new", { cwd, mcpServers: [] }));
    } catch {
      throw new Error("Google sign-in did not complete.");
    } finally {
      await rpc.close();
    }
  }

  async openSession(cwd: string): Promise<HarnessSession> {
    const { rpc, session } = await this.#connect(cwd);
    try {
      if (session.modes && session.modes.currentModeId !== "default") {
        if (!session.modes.availableModes.some(({ id }) => id === "default")) {
          throw new Error("Antigravity did not offer its supervised default mode");
        }
        await rpc.request("session/set_mode", { sessionId: session.sessionId, modeId: "default" });
      }
      return new AntigravitySession(rpc, session.sessionId);
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }
}

class AntigravitySession extends Session {
  constructor(rpc: JsonlRpc, id: string) {
    super(rpc, id);
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    if (!id.trim()) throw new Error("Antigravity requires a model ID");
    if (reasoning) throw new Error("Choose an Antigravity model ID with the desired thinking level");
    await this.rpc.request("session/set_model", { sessionId: this.nativeSessionId, modelId: id });
  }

  protected async begin({ prompt, inlineContext }: TurnInput): Promise<void> {
    const text = inlineContext ? `${inlineContext}\n\nCurrent request:\n${prompt}` : prompt;
    const result = z.object({ stopReason: z.string() }).parse(await this.rpc.request("session/prompt", {
      sessionId: this.nativeSessionId,
      prompt: [{ type: "text", text }],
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
      const detail = JSON.stringify(toolCall.rawInput);
      return this.ask({
        kind: "approval",
        title: toolCall.title || "Antigravity tool permission",
        detail: detail && detail.length > 8_000 ? "Tool input is too long to review in the CLI." : detail,
        canAllow: !!allow && (detail?.length ?? 0) <= 8_000,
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
