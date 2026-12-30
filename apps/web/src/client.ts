import { turnUpload } from "./attachments.ts";
import { maxCommandTail, type CommandOutputFrame, type Provider, type Skill, type StreamMessage } from "./types.ts";

export class ApiError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

function requestOptions(payload: unknown): RequestInit {
  return payload === undefined ? { headers: { "X-Baton": "1" } } : {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(payload),
  };
}

export function apiUrl(path: string): string {
  return new URL(`api${path}`, document.baseURI).href;
}

export function threadImageUrl(threadId: string, src: string, turnId?: string): string {
  const params = new URLSearchParams({ src });
  if (turnId && !turnId.startsWith("pending:")) params.set("turnId", turnId);
  return apiUrl(`/threads/${threadId}/image?${params}`);
}

async function request(path: string, options: RequestInit): Promise<Response> {
  const result = await fetch(apiUrl(path), options);
  if (result.ok) return result;
  const body = await result.json().catch(() => ({})) as { error?: string; code?: string };
  throw new ApiError(body.error || `Baton returned HTTP ${result.status}.`, body.code);
}

export async function api<T>(path: string, payload?: unknown): Promise<T> {
  const result = await request(path, requestOptions(payload));
  return result.json() as Promise<T>;
}

export async function searchProjectFiles(projectId: string, query: string, signal: AbortSignal): Promise<string[]> {
  const params = new URLSearchParams({ q: query });
  const result = await request(`/projects/${projectId}/files?${params}`, { signal, headers: { "X-Baton": "1" } });
  return result.json() as Promise<string[]>;
}

export async function searchSkills(provider: Provider, projectId: string | null, query: string, signal: AbortSignal): Promise<Skill[]> {
  const params = new URLSearchParams({ provider, q: query });
  if (projectId) params.set("projectId", projectId);
  const result = await request(`/skills?${params}`, { signal, headers: { "X-Baton": "1" } });
  return result.json() as Promise<Skill[]>;
}

export async function* readMessages<T>(result: Response): AsyncGenerator<T> {
  if (!result.body) throw new Error("The response stream was unavailable.");
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + value).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (line) yield JSON.parse(line) as T;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function streamTurn(payload: object, files: File[], onMessage: (message: StreamMessage) => void): Promise<void> {
  const result = await request("/turns", files.length ? turnUpload(payload, files) : requestOptions(payload));
  let finished = false;
  for await (const message of readMessages<StreamMessage>(result)) {
    if (message.type === "error") throw new ApiError(message.error, message.code);
    onMessage(message);
    if (message.type === "finished") finished = true;
  }
  if (!finished) throw new Error("The turn stream ended early. Reopen the thread to refresh it.");
}

export async function* streamCommandOutput(turnId: string, commandId: string, signal: AbortSignal) {
  const result = await request(`/turns/${turnId}/command-output?command=${encodeURIComponent(commandId)}`, {
    signal, headers: { "X-Baton": "1" },
  });
  let tail = "";
  for await (const { mode, text, truncated, finished } of readMessages<CommandOutputFrame>(result)) {
    tail = mode === "append" ? (tail + text).slice(-maxCommandTail).replace(/^[\uDC00-\uDFFF]/, "") : text;
    yield { text: tail, truncated, finished };
  }
}
