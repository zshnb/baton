import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { acpHistoryServers, historyConfigurationError, historyToolNames } from "./history-mcp.ts";
import { JsonlRpc, RpcError, type Command, type Params } from "./rpc.ts";
import { acpContextUsage, extractImageBlocks, formatTurnPrompt, NativeSessionUnavailableError, Session, type HarnessDriver, type HarnessSession, type HistoryMcpConfig, type PermissionMode, type Probe, type SessionOpenOptions, type TurnInput } from "./session.ts";

const option = z.object({ value: z.string(), name: z.string() });
const configOption = z.object({
  id: z.string(), type: z.literal("select"), currentValue: z.string(),
  options: z.array(z.union([option, z.object({ options: z.array(option) })])),
});
const configState = z.object({ configOptions: z.array(z.unknown()).transform((entries) =>
  entries.flatMap((entry) => {
    const result = configOption.safeParse(entry);
    return result.success ? [result.data] : [];
  }),
) });
const opened = configState.extend({ sessionId: z.string().min(1) });
const route = z.tuple([z.string().min(1), z.string().min(1)]);
const modelDetails = z.object({ reasoning: z.array(z.string()).optional(), defaultReasoning: z.string().optional() });
const statusReport = z.object({
  authentication: z.record(z.string(), z.enum(["apiKey", "deepseekAccount", "deepseekLocal"])),
  models: z.record(z.string(), modelDetails.nullable()),
});
const handshake = z.object({ protocolVersion: z.literal(1), agentCapabilities: z.object({
  promptCapabilities: z.object({ image: z.boolean().optional() }).optional(),
  sessionCapabilities: z.object({ close: z.object({}), resume: z.object({}) }),
}) });
const requestPermission = z.object({
  toolCall: z.object({ toolCallId: z.string(), name: z.string().optional(), title: z.string().optional(), rawInput: z.unknown() }),
  options: z.array(z.object({ optionId: z.string().min(1), kind: z.string() })),
});
type ConfigOption = z.infer<typeof configOption>;
const choices = (config?: ConfigOption) => config?.options.flatMap((entry) => "options" in entry ? entry.options : [entry]) ?? [];
const setOption = (rpc: JsonlRpc, sessionId: string, configId: string, value: string) =>
  rpc.request("session/set_config_option", { sessionId, configId, value }).then((result) => configState.parse(result).configOptions);

function modelRoute(id: string) {
  try { return route.parse(JSON.parse(id)); }
  catch { throw new Error("Select a valid DeepSeek Harness model for the image."); }
}

// DeepSeek awaits agent/created before returning a session. A report confirms our preset was applied.
const sessionPlugin = (preset: string, report: string, probe: boolean) => `import { writeFile } from "node:fs/promises";
export const inject = ["appReady", "permissionPresets"${probe ? ', "llm", "credentials", "settings"' : ""}];
export function apply(ctx) {
  ctx.on("agent/created", async ({ agent, signal }) => {
    if (agent.session.header.origin === "subagent") return;
    ctx.permissionPresets.set(agent.session, ${JSON.stringify(preset)});
    const status = { models: {}, authentication: Object.create(null) };
${probe ? `
    const catalog = await Promise.allSettled(ctx.llm.listProviders().map(async ({ id }) => ({
      id, models: await ctx.llm.listModels(id),
    })));
    await Promise.all(catalog.flatMap(result => {
      if (result.status !== "fulfilled") return [];
      const { id, models } = result.value;
      if (models.length && id === "deepseek-official") status.authentication[id] = "apiKey";
      if (models.length && id === "deepseek-account") status.authentication[id] = "deepseekAccount";
      return models.map(async ({ id: model }) => {
        const key = JSON.stringify([id, model]);
        try {
          const { reasoning } = await ctx.llm.resolveModelInfo(id, model, signal);
          status.models[key] = {
            reasoning: reasoning?.efforts.map(({ id }) => id),
            defaultReasoning: reasoning?.defaultEffort,
          };
          status.authentication[id] ??= "deepseekLocal";
        } catch {
          status.models[key] = null;
        }
      });
    }));
    if (ctx.llm.listProviders().some(({ id }) => id === "deepseek-official")) {
      try {
        const ref = ctx.settings.describe({ redactSecrets: true })
          .find(({ ns }) => ns === "llm-deepseek")?.value?.apiKeyEnv || "DEEPSEEK_API_KEY";
        if ((await ctx.credentials.describe(ref)).configured) status.authentication["deepseek-official"] = "apiKey";
      } catch { /* The available catalogs still describe the other routes. */ }
    }` : ""}
    await writeFile(${JSON.stringify(report)}, JSON.stringify(status), { mode: 0o600 });
  });
  ctx.appReady.onReady(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_baton/ready" }) + "\\n");
  });
}
`;

