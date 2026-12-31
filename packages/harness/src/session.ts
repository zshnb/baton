import { JsonlRpc, RpcError } from "./rpc.ts";
import { z } from "zod";

export type Model = { id: string; label: string; isDefault?: boolean; reasoning?: string[]; defaultReasoning?: string };
export type ContextUsage = { usedTokens: number; contextWindow?: number };
export const acpContextUsage = z.object({
  used: z.int().nonnegative(), size: z.int().positive(),
}).transform(({ used, size }): ContextUsage => ({ usedTokens: used, contextWindow: size }));
export type QuotaWindow = { remainingPercent: number; resetsAt?: number };
export type Quota = { fiveHour?: QuotaWindow; weekly?: QuotaWindow; groups?: Record<string, Omit<Quota, "groups">> };
export type Probe = {
  available: boolean;
  signedIn: boolean;
  models: Model[];
  authentication?: { type: string; plan?: string };
};
export type LoginOptions = {
  signal: AbortSignal;
  publishUrl: (url: string) => void;
  googleMethod?: "oauth-personal" | "oauth-business";
};
export class NativeSessionUnavailableError extends Error {}
export class NativeSessionActiveWriterError extends Error {}
export class NativeSessionReferencedError extends Error {}
export type PromptImage = { mimeType: string; data: Uint8Array };
export type AssistantImageData = { data: Uint8Array; mimeType?: string; name?: string; alt?: string };

const maxEncodedOutputImageChars = 22 * 1024 * 1024;
const maxDecodedOutputImageBytes = 15 * 1024 * 1024;

export function decodeBase64Image(input: string): { data: Uint8Array; mimeType?: string } | undefined {
  let raw = input.trim();
  if (!raw || raw.length > maxEncodedOutputImageChars) return undefined;
  let mimeType: string | undefined;
  if (raw.startsWith("data:")) {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(raw);
    if (!match) return undefined;
    mimeType = match[1].trim().toLowerCase();
    raw = match[2];
  }
  const normalized = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || normalized.length > maxEncodedOutputImageChars || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return undefined;
  }
  const data = Buffer.from(normalized, "base64");
  if (!data.length || data.length > maxDecodedOutputImageBytes) return undefined;
  return { data, mimeType };
}

export function extractImageBlocks(content: unknown): AssistantImageData[] {
  const list = Array.isArray(content) ? content : content && typeof content === "object" ? [content] : [];
  const images: AssistantImageData[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const block = entry.type === "content" && entry.content && typeof entry.content === "object"
      ? entry.content as Record<string, unknown>
      : entry;
    if (block.type !== "image") continue;
    let encoded: string | undefined;
    let mimeType: string | undefined;
    if (typeof block.data === "string") {
      encoded = block.data;
      mimeType = typeof block.mimeType === "string" ? block.mimeType : typeof block.media_type === "string" ? block.media_type : undefined;
    } else if (block.source && typeof block.source === "object") {
      const source = block.source as Record<string, unknown>;
      if (source.type === "base64" && typeof source.data === "string") {
        encoded = source.data;
        mimeType = typeof source.media_type === "string" ? source.media_type : typeof source.mimeType === "string" ? source.mimeType : undefined;
      }
    }
    if (!encoded) continue;
    const decoded = decodeBase64Image(encoded);
    if (!decoded) continue;
    images.push({
      data: decoded.data,
      mimeType: mimeType ?? decoded.mimeType,
      alt: typeof block.alt === "string" ? block.alt : undefined,
    });
  }
  return images;
}

