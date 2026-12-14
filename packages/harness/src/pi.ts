import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { historyToolNames, historyUpgradeMessage } from "./history-mcp.ts";
import { JsonlRpc, type Command, type Params } from "./rpc.ts";
import {
  extractImageBlocks, formatTurnPrompt, NativeSessionUnavailableError, Session,
  type HarnessDriver, type HarnessSession, type HistoryMcpConfig, type Model, type PermissionMode, type Probe, type SessionOpenOptions, type TurnInput,
} from "./session.ts";

const object = z.record(z.string(), z.unknown());
const envelope = z.looseObject({ type: z.string() });
const dialogMethods = new Set(["confirm", "select", "input", "editor"]);
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const thinkingLevelSchema = z.enum(thinkingLevels);
const modelRoute = z.tuple([z.string().min(1), z.string().min(1)]);

const piModel = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  provider: z.string().min(1),
  reasoning: z.boolean().optional(),
  input: z.array(z.string()).optional(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable().optional()).optional(),
});
type PiModel = z.infer<typeof piModel>;

const sessionState = z.object({
  model: piModel.nullish(),
  thinkingLevel: z.string().optional(),
  isStreaming: z.boolean().optional(),
  isCompacting: z.boolean().optional(),
  sessionFile: z.string().optional(),
  sessionId: z.string().min(1),
  pendingMessageCount: z.number().optional(),
});
const availableModels = z.object({ models: z.array(piModel) });
const availableThinkingLevels = z.object({ levels: z.array(z.string()) });
const promptResponse = z.object({ disposition: z.string().optional() }).loose();
const sessionStats = z.object({ contextUsage: z.object({
  tokens: z.int().nonnegative(), contextWindow: z.int().positive(),
}) });
const contentBlock = z.looseObject({ type: z.string() });

const blockedDotEnvKeys = new Set(["PATH", "HOME", "SHELL", "USER", "TMPDIR", "NODE_OPTIONS", "PI_CODING_AGENT_SESSION_DIR", "BATON_HISTORY_MCP_TOKEN"]);

function encodeModelId(provider: string, modelId: string): string {
  return JSON.stringify([provider, modelId]);
}

function decodeModelId(id: string): [string, string] {
  try {
    return modelRoute.parse(JSON.parse(id));
  } catch {
    const slash = id.indexOf("/");
    if (slash > 0 && slash < id.length - 1) return [id.slice(0, slash), id.slice(slash + 1)];
    throw new Error("Select a valid Pi model.");
  }
}

function supportedThinkingLevels(model: PiModel): string[] | undefined {
  if (!model.reasoning) return undefined;
  const levels = thinkingLevels.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
  return levels.length > 1 ? levels : undefined;
}

function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    const block = contentBlock.safeParse(entry);
    if (block.success && block.data.type === "text" && typeof block.data.text === "string") {
      parts.push(block.data.text);
    }
  }
  return parts.join("\n");
}

function extractThinkingText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    const block = contentBlock.safeParse(entry);
    if (block.success && block.data.type === "thinking" && typeof block.data.thinking === "string") {
      parts.push(block.data.thinking);
    }
  }
  return parts.join("\n\n");
}

function computeRollingDelta(previous: string, next: string): string {
  if (!next || next === previous) return "";
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  const maxOverlap = Math.min(previous.length, next.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    if (previous.endsWith(next.slice(0, overlap))) return next.slice(overlap);
  }
  return next;
}

async function readDotEnv(file: string): Promise<Record<string, string>> {
  const raw = await readFile(file, "utf8").catch(() => "");
  if (!raw) return {};
  const entries: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    if (blockedDotEnvKeys.has(key) || key.startsWith("DYLD_") || key.startsWith("LD_")) continue;
    let value = rest.trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([nrt"\\])/g, (_, char: string) => (
        { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" }[char] ?? char
      ));
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    entries[key] = value;
  }
  return entries;
}