export class DeepSeekDriver implements HarnessDriver {
  readonly kind = "deepseek";
  #command: Command;
  #home: string;

  constructor(
    command: Command = ["dsh", "--profile", "acp"],
    home = process.env.DSH_HOME || join(homedir(), ".dsh"),
  ) {
    this.#command = command;
    this.#home = resolve(home);
  }

  async #connect(cwd: string, { permissionMode = "auto", resumeNativeId, probe = false, imageModel, historyMcp }: {
    permissionMode?: PermissionMode; resumeNativeId?: string; probe?: boolean; imageModel?: string; historyMcp?: HistoryMcpConfig;
  }) {
    // Headless resume compares the saved path with the process's physical working directory.
    const workspace = await realpath(cwd);
    const imageRoute = imageModel ? modelRoute(imageModel) : undefined;
    const dir = await mkdtemp(join(tmpdir(), "baton-dsh-"));
    const plugin = join(dir, "permission.mjs");
    const patch = join(dir, "permission.yml");
    const report = join(dir, "status.json");
    const preset = permissionMode === "full-access" ? "danger-full-access" : "workspace-write";
    let rpc: JsonlRpc | undefined;
    try {
      await writeFile(plugin, sessionPlugin(preset, report, probe), { mode: 0o600 });
      await writeFile(patch, `- insert:
    - id: baton-permission
      name: ${JSON.stringify(plugin)}
${imageRoute ? `- id: acp
  config:
    provider: ${JSON.stringify(imageRoute[0])}
    model: ${JSON.stringify(imageRoute[1])}
` : ""}
${probe ? `- id: session-persistence-jsonl
  config:
    root: ${JSON.stringify(join(dir, "sessions"))}
- id: storage-json
  config:
    root: ${JSON.stringify(join(dir, "storages"))}
` : ""}
`, { mode: 0o600 });
      rpc = new JsonlRpc([...this.#command, "--patch", patch], workspace, true, {
        env: { ...process.env, DSH_HOME: this.#home, DSH_PERMISSION_MODE: preset },
      });
      const ready = Promise.withResolvers<void>();
      const timeout = setTimeout(() => ready.reject(new Error("DeepSeek Harness did not finish starting.")), 30_000);
      rpc.onEnd = ready.reject;
      rpc.onNotification = (method) => { if (method === "_baton/ready") ready.resolve(); };
      await ready.promise.finally(() => clearTimeout(timeout));
      const { agentCapabilities } = handshake.parse(await rpc.request("initialize", {
        protocolVersion: 1, clientInfo: { name: "baton", version: "0.1.0" }, clientCapabilities: {},
      }));
      const params = { cwd: workspace, mcpServers: acpHistoryServers(historyMcp) };
      const result = resumeNativeId
        ? { ...configState.parse(await rpc.request("session/resume", { ...params, sessionId: resumeNativeId })), sessionId: resumeNativeId }
        : opened.parse(await rpc.request("session/new", params));
      const status = statusReport.parse(JSON.parse(await readFile(report, "utf8").catch((error: unknown) => {
        throw new Error("DeepSeek Harness did not confirm the session's permission preset.", { cause: error });
      })));
      return { rpc, ...result, dir, status, acceptsImages: agentCapabilities.promptCapabilities?.image === true };
    } catch (error) {
      await rpc?.close();
      await rm(dir, { recursive: true, force: true });
      if (resumeNativeId && error instanceof RpcError && error.code === -32602 &&
        (error.message.endsWith(`: session is not resumable: ${resumeNativeId}`) ||
          error.message.endsWith(`: session cwd does not match: ${workspace}`))) {
        throw new NativeSessionUnavailableError(error.message);
      }
      throw historyConfigurationError(error, "DeepSeek Harness", historyMcp);
    }
  }

  async probe(cwd: string): Promise<Probe> {
    try {
      const { rpc, sessionId, configOptions, acceptsImages, dir, status } = await this.#connect(cwd, { probe: true });
      const session = new DeepSeekSession(rpc, sessionId, acceptsImages, dir, [], "auto");
      try {
        const model = configOptions.find(({ id }) => id === "model");
        const effort = configOptions.find(({ id }) => id === "reasoning_effort");
        const models = choices(model).filter(({ value }) => status.models[value] !== null).map(({ value, name }) => ({
          id: value, label: name, isDefault: value === model?.currentValue,
          ...(value === model?.currentValue
            ? { reasoning: choices(effort).map(({ value }) => value).filter(Boolean), defaultReasoning: effort?.currentValue || undefined }
            : status.models[value]),
        }));
        const defaultProvider = model ? modelRoute(model.currentValue)[0] : undefined;
        const type = (defaultProvider && status.authentication[defaultProvider]) || Object.values(status.authentication)[0];
        return { available: true, signedIn: !!type, models, ...(type ? { authentication: { type } } : {}) };
      } finally {
        await session.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { available: false, signedIn: false, models: [] };
      throw error;
    }
  }

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto", { imageModel, historyMcp }: SessionOpenOptions = {}): Promise<HarnessSession> {
    const { rpc, sessionId, acceptsImages, dir, configOptions } = await this.#connect(cwd, { permissionMode, resumeNativeId, imageModel, historyMcp });
    const session = new DeepSeekSession(rpc, sessionId, acceptsImages, dir, historyToolNames(historyMcp), permissionMode);
    // A saved model can differ from the profile default when the caller omits a model for images.
    const savedModel = imageModel === "" && resumeNativeId && !acceptsImages
      ? configOptions.find(({ id }) => id === "model")?.currentValue : undefined;
    if (!savedModel) return session;
    await session.close();
    return this.openSession(cwd, resumeNativeId, permissionMode, { imageModel: savedModel, historyMcp });
  }
}

