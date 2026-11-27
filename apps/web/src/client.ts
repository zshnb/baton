import type { StreamMessage } from "./types.ts";

function requestOptions(payload: unknown): RequestInit {
  return payload === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(payload),
  };
}

async function request(path: string, payload?: unknown): Promise<Response> {
  const result = await fetch(new URL(`api${path}`, document.baseURI), requestOptions(payload));
  if (result.ok) return result;
  const body = await result.json().catch(() => ({})) as { error?: string };
  throw new Error(body.error || `Baton returned HTTP ${result.status}.`);
}

export async function api<T>(path: string, payload?: unknown): Promise<T> {
  const result = await request(path, payload);
  return result.json() as Promise<T>;
}

export async function streamTurn(payload: unknown, onMessage: (message: StreamMessage) => void): Promise<void> {
  const result = await request("/turns", payload);
  if (!result.body) throw new Error("The response stream was unavailable.");
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + value).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line) continue;
        const message = JSON.parse(line) as StreamMessage;
        onMessage(message);
        if (message.type === "finished") finished = true;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!finished) throw new Error("The turn stream ended early. Reopen the thread to refresh it.");
}