export function stripImagePayloads(value: unknown, depth = 0): unknown {
  if (depth > 6 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripImagePayloads(item, depth + 1));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const isImageBlock = record.type === "image";
  const isBase64Source = record.type === "base64";
  const isImageGen = record.type === "imageGeneration";
  for (const [key, entry] of Object.entries(record)) {
    if ((isImageBlock || isBase64Source) && key === "data" && typeof entry === "string" && entry.length > 0) {
      out[key] = "[image data omitted]";
    } else if (isImageGen && key === "result" && typeof entry === "string" && entry.length > 0) {
      out[key] = "[image data omitted]";
    } else {
      out[key] = stripImagePayloads(entry, depth + 1);
    }
  }
  return out;
}
export type SkillReference = { name: string; path: string };
export type TurnInput = { prompt: string; handoffNotice?: string; hostNotice?: string; images?: PromptImage[]; skills?: SkillReference[] };
export function formatTurnPrompt({ prompt, handoffNotice, hostNotice, images }: TurnInput): string {
  const text = !prompt.trim() && images?.length ? "See the attached images." : prompt;
  const context = [hostNotice, handoffNotice].filter(Boolean).join("\n\n");
  return context ? `${context}\n\nCurrent request:\n${text}` : text;
}
export type ApprovalDecision = "allow" | "deny" | "cancel";
export type PermissionMode = "auto" | "full-access";
export type HistoryMcpConfig = {
  readonly serverName: string;
  readonly url: string;
  readonly token: string;
  readonly allowedTools: readonly string[];
};
export type SessionOpenOptions = { restoreArchived?: boolean; imageModel?: string; historyMcp?: HistoryMcpConfig };
type Answers = Record<string, string[]>;
export type Question = {
  id: string;
  text: string;
  options?: { id: string; label: string }[];
  allowText?: boolean;
  multiple?: boolean;
  secret?: boolean;
};
type Approval = {
  kind: "approval"; title: string; detail?: string; canAllow: boolean;
};
type Ask = { kind: "question"; questions: Question[] };
type Done = {
  kind: "done"; status: "completed" | "interrupted" | "failed"; nativeTurnId?: string; error?: string;
};
export type TurnEvent =
  | { kind: "assistant_text" | "reasoning"; text: string }
  | ({ kind: "assistant_image"; activityId?: string } & AssistantImageData)
  | { kind: "quota"; quota: Quota }
  | { kind: "context_usage"; usage: ContextUsage }
  | { kind: "command" | "file_change" | "tool" | "plan"; label: string; data: unknown; activityId?: string; commandId?: string; commandFinished?: boolean; awaitingQuestion?: boolean }
  | { kind: "command_output"; commandId: string; text: string; fallback?: boolean }
  | ((Approval | Ask) & { requestId: string })
  | Done;

export interface HarnessDriver {
  readonly kind: "codex" | "antigravity" | "claude" | "deepseek" | "pi";
  probe(cwd: string): Promise<Probe>;
  readQuota?(cwd: string): Promise<Quota>;
  readTurnContextUsage?(nativeSessionId: string, nativeTurnId: string): Promise<ContextUsage | undefined>;
  signIn?(cwd: string, options: LoginOptions): Promise<void>;
  deleteNativeSession?(cwd: string, nativeSessionId: string): Promise<void>;
  openSession(cwd: string, resumeNativeId?: string, permissionMode?: PermissionMode, options?: SessionOpenOptions): Promise<HarnessSession>;
  forkSession?(cwd: string, nativeSessionId: string, lastTurnId: string, permissionMode: PermissionMode, options?: SessionOpenOptions): Promise<HarnessSession | undefined>;
}

export interface HarnessSession {
  readonly nativeSessionId: string;
  setModel(id: string, reasoning?: string): Promise<void>;
  startTurn(input: TurnInput): AsyncIterable<TurnEvent>;
  steer?(prompt: string, skills?: SkillReference[]): Promise<void>;
  respondApproval(requestId: string, decision: ApprovalDecision): void;
  respondUserInput(requestId: string, answers: Answers): void;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

type Interaction =
  | (Approval & { respond: (decision: ApprovalDecision) => object; cancel: object })
  | (Ask & { respond: (answers: Answers) => object; cancel: object });
type PendingInteraction = {
  interaction: Interaction;
  resolve: (result: object) => void;
};

export abstract class Session implements HarnessSession {
  readonly nativeSessionId: string;
  protected readonly rpc: JsonlRpc;
  #interactions = new Map<string, PendingInteraction>();
  #nextInteraction = 1;
  #turn?: {
    events: TurnEvent[];
    wake: PromiseWithResolvers<void>;
    finished: boolean;
    error?: Error;
  };

