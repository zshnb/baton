import { randomUUID } from "node:crypto";
import type { HarnessDriver, HarnessSession, TurnEvent } from "@baton/harness";
import { buildHandoffNotice, HistoryMcpServer, type HistoryLease } from "../../web/server/history-mcp.ts";
import type { Change, Turn } from "../../web/src/types.ts";

type Kind = "codex" | "antigravity";
type Step = { kind: Kind; prompt: string };
type Options = {
  cwd: string;
  drivers: Record<Kind, HarnessDriver>;
  models?: Partial<Record<Kind, string>>;
  signal?: AbortSignal;
  onEvent: (event: TurnEvent, session: HarnessSession, step: Step) => void | Promise<void>;
  checkpoint: (index: number) => Promise<{ changes: Change[]; baseCheckpoint?: string; afterCheckpoint?: string }>;
};

export const steps: readonly Step[] = [
  {
    kind: "antigravity",
    prompt: "Create baton-poc.txt with exactly one line: producer=antigravity. In your text reply include the handoff phrase 'violet pine' without writing it to disk. Work only on baton-poc.txt.",
  },
  {
    kind: "codex",
    prompt: "Append reviewer=codex as a new line in baton-poc.txt. In your text reply repeat the handoff phrase from the previous assistant reply exactly, then include a new phrase 'silver fern'. Keep both phrases out of the file. Work only on baton-poc.txt.",
  },
  {
    kind: "antigravity",
    prompt: "Append finisher=antigravity as a new line in baton-poc.txt. In your text reply repeat the new handoff phrase provided by Codex exactly, keeping it out of the file. Work only on baton-poc.txt.",
  },
];

export async function runHandoff({ cwd, drivers, models, signal, onEvent, checkpoint }: Options): Promise<void> {
  const sessions = new Map<Kind, { session: HarnessSession; history: HistoryLease; seen: number }>();
  const server = new HistoryMcpServer({ attachment: () => undefined, image: () => undefined });
  const history: Turn[] = [];
  const threadId = randomUUID();
  const phrases = ["violet pine", "violet pine", "silver fern"];
  const abort = () => {
    for (const { session } of sessions.values()) void session.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (const [index, step] of steps.entries()) {
      signal?.throwIfAborted();
      let entry = sessions.get(step.kind);
      if (!entry) {
        const history = await server.issue();
        try {
          const session = await drivers[step.kind].openSession(cwd, undefined, undefined, { historyMcp: history.config });
          entry = { session, history, seen: 0 };
        } catch (error) {
          await history.close();
          throw error;
        }
        sessions.set(step.kind, entry);
        signal?.throwIfAborted();
        const model = models?.[step.kind];
        if (model) await entry.session.setModel(model);
      }
      const { session } = entry;
      const unseen = history.slice(entry.seen).map((_, index) => entry.seen + index + 1);
      const handoffNotice = await buildHandoffNotice(cwd, history, unseen, entry.seen);
      signal?.throwIfAborted();
      let assistant = "";
      let completed = false;
      const createdAt = Date.now();
      entry.history.bind({ projectPath: cwd, turns: [...history], unseen });
      try {
        for await (const event of session.startTurn({ prompt: step.prompt, handoffNotice })) {
          await onEvent(event, session, step);
          if (event.kind === "assistant_text") assistant += event.text;
          if (event.kind === "done") {
            if (event.status !== "completed") throw new Error(event.error || `${step.kind} turn ${event.status}`);
            completed = true;
          }
        }
      } finally {
        await entry.history.release();
      }
      if (!completed) throw new Error(`${step.kind} ended without a completed turn`);
      signal?.throwIfAborted();
      const snapshot = await checkpoint(index);
      if (!assistant.toLowerCase().includes(phrases[index]) ||
        (index === 1 && !assistant.toLowerCase().includes(phrases[2]))) {
        throw new Error(`${step.kind} omitted a handoff phrase from its reply`);
      }
      history.push({
        ...snapshot, id: randomUUID(), parentId: history.at(-1)?.id ?? null, threadId,
        provider: step.kind, model: models?.[step.kind] ?? "", modelLabel: models?.[step.kind] ?? "",
        prompt: step.prompt, answer: assistant, status: "completed", activities: [], error: null,
        createdAt, completedAt: Date.now(),
      });
      entry.seen = history.length;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      await Promise.all([...sessions.values()].flatMap(({ session, history }) => [session.close(), history.close()]));
    } finally {
      await server.close();
    }
  }
}
