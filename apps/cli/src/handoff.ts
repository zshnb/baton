import type { HarnessDriver, HarnessSession, HistoryItem, TurnEvent } from "@baton/harness";

type Kind = "codex" | "antigravity";
type Step = { kind: Kind; prompt: string };
type Options = {
  cwd: string;
  drivers: Record<Kind, HarnessDriver>;
  models?: Partial<Record<Kind, string>>;
  signal?: AbortSignal;
  onEvent: (event: TurnEvent, session: HarnessSession, step: Step) => void | Promise<void>;
  checkpoint: (index: number) => Promise<string>;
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
  const sessions = new Map<Kind, { session: HarnessSession; seen: number }>();
  const history: HistoryItem[][] = [];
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
        entry = { session: await drivers[step.kind].openSession(cwd), seen: 0 };
        sessions.set(step.kind, entry);
        signal?.throwIfAborted();
        const model = models?.[step.kind];
        if (model) await entry.session.setModel(model);
      }
      const { session } = entry;
      const delta = history.slice(entry.seen).flat();
      const inlineContext = delta.length && !session.injectHistory
        ? `Prior turns from the same conversation (JSON):\n${JSON.stringify(delta)}`
        : undefined;
      if (delta.length && session.injectHistory) await session.injectHistory(delta);
      signal?.throwIfAborted();
      let assistant = "";
      let completed = false;
      for await (const event of session.startTurn({ prompt: step.prompt, inlineContext })) {
        await onEvent(event, session, step);
        if (event.kind === "assistant_text") {
          // shortcut: preserve the last 12k characters for these short proof turns; use an explicit handoff budget for general conversations.
          assistant = (assistant + event.text).slice(-12_000);
        }
        if (event.kind === "done") {
          if (event.status !== "completed") throw new Error(event.error || `${step.kind} turn ${event.status}`);
          completed = true;
        }
      }
      if (!completed) throw new Error(`${step.kind} ended without a completed turn`);
      signal?.throwIfAborted();
      const diff = await checkpoint(index);
      if (!assistant.toLowerCase().includes(phrases[index]) ||
        (index === 1 && !assistant.toLowerCase().includes(phrases[2]))) {
        throw new Error(`${step.kind} omitted a handoff phrase from its reply`);
      }
      history.push([
        { role: "user", text: step.prompt },
        { role: "assistant", text: assistant },
        { role: "user", text: `Git numstat after the preceding turn:\n${diff}` },
      ]);
      entry.seen = history.length;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await Promise.all([...sessions.values()].map(({ session }) => session.close()));
  }
}
