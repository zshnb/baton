import { z } from "zod";
import { JsonlRpc, type Command, type Params } from "./rpc.ts";
import { Session, type HarnessDriver, type HarnessSession, type HistoryItem, type LoginOptions, type Model, type Probe, type TurnInput } from "./session.ts";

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
  })),
  nextCursor: z.string().nullish(),
});
const userQuestions = z.array(z.object({
  id: z.string(), question: z.string(), isOther: z.boolean().optional(), isSecret: z.boolean().optional(),
  options: z.array(z.object({ label: z.string() })).nullish(),
}));

export class CodexDriver implements HarnessDriver {
  readonly kind = "codex";
  #command: Command;
  #env?: NodeJS.ProcessEnv;

  constructor(command: Command = ["codex", "app-server", "--stdio"], home?: string) {
    this.#command = command;
    if (home) this.#env = { ...process.env, CODEX_HOME: home };
  }

  async #connect(cwd: string, signal?: AbortSignal): Promise<JsonlRpc> {
    const rpc = new JsonlRpc(this.#command, cwd, false, { env: this.#env, signal });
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

  async openSession(cwd: string): Promise<HarnessSession> {
    const rpc = await this.#connect(cwd);
    try {
      const opened = thread.parse(await rpc.request("thread/start", {
        cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user",
        ephemeral: true,
      }));
      return new HarnessSessionCodex(rpc, opened.thread.id);
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }
}

class HarnessSessionCodex extends Session {
  #model?: string;
  #reasoning?: string;
  #turnId?: string;
  #start?: Promise<unknown>;

  constructor(rpc: JsonlRpc, id: string) {
    super(rpc, id);
    rpc.onNotification = (method, params) => this.#notification(method, params);
    rpc.onRequest = (method, params) => this.#request(method, params);
  }

  async setModel(id: string, reasoning?: string): Promise<void> {
    this.assertIdle();
    if (!id.trim()) throw new Error("Codex requires a model ID");
    this.#model = id;
    this.#reasoning = reasoning;
  }

  async injectHistory(items: HistoryItem[]): Promise<void> {
    this.assertIdle();
    if (!items.length) return;
    await this.rpc.request("thread/inject_items", {
      threadId: this.nativeSessionId,
      items: items.map(({ role, text }) => ({
        type: "message", role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      })),
    });
  }

  protected async begin({ prompt, inlineContext }: TurnInput): Promise<void> {
    this.#turnId = undefined;
    const text = inlineContext ? `${inlineContext}\n\nCurrent request:\n${prompt}` : prompt;
    const request = this.rpc.request("turn/start", {
      threadId: this.nativeSessionId,
      input: [{ type: "text", text, text_elements: [] }],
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

    if (typeof params.delta === "string") {
      if (method === "item/agentMessage/delta") {
        this.emit({ kind: "assistant_text", text: params.delta });
      } else if (method.startsWith("item/reasoning/")) {
        this.emit({ kind: "reasoning", text: params.delta });
      } else if (method === "item/commandExecution/outputDelta") {
        this.emit({ kind: "command", label: "Command output", data: params });
      }
    }
    if (method === "turn/plan/updated") {
      this.emit({ kind: "plan", label: "Plan updated", data: params });
    } else if (method === "item/fileChange/patchUpdated") {
      this.emit({ kind: "file_change", label: "Patch updated", data: params });
    } else if (method === "item/started" || method === "item/completed") {
      const item = z.looseObject({ type: z.string() }).parse(params.item);
      if (["userMessage", "agentMessage", "reasoning"].includes(item.type)) return;
      const kind = item.type === "commandExecution" ? "command" : item.type === "fileChange" ? "file_change" : "tool";
      this.emit({ kind, label: item.type, data: { phase: method.split("/")[1], ...item } });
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
