import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { HarnessDriver, HarnessSession, HistoryItem } from "@baton/harness";
import type { Activity, Catalog, Interaction, LoginState, Project, Provider, ProviderStatus, StreamMessage, Thread, Turn } from "../src/types.ts";
import { changesBetween, locateProject, scratchProject, snapshot } from "./git.ts";
import { configuredDriver, defaultProviderSettings, providerConfig, providerId } from "./providers.ts";
import { Store } from "./store.ts";

const newTurn = z.object({
  threadId: z.string().uuid(),
  provider: z.enum(["codex", "antigravity"]),
  model: z.string().max(250).default(""),
  modelLabel: z.string().trim().min(1).max(250),
  reasoning: z.string().max(40).optional(),
  prompt: z.string().trim().min(1).max(25_000),
});
const response = z.object({
  requestId: z.string().min(1).max(100),
  decision: z.enum(["allow", "deny", "cancel"]).optional(),
  answers: z.record(z.string(), z.array(z.string().max(4_000)).max(12)).optional(),
});

type SessionEntry = { session: HarnessSession; seen: number; model: string; timeout?: ReturnType<typeof setTimeout> };
type Active = {
  projectId: string;
  provider: Provider;
  session?: HarnessSession;
  signal: AbortController;
  pending: Map<string, Interaction>;
  send: (event: StreamMessage) => void;
  done: PromiseWithResolvers<void>;
};
type LoginJob = { state: LoginState; controller: AbortController; settled: PromiseWithResolvers<void> };

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += (chunk as Buffer).length;
    if (bytes > 128_000) throw new HttpError(413, "Request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

function historyItems(turns: Turn[]): HistoryItem[] {
  return turns.slice(-12).flatMap((turn) => {
    const files = turn.changes.slice(0, 12).map((change) =>
      `${change.path} (+${change.additions}/-${change.deletions})`);
    return [
      { role: "user", text: turn.prompt.slice(0, 4_000) },
      { role: "assistant", text: turn.answer.slice(-4_000) || "Turn completed." },
      ...(files.length ? [{ role: "user" as const, text: `Git changes from that turn: ${files.join(", ")}` }] : []),
    ];
  });
}

export function createApi(options: {
  directory?: string;
  drivers?: Record<Provider, HarnessDriver>;
} = {}) {
  const store = new Store(options.directory ?? process.env.BATON_DATA_DIR ?? join(homedir(), ".baton"));
  const warm = new Map<string, SessionEntry>();
  const active = new Map<string, Active>();
  const logins = new Map<Provider, LoginJob>();
  const catalogCache = new Map<string, { expires: number; value: Promise<Catalog> }>();
  let closing: Promise<void> | undefined;

  function projectsThread(id: string): { thread: Thread; project: Project } {
    const thread = store.thread(id);
    const project = thread && store.project(thread.projectId);
    if (!project) throw new HttpError(404, "Thread not found.");
    return { thread, project };
  }

  const settings = (provider: Provider) => ({ ...defaultProviderSettings, ...store.providerSettings(provider) });
  const driver = (provider: Provider) => options.drivers?.[provider] ?? configuredDriver(provider, settings(provider));
  const login = (provider: Provider): LoginState => logins.get(provider)?.state ?? { status: "idle" };

  async function probe(provider: Provider, cwd: string): Promise<ProviderStatus> {
    if (!settings(provider).enabled) return { enabled: false, available: false, signedIn: false, models: [] };
    try {
      return { enabled: true, ...await driver(provider).probe(cwd) };
    } catch (error) {
      return { enabled: true, available: false, signedIn: false, models: [], error: errorMessage(error) };
    }
  }

  function models(project: Project): Promise<Catalog> {
    const cached = catalogCache.get(project.id);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = Promise.all([probe("codex", project.path), probe("antigravity", project.path)])
      .then(([codex, antigravity]) => ({ codex, antigravity }));
    catalogCache.set(project.id, { expires: Date.now() + 90_000, value });
    return value;
  }

  function requireIdleProvider(provider: Provider): void {
    if (login(provider).status === "waiting" || [...active.values()].some((run) => run.provider === provider)) {
      throw new HttpError(409, "Finish the current turn or sign-in before changing this provider.");
    }
  }

  async function resetProvider(provider: Provider): Promise<void> {
    catalogCache.clear();
    const sessions: Promise<void>[] = [];
    for (const [key, entry] of warm) {
      if (!key.endsWith(`:${provider}`)) continue;
      clearTimeout(entry.timeout);
      warm.delete(key);
      sessions.push(entry.session.close());
    }
    await Promise.all(sessions);
  }

  function startLogin(provider: Provider): LoginState {
    requireIdleProvider(provider);
    const config = settings(provider);
    if (!config.enabled) throw new HttpError(409, "Enable the provider before signing in.");
    const harness = driver(provider);
    const signIn = harness.signIn;
    if (!signIn) throw new HttpError(400, "This provider cannot sign in from Baton.");
    const job: LoginJob = { state: { status: "waiting" }, controller: new AbortController(), settled: Promise.withResolvers() };
    const expires = AbortSignal.timeout(5 * 60_000);
    const signal = AbortSignal.any([job.controller.signal, expires]);
    logins.set(provider, job);
    void (async () => {
      try {
        await resetProvider(provider);
        signal.throwIfAborted();
        await signIn.call(harness, tmpdir(), {
          signal, googleMethod: config.googleMethod,
          publishUrl: (url) => { if (!signal.aborted) job.state = { status: "waiting", url }; },
        });
        signal.throwIfAborted();
        job.state = { status: "succeeded" };
      } catch {
        job.state = job.controller.signal.aborted ? { status: "cancelled" } : {
          status: "failed",
          error: expires.aborted
            ? "The sign-in window expired. Start again to continue."
            : "Sign-in did not complete. Check the CLI configuration and try again.",
        };
      } finally {
        catalogCache.clear();
        job.settled.resolve();
      }
    })();
    return job.state;
  }

  function stop(run: Active): void {
    run.signal.abort(new Error("Turn stopped."));
    void run.session?.close();
  }

  async function serveTurn(input: z.infer<typeof newTurn>, res: ServerResponse): Promise<void> {
    const { thread, project } = projectsThread(input.threadId);
    if (!settings(input.provider).enabled) throw new HttpError(409, "This provider is disabled in Settings.");
    if (login(input.provider).status === "waiting") throw new HttpError(409, "Finish signing in before starting a turn.");
    if ([...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Another turn is running in this repository.");
    }
    const chain = store.turns(thread.id);
    const previous = chain.filter(({ status }) => status === "completed");
    const turn: Turn = {
      id: randomUUID(), parentId: chain.at(-1)?.id ?? null, threadId: thread.id,
      provider: input.provider, model: input.model, modelLabel: input.modelLabel, prompt: input.prompt,
      answer: "", activities: [], changes: [], status: "running", error: null,
      createdAt: Date.now(), completedAt: null,
    };
    const run: Active = {
      projectId: project.id, provider: input.provider, signal: new AbortController(), pending: new Map(), done: Promise.withResolvers(),
      send(event) {
        if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + "\n");
      },
    };
    store.start(turn);
    active.set(turn.id, run);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
    });
    res.on("close", () => { if (active.has(turn.id) && !res.writableEnded) stop(run); });
    run.send({ type: "turn", turn });

    const key = `${thread.id}:${input.provider}`;
    let entry = warm.get(key);
    clearTimeout(entry?.timeout);
    let before: string | undefined;
    try {
      before = await snapshot(project.path);
      run.signal.signal.throwIfAborted();
      if (entry?.model && !input.model) {
        await entry.session.close();
        warm.delete(key);
        entry = undefined;
      }
      if (!entry) {
        entry = { session: await driver(input.provider).openSession(project.path), seen: 0, model: "" };
        warm.set(key, entry);
      }
      run.session = entry.session;
      run.signal.signal.throwIfAborted();
      if (input.model) await entry.session.setModel(input.model, input.reasoning);
      entry.model = input.model;
      const delta = historyItems(previous.slice(entry.seen));
      if (delta.length && entry.session.injectHistory) await entry.session.injectHistory(delta);
      run.signal.signal.throwIfAborted();
      const inlineContext = delta.length && !entry.session.injectHistory
        ? `Prior turns from the same thread (JSON):\n${JSON.stringify(delta)}` : undefined;
      for await (const event of entry.session.startTurn({ prompt: input.prompt, inlineContext })) {
        run.signal.signal.throwIfAborted();
        if (event.kind === "assistant_text") {
          if (turn.answer.length < 256_000) {
            const text = event.text.slice(0, 256_000 - turn.answer.length);
            turn.answer += text;
            run.send({ type: "text", text });
          }
        } else if (event.kind === "approval" || event.kind === "question") {
          run.pending.set(event.requestId, event);
          run.send({ type: "interaction", interaction: event });
        } else if (event.kind === "done") {
          turn.status = event.status;
          turn.error = event.error || null;
        } else if ("label" in event && turn.activities.length < 40 && event.label !== "Command output") {
          const payload = JSON.stringify(event.data);
          const activity: Activity = { kind: event.kind, label: event.label.slice(0, 160), detail: payload?.slice(0, 2_000) };
          turn.activities.push(activity);
          run.send({ type: "activity", activity });
        }
      }
      if (turn.status === "running") throw new Error("The provider ended without a completed turn.");
    } catch (error) {
      turn.status = run.signal.signal.aborted ? "interrupted" : "failed";
      turn.error = run.signal.signal.aborted ? "Turn stopped." : errorMessage(error);
    } finally {
      try {
        if (entry) {
          if (turn.status === "completed" && !run.signal.signal.aborted) {
            entry.seen = previous.length + 1;
            const session = entry.session;
            entry.timeout = setTimeout(() => {
              warm.delete(key);
              void session.close();
            }, 15 * 60_000).unref();
          } else {
            warm.delete(key);
            await entry.session.close();
          }
        }
        if (before) {
          try {
            turn.changes = await changesBetween(project.path, before, await snapshot(project.path));
          } catch (error) {
            turn.error = [turn.error, `Could not capture Git changes. ${errorMessage(error)}`].filter(Boolean).join(" ");
          }
        }
        turn.completedAt = Date.now();
        store.finish(turn);
        run.send({ type: "finished", turn });
      } finally {
        active.delete(turn.id);
        res.end();
        run.done.resolve();
      }
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closing) throw new HttpError(503, "Baton is closing.");
    const host = req.headers.host ?? "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, "Baton only serves localhost.");
    const url = new URL(req.url!, `http://${host}`);
    const path = url.pathname.split("/").filter(Boolean);
    if (req.method === "GET") {
      if (path.length === 1) return json(res, store.workspace());
      if (path[1] === "providers") {
        if (path.length === 2) return json(res, Object.fromEntries(providerId.options.map((provider) => [
          provider, { settings: settings(provider), login: login(provider) },
        ])));
        const provider = providerId.parse(path[2]);
        if (path[3] === "status") return json(res, await probe(provider, tmpdir()));
        if (path[3] === "login") return json(res, login(provider));
      }
      if (path[1] === "threads" && path[2]) {
        const { thread } = projectsThread(path[2]);
        return json(res, store.turns(thread.id).map((turn) => turn.status === "running" && !active.has(turn.id)
          ? { ...turn, status: "interrupted", error: "The last local server stopped during this turn." } : turn));
      }
      if (path[1] === "models") {
        const project = store.project(url.searchParams.get("project") ?? "");
        if (!project) throw new HttpError(404, "Project not found.");
        return json(res, await models(project));
      }
    }
    if (req.method === "POST") {
      if (req.headers["x-baton"] !== "1" || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
        throw new HttpError(403, "This request must come from the local Baton app.");
      }
      const data = await body(req);
      if (path[1] === "providers") {
        const provider = providerId.parse(path[2]);
        if (path[3] === "settings") {
          requireIdleProvider(provider);
          const config = providerConfig.parse(data);
          store.saveProviderSettings(provider, config);
          logins.delete(provider);
          await resetProvider(provider);
          return json(res, config);
        }
        if (path[3] === "login") return json(res, startLogin(provider));
        if (path[3] === "cancel-login") {
          const job = logins.get(provider);
          if (job?.state.status === "waiting") {
            job.controller.abort();
            await job.settled.promise;
          }
          return json(res, login(provider));
        }
      }
      if (path[1] === "projects") {
        const { folder } = z.object({ folder: z.string().min(1).max(4_000) }).parse(data);
        const project = await locateProject(folder).catch((error: unknown) => { throw new HttpError(400, errorMessage(error)); });
        return json(res, store.openProject(project));
      }
      if (path[1] === "scratch") return json(res, store.openProject(await scratchProject()));
      if (path[1] === "threads") {
        const { projectId } = z.object({ projectId: z.string().uuid() }).parse(data);
        if (!store.project(projectId)) throw new HttpError(404, "Project not found.");
        return json(res, store.createThread(projectId));
      }
      if (path[1] === "turns" && !path[2]) return serveTurn(newTurn.parse(data), res);
      if (path[1] === "turns" && path[2]) {
        const run = active.get(path[2]);
        if (!run) throw new HttpError(404, "This turn has ended.");
        if (path[3] === "stop") {
          stop(run);
          return json(res, {});
        }
        if (path[3] === "respond") {
          const { requestId, decision, answers } = response.parse(data);
          const event = run.pending.get(requestId);
          if (!run.session || !event) throw new HttpError(409, "This request has already ended.");
          if (event.kind === "approval" && decision) run.session.respondApproval(requestId, decision);
          else if (event.kind === "question" && answers) run.session.respondUserInput(requestId, answers);
          else throw new HttpError(400, "Supply an answer for this request.");
          run.pending.delete(requestId);
          run.send({ type: "resolved", requestId });
          return json(res, {});
        }
      }
    }
    throw new HttpError(404, "Route not found.");
  }

  return {
    handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
      if (req.url !== "/api" && !req.url?.startsWith("/api/")) return next();
      void route(req, res).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) return res.end();
        const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
        json(res, { error: error instanceof z.ZodError ? "Check the request fields and try again." : errorMessage(error) }, status);
      });
    },
    close(): Promise<void> {
      closing ??= (async () => {
        for (const job of logins.values()) job.controller.abort();
        await Promise.all([...logins.values()].map((job) => job.settled.promise));
        for (const run of active.values()) stop(run);
        await Promise.all([...active.values()].map((run) => run.done.promise));
        await Promise.all([...warm.values()].map(({ session, timeout }) => {
          clearTimeout(timeout);
          return session.close();
        }));
        store.close();
      })();
      return closing;
    },
  };
}