class DeepSeekSession extends Session {
  #closing?: Promise<void>;
  #tools = new Map<string, { title?: string; name?: string; rawInput?: unknown }>();
  #messageIds: Partial<Record<"assistant_text" | "reasoning", string>> = {};
  #acceptsImages: boolean;
  #dir: string;

  #historyTools: string[];
  #permissionMode: PermissionMode;

  constructor(rpc: JsonlRpc, id: string, acceptsImages: boolean, dir: string,
    historyTools: string[], permissionMode: PermissionMode) {
    super(rpc, id);
    this.#historyTools = historyTools;
    this.#permissionMode = permissionMode;
    this.#acceptsImages = acceptsImages;
    this.#dir = dir;
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    await setOption(this.rpc, this.nativeSessionId, "model", id);
    if (reasoning) await setOption(this.rpc, this.nativeSessionId, "reasoning_effort", reasoning);
  }

  protected async begin(input: TurnInput): Promise<void> {
    this.#tools.clear();
    this.#messageIds = {};
    const imageError = "The selected DeepSeek Harness model does not support image prompts.";
    if (input.images?.length && !this.#acceptsImages) throw new Error(imageError);
    const { stopReason } = z.object({ stopReason: z.string() }).parse(await this.rpc.request("session/prompt", {
      sessionId: this.nativeSessionId,
      prompt: [
        { type: "text", text: formatTurnPrompt(input) },
        ...(input.images ?? []).map(({ mimeType, data }) => ({ type: "image", mimeType, data: Buffer.from(data).toString("base64") })),
      ],
    }, 0).catch((error: unknown) => {
      if (input.images?.length && error instanceof RpcError && error.code === -32602 &&
        (error.message.endsWith("does not declare image input") || error.message.endsWith("inline image prompts were not advertised by this connection"))) {
        throw new Error(imageError, { cause: error });
      }
      throw error;
    }));
    if (stopReason === "end_turn") this.emit({ kind: "done", status: "completed" });
    else if (stopReason === "cancelled") this.emit({ kind: "done", status: "interrupted" });
    else this.emit({ kind: "done", status: "failed", error: `DeepSeek Harness stopped: ${stopReason}` });
  }

  async interrupt(): Promise<void> {
    if (this.active) this.rpc.notify("session/cancel", { sessionId: this.nativeSessionId });
  }

  override close(): Promise<void> {
    return this.#closing ??= this.rpc.request("session/close", { sessionId: this.nativeSessionId }, 5_000)
      .catch(() => {}).then(() => super.close()).finally(() => rm(this.#dir, { recursive: true, force: true }));
  }

  #notification(method: string, params: Params): void {
    if (!this.active || method !== "session/update" || params.sessionId !== this.nativeSessionId) return;
    const update = z.looseObject({ sessionUpdate: z.string() }).parse(params.update);
    if (update.sessionUpdate === "usage_update") {
      const usage = acpContextUsage.safeParse(update);
      if (usage.success) this.emit({ kind: "context_usage", usage: usage.data });
    } else if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      const content = z.looseObject({ type: z.string(), text: z.string().optional() }).parse(update.content);
      if (content.type === "text" && content.text) {
        const kind = update.sessionUpdate === "agent_message_chunk" ? "assistant_text" : "reasoning";
        const id = typeof update.messageId === "string" ? update.messageId : undefined;
        const previous = this.#messageIds[kind];
        this.#messageIds[kind] = id;
        this.emit({ kind, text: id && previous && id !== previous ? "\n\n" + content.text : content.text });
      } else if (update.sessionUpdate === "agent_message_chunk" && content.type === "image") {
        for (const image of extractImageBlocks(content)) {
          this.emit({ kind: "assistant_image", ...image, name: "generated-image" });
        }
      }
    } else if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string") {
      const title = typeof update.title === "string" ? update.title : undefined;
      const name = typeof update.name === "string" ? update.name : title;
      this.#tools.set(update.toolCallId, { title, name, rawInput: update.rawInput });
      if (name && this.#historyTools.includes(name)) return;
      const kind = update.kind === "execute" || /^(bash|pwsh|powershell)$/i.test(title ?? "") ? "command"
        : update.kind === "edit" || /^(write|edit|apply_patch)$/i.test(title ?? "") ? "file_change" : "tool";
      this.emit({ kind, label: title || "DeepSeek tool", data: update.rawInput, activityId: update.toolCallId });
    } else if (update.sessionUpdate === "tool_call_update" && typeof update.toolCallId === "string") {
      const name = this.#tools.get(update.toolCallId)?.name;
      if (!name || !this.#historyTools.includes(name)) {
        for (const image of extractImageBlocks(update.content)) {
          this.emit({ kind: "assistant_image", ...image, name: "tool-image", activityId: update.toolCallId });
        }
      }
      if (update.status === "completed" || update.status === "failed") {
        this.#tools.delete(update.toolCallId);
      }
    }
  }

  #request(method: string, params: Params): unknown {
    if (method !== "session/request_permission" || params.sessionId !== this.nativeSessionId) return this.unsupported(method);
    const { toolCall, options } = requestPermission.parse(params);
    const tool = this.#tools.get(toolCall.toolCallId);
    const allow = options.find(({ kind }) => kind === "allow_once");
    const name = toolCall.name ?? tool?.name ?? toolCall.title;
    if (allow && this.#permissionMode === "auto" && name && this.#historyTools.includes(name)) {
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    const deny = options.find(({ kind }) => kind === "reject_once");
    const cancelled = { outcome: { outcome: "cancelled" } };
    return this.ask({
      kind: "approval",
      title: toolCall.title || tool?.title || "DeepSeek tool permission",
      detail: JSON.stringify(toolCall.rawInput ?? tool?.rawInput, null, 2)?.slice(0, 25_000),
      canAllow: !!allow,
      respond: (decision) => {
        const option = decision === "allow" ? allow : decision === "deny" ? deny : undefined;
        return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
      },
      cancel: cancelled,
    });
  }
}