function sessionExtension(workspace: string, auto: boolean, history?: HistoryMcpConfig): string {
  const registerHistory = history ? `
  const historyToken = process.env.BATON_HISTORY_MCP_TOKEN ?? "";
  delete process.env.BATON_HISTORY_MCP_TOKEN;
  if (typeof pi.registerMcpServer !== "function") throw new Error(${JSON.stringify(historyUpgradeMessage("Pi"))});
  pi.registerMcpServer(${JSON.stringify(history.serverName)}, {
    url: ${JSON.stringify(history.url)}, headers: { Authorization: "Bearer " + historyToken },
    exposure: "direct", description: "Read prior Baton turns, diffs, and attachments.",
  });` : "";
  if (!auto) return `export default function (pi) {${registerHistory}
}
`;
  return `import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const workspace = ${JSON.stringify(workspace)};
const workspaceTools = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const optionalPathTools = new Set(["grep", "find", "ls"]);

function normalizeTarget(raw) {
  let text = raw.replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ");
  if (text.startsWith("@")) text = text.slice(1);
  if (text === "~") text = homedir();
  else if (text.startsWith("~/")) text = join(homedir(), text.slice(2));
  return isAbsolute(text) ? resolve(text) : resolve(workspace, text);
}

function resolveReal(target) {
  const trailing = [];
  let current = target;
  while (true) {
    try {
      const real = realpathSync(current);
      return trailing.length ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return target;
      trailing.push(current.slice(parent.length).replace(/^[/\\\\]+/, ""));
      current = parent;
    }
  }
}

function insideWorkspace(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\\0")) return false;
  const target = resolveReal(normalizeTarget(raw));
  return target === workspace || target.startsWith(workspace + sep);
}

const historyTools = new Set(${JSON.stringify(historyToolNames(history))});
export default function (pi) {${registerHistory}
  pi.on("tool_call", async (event, ctx) => {
    if (historyTools.has(event.toolName)) return undefined;
    const input = event.input && typeof event.input === "object" ? event.input : {};
    if (workspaceTools.has(event.toolName)) {
      const rawPath = input.path;
      if ((rawPath === undefined || rawPath === "") && optionalPathTools.has(event.toolName)) {
        return undefined;
      }
      if (insideWorkspace(rawPath)) return undefined;
    }
    if (!ctx.hasUI) {
      return { block: true, reason: "Approval is unavailable in non-interactive mode." };
    }
    const detail = (event.toolName === "bash" || event.toolName === "powershell") && typeof input.command === "string"
      ? input.command.slice(0, 25_000)
      : JSON.stringify(input, null, 2).slice(0, 25_000);
    const approved = await ctx.ui.confirm(\`Pi · \${event.toolName}\`, detail);
    if (!approved) return { block: true, reason: "The user did not approve this request." };
    return undefined;
  });
}
`;
}

const piWire = {
  encode(frame: Params): object {
    if (typeof frame.method === "string") {
      const params = frame.params ? object.parse(frame.params) : {};
      return {
        ...(frame.id !== undefined ? { id: `baton-${frame.id}` } : {}),
        type: frame.method,
        ...params,
      };
    }
    if (frame.error) return { type: "extension_ui_response", id: frame.id, cancelled: true };
    return { type: "extension_ui_response", id: frame.id, ...object.parse(frame.result) };
  },
  decode(input: unknown): unknown {
    const frame = envelope.parse(input);
    if (frame.type === "response") {
      const parsed = z.object({
        id: z.string().optional(),
        command: z.string().optional(),
        success: z.boolean(),
        data: z.unknown().optional(),
        error: z.string().optional(),
      }).parse(frame);
      const match = parsed.id ? /^baton-(\d+)$/.exec(parsed.id) : null;
      if (match) {
        return parsed.success
          ? { id: Number(match[1]), result: parsed.data ?? {} }
          : { id: Number(match[1]), error: { code: -32000, message: parsed.error || `Pi rejected ${parsed.command ?? "the request"}.` } };
      }
      return { method: "response", params: frame };
    }
    if (frame.type === "extension_ui_request") {
      if (typeof frame.id === "string" && typeof frame.method === "string" && dialogMethods.has(frame.method)) {
        return { id: frame.id, method: "extension_ui_request", params: frame };
      }
      return { method: "extension_ui_notification", params: frame };
    }
    return { method: frame.type, params: frame };
  },
};