  constructor(rpc: JsonlRpc, id: string) {
    this.rpc = rpc;
    this.nativeSessionId = id;
    rpc.onEnd = (error) => this.#finish(error);
  }

  abstract setModel(id: string, reasoning?: string): Promise<void>;
  abstract interrupt(): Promise<void>;
  protected abstract begin(input: TurnInput): Promise<void>;

  async *startTurn(input: TurnInput): AsyncGenerator<TurnEvent> {
    this.assertIdle();
    if (!input.prompt.trim() && !input.images?.length) throw new Error("A turn requires a prompt or image");
    const turn = { events: [] as TurnEvent[], wake: Promise.withResolvers<void>(), finished: false, error: undefined as Error | undefined };
    this.#turn = turn;
    const started = this.begin(input).catch((error: Error) => this.#finish(error));
    try {
      while (true) {
        const event = turn.events.shift();
        if (event) {
          if (event.kind === "done") {
            await started;
            if (turn.error) throw turn.error;
          }
          yield event;
        } else if (turn.finished) {
          if (turn.error) throw turn.error;
          return;
        } else {
          await turn.wake.promise;
          turn.wake = Promise.withResolvers<void>();
        }
      }
    } finally {
      if (!turn.finished) await this.close();
      this.#turn = undefined;
    }
  }

  respondApproval(requestId: string, decision: ApprovalDecision): void {
    const pending = this.#interactions.get(requestId);
    if (pending?.interaction.kind !== "approval") throw new Error("Approval is no longer pending");
    if (decision === "allow" && !pending.interaction.canAllow) throw new Error("Allow once is unavailable");
    pending.resolve(pending.interaction.respond(decision));
    this.#interactions.delete(requestId);
  }

  respondUserInput(requestId: string, answers: Answers): void {
    const pending = this.#interactions.get(requestId);
    if (pending?.interaction.kind !== "question") throw new Error("Question is no longer pending");
    for (const [id, values] of Object.entries(answers)) {
      const question = pending.interaction.questions.find((entry) => entry.id === id);
      if (!question || !Array.isArray(values) || !values.every((value) =>
        typeof value === "string" && (question.allowText || question.options?.some((option) => option.id === value))
      )) throw new Error(`Invalid answer for ${id}`);
    }
    pending.resolve(pending.interaction.respond(answers));
    this.#interactions.delete(requestId);
  }

  close(): Promise<void> {
    return this.rpc.close();
  }

  protected assertIdle(): void {
    if (this.rpc.error) throw this.rpc.error;
    if (this.#turn) throw new Error("The session is already running a turn");
  }

  protected get active(): boolean {
    return !!this.#turn && !this.#turn.finished;
  }

  protected emit(event: TurnEvent): void {
    if (!this.#turn || this.#turn.finished) return;
    if (this.#turn.events.length >= 4_096) {
      this.#finish(new Error("Turn output consumer fell behind"));
      void this.close();
      return;
    }
    this.#turn.events.push(event);
    if (event.kind === "done") this.#finish();
    this.#turn.wake.resolve();
  }

  protected ask(interaction: Interaction): Promise<object> {
    if (!this.active) return Promise.resolve(interaction.cancel);
    const requestId = String(this.#nextInteraction++);
    const response = Promise.withResolvers<object>();
    this.#interactions.set(requestId, { interaction, resolve: response.resolve });
    if (interaction.kind === "approval") {
      const { title, detail, canAllow } = interaction;
      this.emit({ kind: "approval", requestId, title, detail, canAllow });
    } else {
      this.emit({ kind: "question", requestId, questions: interaction.questions });
    }
    return response.promise;
  }

  protected unsupported(method: string): never {
    throw new RpcError(-32601, `Unsupported server request: ${method}`);
  }

  #finish(error?: Error): void {
    if (!this.#turn) return;
    this.#turn.finished = true;
    this.#turn.error ??= error;
    this.#turn.wake.resolve();
    for (const { interaction, resolve } of this.#interactions.values()) resolve(interaction.cancel);
    this.#interactions.clear();
  }
}