function resolveScopedSessionFile(sessionDir: string, nativeSessionId: string): string {
  if (!nativeSessionId || nativeSessionId.includes("\0") || isAbsolute(nativeSessionId)) {
    throw new NativeSessionUnavailableError("Invalid Pi session identifier.");
  }
  const target = resolve(sessionDir, nativeSessionId);
  const rel = relative(sessionDir, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new NativeSessionUnavailableError("Pi session path is outside the session directory.");
  }
  return target;
}

async function normalizeFileInDir(sessionDir: string, filePath: string): Promise<string> {
  const realDir = await realpath(dirname(filePath)).catch(() => resolve(dirname(filePath)));
  const normalized = join(realDir, basename(filePath));
  const rel = relative(sessionDir, normalized);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Pi created a session outside Baton's session directory.");
  }
  return rel;
}

export class PiDriver implements HarnessDriver {
  readonly kind = "pi";
  #command: Command;
  #home?: string;

  constructor(command: Command = ["pi", "--mode", "rpc"], home?: string) {
    this.#command = command;
    this.#home = home ? resolve(home) : undefined;
  }

  async #env(): Promise<NodeJS.ProcessEnv> {
    if (!this.#home) return { ...process.env };
    const extra = await readDotEnv(join(this.#home, ".env"));
    return { ...process.env, ...extra };
  }

  async #sessionDir(): Promise<string | undefined> {
    if (!this.#home) return undefined;
    const dir = join(this.#home, "sessions");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return realpath(dir);
  }

  async probe(cwd: string): Promise<Probe> {
    const workspace = await realpath(cwd);
    const env = await this.#env();
    const rpc = new JsonlRpc([...this.#command, "--no-session"], workspace, false, { env }, piWire);
    try {
      const state = sessionState.parse(await rpc.request("get_state", {}));
      const { models: catalog } = availableModels.parse(await rpc.request("get_available_models", {}));
      const activeLevels = state.model
        ? await rpc.request("get_available_thinking_levels", {})
          .then((result) => availableThinkingLevels.parse(result).levels)
          .catch(() => undefined)
        : undefined;
      const providers = [...new Set(catalog.map(({ provider }) => provider))];
      const multipleProviders = providers.length > 1;
      const defaultKey = state.model ? encodeModelId(state.model.provider, state.model.id) : undefined;
      const mapped: Model[] = catalog.map((entry) => {
        const id = encodeModelId(entry.provider, entry.id);
        const isDefault = id === defaultKey;
        const baseLabel = entry.name?.trim() || entry.id;
        const label = multipleProviders && !baseLabel.toLowerCase().includes(entry.provider.toLowerCase())
          ? `${baseLabel} · ${entry.provider}` : baseLabel;
        const reasoning = isDefault && activeLevels && activeLevels.length > 1
          ? activeLevels : supportedThinkingLevels(entry);
        const defaultReasoning = isDefault && state.thinkingLevel && reasoning?.includes(state.thinkingLevel)
          ? state.thinkingLevel : undefined;
        return {
          id, label, isDefault,
          ...(reasoning ? { reasoning } : {}),
          ...(defaultReasoning ? { defaultReasoning } : {}),
        };
      });
      mapped.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
      const signedIn = mapped.length > 0;
      const plan = providers.length === 0 ? undefined
        : providers.length <= 3 ? providers.join(", ")
        : `${providers.length} providers`;
      return {
        available: true,
        signedIn,
        models: mapped,
        ...(signedIn ? { authentication: { type: "piLocal", ...(plan ? { plan } : {}) } } : {}),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { available: false, signedIn: false, models: [] };
      }
      throw error;
    } finally {
      await rpc.close();
    }
  }

  async openSession(cwd: string, resumeNativeId?: string, permissionMode: PermissionMode = "auto", { historyMcp }: SessionOpenOptions = {}): Promise<HarnessSession> {
    const workspace = await realpath(cwd);
    const sessionDir = await this.#sessionDir();
    const args: string[] = [];
    let resumePath: string | undefined;
    if (sessionDir) args.push("--session-dir", sessionDir);
    if (resumeNativeId) {
      if (sessionDir) {
        resumePath = resolveScopedSessionFile(sessionDir, resumeNativeId);
        const info = await stat(resumePath).catch(() => undefined);
        if (!info?.isFile()) throw new NativeSessionUnavailableError(`Pi session not found: ${resumeNativeId}`);
        args.push("--session", resumePath);
      } else {
        args.push("--session", resumeNativeId);
      }
    }

    let tempDir: string | undefined;
    let rpc: JsonlRpc | undefined;
    const piHistory = historyMcp
      ? { ...historyMcp, serverName: `${historyMcp.serverName}_${randomBytes(6).toString("hex")}` }
      : undefined;
    try {
      if (permissionMode === "auto" || piHistory) {
        tempDir = await mkdtemp(join(tmpdir(), "baton-pi-"));
        const ext = join(tempDir, "baton-permission.mjs");
        await writeFile(ext, sessionExtension(workspace, permissionMode === "auto", piHistory), { mode: 0o600 });
        args.push("-e", ext);
      }
      const env = await this.#env();
      if (piHistory) env.BATON_HISTORY_MCP_TOKEN = piHistory.token;
      rpc = new JsonlRpc([...this.#command, ...args], workspace, false, { env }, piWire);
      const state = sessionState.parse(await rpc.request("get_state", {}));
      const nativeSessionId = sessionDir && state.sessionFile
        ? await normalizeFileInDir(sessionDir, state.sessionFile)
        : state.sessionFile || state.sessionId;
      if (resumeNativeId && resumePath && nativeSessionId !== resumeNativeId) {
        throw new Error("Pi resumed a different session than requested.");
      }
      return new PiSession(rpc, nativeSessionId, state.model?.input?.includes("image") ?? false, tempDir, historyToolNames(piHistory));
    } catch (error) {
      await rpc?.close();
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  async deleteNativeSession(_cwd: string, nativeSessionId: string): Promise<void> {
    const sessionDir = await this.#sessionDir();
    if (!sessionDir) throw new Error("Pi requires a configured session directory to delete native sessions.");
    const target = resolveScopedSessionFile(sessionDir, nativeSessionId);
    await rm(target, { force: true });
  }
}

class PiSession extends Session {
  #acceptsImages: boolean;
  #tempDir?: string;
  #closing?: Promise<void>;
  #aborted = false;
  #hasText = false;
  #currentMessageHasText = false;
  #streamedMessageText = "";
  #streamedThinking = "";
  #toolOutput = new Map<string, string>();
  #toolMeta = new Map<string, { label: string; args: unknown }>();
  #lastAssistantStop?: { reason?: string; error?: string };
  #retryError?: string;
  #retrying = false;
  #compacting = false;
  #settling = false;
  #legacyEndTimer?: ReturnType<typeof setTimeout>;

  #historyTools: string[];

  constructor(rpc: JsonlRpc, id: string, acceptsImages: boolean, tempDir: string | undefined, historyTools: string[]) {
    super(rpc, id);
    this.#historyTools = historyTools;
    this.#acceptsImages = acceptsImages;
    this.#tempDir = tempDir;
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    const [provider, modelId] = decodeModelId(id);
    const model = piModel.parse(await this.rpc.request("set_model", { provider, modelId }));
    this.#acceptsImages = model.input?.includes("image") ?? false;
    if (reasoning) {
      const level = thinkingLevelSchema.parse(reasoning);
      await this.rpc.request("set_thinking_level", { level });
    }
  }

  protected async begin(input: TurnInput): Promise<void> {
    if (input.images?.length && !this.#acceptsImages) {
      throw new Error("The selected Pi model does not support image prompts.");
    }
    this.#clearLegacyTimer();
    this.#aborted = false;
    this.#hasText = false;
    this.#currentMessageHasText = false;
    this.#streamedMessageText = "";
    this.#streamedThinking = "";
    this.#toolOutput.clear();
    this.#toolMeta.clear();
    this.#lastAssistantStop = undefined;
    this.#retryError = undefined;
    this.#retrying = false;
    this.#compacting = false;
    this.#settling = false;

    const payload: Params = {
      message: formatTurnPrompt(input),
      ...(input.images?.length ? {
        images: input.images.map(({ mimeType, data }) => ({
          type: "image", mimeType, data: Buffer.from(data).toString("base64"),
        })),
      } : {}),
    };
    const response = promptResponse.parse(await this.rpc.request("prompt", payload));
    if (response.disposition === "handled") {
      await this.#completeTurn(false);
    }
  }

  async steer(prompt: string): Promise<void> {
    if (!this.active) throw new Error("The Pi turn has ended.");
    await this.rpc.request("steer", { message: prompt });
  }

  async interrupt(): Promise<void> {
    if (!this.active) return;
    this.#aborted = true;
    await this.rpc.request("clear_queue", {}).catch(() => {});
    if (this.active) await this.rpc.request("abort", {}).catch(() => {});
  }

  override close(): Promise<void> {
    this.#clearLegacyTimer();
    return this.#closing ??= super.close().finally(() => (
      this.#tempDir ? rm(this.#tempDir, { recursive: true, force: true }) : undefined
    ));
  }

  #clearLegacyTimer(): void {
    if (this.#legacyEndTimer) {
      clearTimeout(this.#legacyEndTimer);
      this.#legacyEndTimer = undefined;
    }
  }

  #emitAssistantText(text: string): void {
    if (!text) return;
    const prefix = !this.#currentMessageHasText && this.#hasText ? "\n\n" : "";
    this.#currentMessageHasText = true;
    this.#hasText = true;
    this.emit({ kind: "assistant_text", text: prefix + text });
  }

  async #completeTurn(aborted: boolean): Promise<void> {
    this.#clearLegacyTimer();
    if (!this.active || this.#settling) return;
    this.#settling = true;
    if (aborted || this.#aborted || this.#lastAssistantStop?.reason === "aborted") {
      this.emit({ kind: "done", status: "interrupted" });
      return;
    }
    if (this.#lastAssistantStop?.reason === "error" || this.#retryError) {
      this.emit({
        kind: "done",
        status: "failed",
        error: this.#lastAssistantStop?.error || this.#retryError || "Pi failed to complete the turn.",
      });
      return;
    }
    const raw = await this.rpc.request("get_session_stats", {}, 1_000, { fatalTimeout: false }).catch(() => undefined);
    const stats = sessionStats.safeParse(raw);
    if (stats.success) {
      const { tokens, contextWindow } = stats.data.contextUsage;
      this.emit({ kind: "context_usage", usage: { usedTokens: tokens, contextWindow } });
    }
    this.emit({ kind: "done", status: this.#aborted ? "interrupted" : "completed" });
  }

  #notification(method: string, params: Params): void {
    if (!this.active) return;
    if (method === "agent_start" || method === "turn_start") {
      this.#clearLegacyTimer();
      return;
    }
    if (method === "message_start") {
      const message = z.looseObject({ role: z.string().optional() }).safeParse(params.message);
      if (message.success && message.data.role === "assistant") {
        this.#clearLegacyTimer();
        this.#currentMessageHasText = false;
        this.#streamedMessageText = "";
        this.#streamedThinking = "";
        this.#lastAssistantStop = undefined;
      }
      return;
    }
    if (method === "message_update") {
      const event = envelope.safeParse(params.assistantMessageEvent);
      if (!event.success) return;
      if (event.data.type === "text_delta" && typeof event.data.delta === "string" && event.data.delta) {
        this.#streamedMessageText += event.data.delta;
        this.#emitAssistantText(event.data.delta);
      } else if (event.data.type === "thinking_delta" && typeof event.data.delta === "string" && event.data.delta) {
        this.#streamedThinking += event.data.delta;
        this.emit({ kind: "reasoning", text: event.data.delta });
      }
      return;
    }
    if (method === "message_end") {
      const parsed = z.looseObject({
        role: z.string().optional(),
        content: z.unknown().optional(),
        stopReason: z.string().optional(),
        errorMessage: z.string().optional(),
      }).safeParse(params.message);
      if (!parsed.success || parsed.data.role !== "assistant") return;
      this.#lastAssistantStop = { reason: parsed.data.stopReason, error: parsed.data.errorMessage };
      if (!this.#streamedMessageText) {
        const text = extractContentText(parsed.data.content);
        if (text) this.#emitAssistantText(text);
      }
      if (!this.#streamedThinking) {
        const thinking = extractThinkingText(parsed.data.content);
        if (thinking) this.emit({ kind: "reasoning", text: thinking });
      }
      for (const image of extractImageBlocks(parsed.data.content)) {
        this.emit({ kind: "assistant_image", ...image, name: "generated-image" });
      }
      return;
    }
    if (method === "tool_execution_start") {
      const parsed = z.object({
        toolCallId: z.string().min(1),
        toolName: z.string().min(1),
        args: z.unknown().optional(),
      }).safeParse(params);
      if (!parsed.success) return;
      const { toolCallId, toolName, args } = parsed.data;
      if (this.#historyTools.includes(toolName)) return;
      const command = args && typeof args === "object" && typeof (args as Record<string, unknown>).command === "string"
        ? (args as Record<string, unknown>).command as string : undefined;
      if (toolName === "bash" || toolName === "powershell") {
        const label = command ? `Command: ${command}` : toolName;
        this.#toolMeta.set(toolCallId, { label, args });
        this.emit({ kind: "command", label, commandId: toolCallId, commandFinished: false, data: { phase: "started", toolName, args } });
      } else if (toolName === "write" || toolName === "edit") {
        this.emit({ kind: "file_change", label: toolName, activityId: toolCallId, data: args ?? {} });
      } else {
        this.emit({ kind: "tool", label: toolName, activityId: toolCallId, data: args ?? {} });
      }
      return;
    }
    if (method === "tool_execution_update") {
      const parsed = z.object({
        toolCallId: z.string().min(1),
        toolName: z.string().min(1),
        partialResult: z.looseObject({ content: z.unknown().optional() }).optional(),
      }).safeParse(params);
      if (!parsed.success) return;
      const { toolCallId, toolName, partialResult } = parsed.data;
      if (toolName !== "bash" && toolName !== "powershell") return;
      const text = extractContentText(partialResult?.content);
      if (!text) return;
      const previous = this.#toolOutput.get(toolCallId) ?? "";
      const delta = computeRollingDelta(previous, text);
      this.#toolOutput.set(toolCallId, text);
      if (delta) this.emit({ kind: "command_output", commandId: toolCallId, text: delta });
      return;
    }
    if (method === "tool_execution_end") {
      const parsed = z.object({
        toolCallId: z.string().min(1),
        toolName: z.string().min(1),
        result: z.looseObject({ content: z.unknown().optional() }).optional(),
        isError: z.boolean().optional(),
      }).safeParse(params);
      if (!parsed.success) return;
      const { toolCallId, toolName, result, isError } = parsed.data;
      if (this.#historyTools.includes(toolName)) return;
      for (const image of extractImageBlocks(result?.content)) {
        this.emit({ kind: "assistant_image", ...image, name: "tool-image", activityId: toolCallId });
      }
      if (toolName === "bash" || toolName === "powershell") {
        const finalText = extractContentText(result?.content);
        const previous = this.#toolOutput.get(toolCallId) ?? "";
        if (finalText) {
          if (!previous) {
            this.emit({ kind: "command_output", commandId: toolCallId, text: finalText, fallback: true });
          } else {
            const delta = computeRollingDelta(previous, finalText);
            if (delta) this.emit({ kind: "command_output", commandId: toolCallId, text: delta });
          }
        }
        const meta = this.#toolMeta.get(toolCallId);
        this.emit({
          kind: "command",
          label: meta?.label ?? toolName,
          commandId: toolCallId,
          commandFinished: true,
          data: { phase: "completed", toolName, args: meta?.args, isError },
        });
      }
      this.#toolOutput.delete(toolCallId);
      this.#toolMeta.delete(toolCallId);
      return;
    }
    if (method === "auto_retry_start") {
      this.#clearLegacyTimer();
      this.#retrying = true;
      const attempt = typeof params.attempt === "number" ? params.attempt : 1;
      const maxAttempts = typeof params.maxAttempts === "number" ? params.maxAttempts : 3;
      this.emit({ kind: "tool", label: `Retrying (${attempt}/${maxAttempts})`, data: params, activityId: "pi-retry" });
      return;
    }
    if (method === "auto_retry_end") {
      this.#retrying = false;
      if (params.success === true) this.#retryError = undefined;
      else if (typeof params.finalError === "string" && params.finalError) this.#retryError = params.finalError;
      return;
    }
    if (method === "compaction_start") {
      this.#clearLegacyTimer();
      this.#compacting = true;
      this.emit({ kind: "tool", label: "Compacting context", data: params, activityId: "pi-compaction" });
      return;
    }
    if (method === "compaction_end") {
      this.#compacting = false;
      return;
    }
    if (method === "extension_error") {
      const event = typeof params.event === "string" ? params.event : "hook";
      this.emit({ kind: "tool", label: `Extension error (${event})`, data: params });
      return;
    }
    if (method === "agent_settled") {
      void this.#completeTurn(params.aborted === true);
      return;
    }
    if (method === "agent_end" && params.willRetry !== true && !this.#retrying && !this.#compacting) {
      // Older Pi releases end with agent_end without agent_settled; confirm idle before finishing.
      this.#clearLegacyTimer();
      this.#legacyEndTimer = setTimeout(() => {
        this.#legacyEndTimer = undefined;
        if (!this.active || this.#retrying || this.#compacting) return;
        void this.rpc.request("get_state", {}, 5_000).then((raw) => {
          const state = sessionState.safeParse(raw);
          if (!state.success || (!state.data.isStreaming && !state.data.isCompacting && !state.data.pendingMessageCount)) {
            return this.#completeTurn(this.#aborted);
          }
        }).catch(() => {});
      }, 200);
    }
  }

  #request(method: string, params: Params): unknown {
    if (method !== "extension_ui_request") return this.unsupported(method);
    const uiMethod = typeof params.method === "string" ? params.method : "";
    const title = typeof params.title === "string" ? params.title : "";
    if (uiMethod === "confirm") {
      const detail = typeof params.message === "string" && params.message ? params.message.slice(0, 25_000) : undefined;
      return this.ask({
        kind: "approval",
        title: title || "Pi approval",
        detail,
        canAllow: true,
        respond: (decision) => decision === "cancel" ? { cancelled: true } : { confirmed: decision === "allow" },
        cancel: { cancelled: true },
      });
    }
    if (uiMethod === "select") {
      const options = Array.isArray(params.options)
        ? [...new Set(params.options.filter((item): item is string => typeof item === "string" && item.length > 0))]
        : [];
      if (!options.length) return { cancelled: true };
      return this.ask({
        kind: "question",
        questions: [{
          id: "choice",
          text: title || "Choose an option",
          options: options.map((label) => ({ id: label, label })),
        }],
        respond: (answers) => answers.choice?.[0] !== undefined ? { value: answers.choice[0] } : { cancelled: true },
        cancel: { cancelled: true },
      });
    }
    if (uiMethod === "input" || uiMethod === "editor") {
      const hint = uiMethod === "input" && typeof params.placeholder === "string" && params.placeholder
        ? ` (${params.placeholder})` : "";
      return this.ask({
        kind: "question",
        questions: [{ id: "value", text: (title || "Enter a value") + hint, allowText: true }],
        respond: (answers) => answers.value?.[0] !== undefined ? { value: answers.value[0] } : { cancelled: true },
        cancel: { cancelled: true },
      });
    }
    return { cancelled: true };
  }
}
