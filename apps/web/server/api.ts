import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { formatTurnPrompt, NativeSessionActiveWriterError, NativeSessionUnavailableError, type HarnessDriver, type HarnessSession, type HistoryItem, type PermissionMode } from "@baton/harness";
import { imageTypes, maxImageBytes, maxImages, type ImageType } from "../src/images.ts";
import type { Catalog, Interaction, LoginState, NativeSessionRecord, NativeSyncResult, Project, Provider, ProviderStatus, StreamMessage, Thread, Turn } from "../src/types.ts";
import { queueModes, updateCommand } from "../src/types.ts";
import { CommandOutputHub } from "./command-output.ts";
import { changesBetween, locateProject, scratchProject, snapshot } from "./git.ts";
import { configuredDriver, defaultProviderSettings, nativeLink, providerConfig, providerId, providerProfile } from "./providers.ts";
import { Store, type StoredImage } from "./store.ts";

const permissionModes = z.enum(["auto", "full-access"]);
const steerPrompt = z.string().trim().min(1).max(25_000);
const maxEncodedImageBytes = Math.ceil(maxImageBytes / 3) * 4;
const newTurn = z.object({
  threadId: z.string().uuid(),
  projectId: z.uuid().optional(),
  provider: providerId,
  model: z.string().max(250).default(""),
  modelLabel: z.string().trim().min(1).max(250),
  reasoning: z.string().max(40).optional(),
  permissionMode: permissionModes.optional(),
  resumeCodexThread: z.uuid().optional(),
  retryTurnId: z.uuid().optional(),
  prompt: z.string().trim().max(25_000),
  images: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    mimeType: z.enum(imageTypes),
    data: z.string().min(1).max(maxEncodedImageBytes),
  })).max(maxImages).default([]),
});
const threadProject = z.object({ projectId: z.uuid() });
const response = z.object({
  requestId: z.string().min(1).max(100),
  decision: z.enum(["allow", "deny", "cancel"]).optional(),
  answers: z.record(z.string(), z.array(z.string().max(4_000)).max(12)).optional(),
});

type SessionEntry = { session: HarnessSession; record: NativeSessionRecord; permissionMode: PermissionMode; timeout?: ReturnType<typeof setTimeout> };
type SyncResult = NativeSyncResult & { codexHistory?: { sessionId: string; turnIds: string[] } };
type Active = {
  projectId: string;
  threadId: string;
  provider: Provider;
  session?: HarnessSession;
  steer?: (prompt: string) => Promise<void>;
  steering?: Promise<void>;
  signal: AbortController;
  pending: Map<string, Interaction>;
  send: (event: StreamMessage) => void;
  done: PromiseWithResolvers<void>;
};
type LoginJob = { state: LoginState; controller: AbortController; settled: PromiseWithResolvers<void> };

class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage, maxBytes = 128_000): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += (chunk as Buffer).length;
    if (bytes > maxBytes) throw new HttpError(413, "Request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

function matchesImageType(data: Buffer, mimeType: ImageType): boolean {
  if (mimeType === "image/png") {
    return data.length >= 24 && data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      && data.toString("latin1", 12, 16) === "IHDR";
  }
  if (mimeType === "image/jpeg") {
    return data.length >= 5 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
      && data.at(-2) === 0xff && data.at(-1) === 0xd9;
  }
  return data.length >= 16 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP"
    && data.readUInt32LE(4) + 8 === data.length;
}

function decodeImages(images: z.infer<typeof newTurn>["images"]): StoredImage[] {
  let total = 0;
  return images.map(({ name, mimeType, data: encoded }) => {
    const data = Buffer.from(encoded, "base64");
    total += data.length;
    if (total > maxImageBytes) throw new HttpError(413, "Images must be 5 MB or less in total.");
    if (data.toString("base64") !== encoded || !matchesImageType(data, mimeType)) {
      throw new HttpError(400, "Use a valid PNG, JPEG, or WebP image.");
    }
    return { id: randomUUID(), name, mimeType, data };
  });
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

function historyItems(turns: Turn[]): HistoryItem[] {
  return turns.slice(-12).flatMap((turn) => {
    const files = turn.changes.slice(0, 12).map((change) =>
      `${change.path} (+${change.additions}/-${change.deletions})`);
    const steers = turn.steers?.map(({ prompt }) => prompt).join("\n").slice(-4_000);
    return [
      { role: "user", text: turn.prompt.slice(0, 4_000) + (turn.images?.length ? "\n[Images were attached to this message.]" : "")
        + (steers ? `\nAdditional instructions sent during the turn:\n${steers}` : "") },
      { role: "assistant", text: turn.answer.slice(-4_000) || "Turn completed." },
      ...(files.length ? [{ role: "user" as const, text: `Git changes from that turn: ${files.join(", ")}` }] : []),
    ];
  });
}

export function createApi(options: {
  directory?: string;
  drivers?: Record<Provider, HarnessDriver>;
  desktop?: boolean;
} = {}) {
  const store = new Store(options.directory ?? process.env.BATON_DATA_DIR ?? join(homedir(), ".baton"));
  const commandOutput = new CommandOutputHub();
  const warm = new Map<string, SessionEntry>();
  const active = new Map<string, Active>();
  const syncing = new Map<string, { threadId: string; result: Promise<SyncResult> }>();
  const deleting = new Map<string, Promise<void>>();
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
  const driver = (provider: Provider, profile?: string) =>
    options.drivers?.[provider] ?? configuredDriver(provider, settings(provider), profile);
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
    const value = Promise.all([probe("codex", project.path), probe("antigravity", project.path), probe("claude", project.path)])
      .then(([codex, antigravity, claude]) => ({ codex, antigravity, claude }));
    catalogCache.set(project.id, { expires: Date.now() + 90_000, value });
    return value;
  }

  function requireIdleProvider(provider: Provider): void {
    if (syncing.size || login(provider).status === "waiting" || [...active.values()].some((run) => run.provider === provider)) {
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

  function closeThreadSessions(threadId: string): Promise<void>[] {
    const sessions: Promise<void>[] = [];
    for (const provider of providerId.options) {
      const key = `${threadId}:${provider}`;
      const entry = warm.get(key);
      if (!entry) continue;
      clearTimeout(entry.timeout);
      warm.delete(key);
      sessions.push(entry.session.close());
    }
    return sessions;
  }

  function requireThreadNotDeleting(id: string): void {
    if (deleting.has(id)) throw new HttpError(409, "This thread is being deleted.");
  }

  function deleteThread(id: string): Promise<void> {
    const existing = deleting.get(id);
    if (existing) return existing;
    if ([...active.values()].some((run) => run.threadId === id)) {
      throw new HttpError(409, "Finish the current turn before deleting this thread.");
    }
    const thread = store.thread(id);
    if (!thread) return Promise.resolve();
    const pendingSync = syncing.get(thread.projectId);
    const result = (async () => {
      if (pendingSync?.threadId === id) await Promise.allSettled([pendingSync.result]);
      await Promise.all(closeThreadSessions(id));
      const project = store.project(thread.projectId)!;
      for (const { provider, profile, nativeSessionId } of store.nativeSessions(id)) {
        // Claude Code has no per-session deletion command.
        if (provider === "claude") continue;
        try {
          const harness = driver(provider, profile);
          if (!harness.deleteNativeSession) throw new Error("This driver does not support native deletion.");
          await harness.deleteNativeSession(project.path, nativeSessionId);
        } catch (error) {
          if (error instanceof NativeSessionUnavailableError) continue;
          throw new HttpError(502, `Could not delete the ${provider} conversation. ${errorMessage(error)}`);
        }
      }
      store.deleteThread(id);
    })().finally(() => deleting.delete(id));
    deleting.set(id, result);
    return result;
  }

  function synchronize(thread: Thread, project: Project): Promise<SyncResult> {
    requireThreadNotDeleting(thread.id);
    const existing = syncing.get(project.id);
    if (existing?.threadId === thread.id) return existing.result;
    if (existing || [...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Finish the current operation in this repository before syncing.", "repository_busy");
    }
    const result = (async () => {
      let changed = 0;
      let codexHistory: SyncResult["codexHistory"];
      for (const provider of providerId.options) {
        const config = settings(provider);
        if (!config.enabled) continue;
        const record = store.nativeSession(thread.id, provider, providerProfile(provider, config));
        if (!record) continue;
        if (login(provider).status === "waiting") throw new HttpError(409, "Finish signing in before syncing native messages.");
        const harness = driver(provider);
        if (!harness.readNativeHistory) continue;
        try {
          let transcript = await harness.readNativeHistory(project.path, record.nativeSessionId).catch((error: unknown) => {
            if (error instanceof NativeSessionUnavailableError) return null;
            throw error;
          });
          if (!store.thread(thread.id)) return { changed: 0, turns: [] };
          if (transcript && record.forkedThroughNativeTurnId) {
            // The inherited turns are already represented in the Baton conversation.
            const inherited = transcript.findIndex(({ key }) => key === record.forkedThroughNativeTurnId);
            if (inherited < 0) throw new Error("The Codex fork no longer contains its original history boundary.");
            transcript = transcript.slice(inherited + 1);
          }
          const imported = transcript ? store.mergeNativeHistory(record, transcript) : 0;
          if (provider === "codex" && transcript) {
            codexHistory = { sessionId: record.nativeSessionId, turnIds: transcript.map(({ key }) => key) };
          }
          changed += imported;
          if (!transcript || imported) {
            const key = `${thread.id}:${provider}`;
            const entry = warm.get(key);
            if (entry) {
              clearTimeout(entry.timeout);
              warm.delete(key);
              await entry.session.close();
            }
          }
        } catch (error) {
          throw new HttpError(502, `Could not sync ${provider} history. ${errorMessage(error)}`);
        }
      }
      return { changed, turns: store.turns(thread.id), codexHistory };
    })().finally(() => { syncing.delete(project.id); });
    syncing.set(project.id, { threadId: thread.id, result });
    return result;
  }

  async function serveTurn(input: z.infer<typeof newTurn>, res: ServerResponse): Promise<void> {
    const { thread, project } = projectsThread(input.threadId);
    let images = decodeImages(input.images);
    if (input.retryTurnId && (!input.resumeCodexThread || images.length)) {
      throw new HttpError(400, "Retry with the original message attachments.");
    }
    if (!input.prompt && !images.length && !input.retryTurnId) throw new HttpError(400, "Enter a message or attach an image.");
    if (input.projectId && input.projectId !== project.id) {
      throw new HttpError(409, "This thread changed projects. Reopen it before sending a message.");
    }
    if (!settings(input.provider).enabled) throw new HttpError(409, "This provider is disabled in Settings.");
    if (login(input.provider).status === "waiting") throw new HttpError(409, "Finish signing in before starting a turn.");
    if ([...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Another turn is running in this repository.");
    }
    const { codexHistory } = await synchronize(thread, project);
    if (closing) throw new HttpError(503, "Baton is closing.");
    if (res.destroyed) return;
    requireThreadNotDeleting(thread.id);
    if (!store.thread(thread.id)) throw new HttpError(404, "Thread not found.");
    if ([...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Another turn is running in this repository.");
    }
    const permissionMode = store.permissionMode();
    if (input.permissionMode && input.permissionMode !== permissionMode) {
      throw new HttpError(409, "The global permission mode changed. Review the displayed mode and send again.", "permission_mode_changed");
    }
    const profile = providerProfile(input.provider, settings(input.provider));
    const linkedSession = store.nativeSession(thread.id, input.provider, profile);
    if (input.resumeCodexThread && (input.provider !== "codex"
      || linkedSession?.nativeSessionId !== input.resumeCodexThread)) {
      throw new HttpError(409, "This Baton thread is no longer linked to the Codex conversation you are retrying.");
    }
    const chain = store.turns(thread.id);
    if (input.retryTurnId) {
      const original = chain.find(({ id }) => id === input.retryTurnId);
      if (!original || original.provider !== "codex" || original.prompt !== input.prompt) {
        throw new HttpError(409, "The original Codex message is unavailable for retry.");
      }
      images = store.turnImages(original.id).map((image) => ({ ...image, id: randomUUID() }));
      if (!input.prompt && !images.length) throw new HttpError(400, "Enter a message or attach an image.");
    }
    const previous = chain.filter(({ status }) => status === "completed");
    const turn: Turn = {
      id: randomUUID(), parentId: chain.at(-1)?.id ?? null, threadId: thread.id,
      provider: input.provider, model: input.model, modelLabel: input.modelLabel, prompt: input.prompt,
      ...(images.length ? { images: images.map(({ id, name, mimeType }) => ({ id, name, mimeType })) } : {}),
      answer: "", activities: [], changes: [], status: "running", error: null,
      createdAt: Date.now(), completedAt: null,
    };
    const run: Active = {
      projectId: project.id, threadId: thread.id, provider: input.provider, signal: new AbortController(),
      pending: new Map(), done: Promise.withResolvers(),
      send(event) {
        if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + "\n");
      },
    };
    if (!store.start(turn, project.id, images)) throw new HttpError(409, "This thread changed while the turn was starting.");
    active.set(turn.id, run);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
    });
    res.on("close", () => { if (active.has(turn.id) && !res.writableEnded) stop(run); });
    run.send({ type: "history", turns: chain });
    run.send({ type: "turn", turn });

    const key = `${thread.id}:${input.provider}`;
    let entry = warm.get(key);
    clearTimeout(entry?.timeout);
    let before: string | undefined;
    let continuedInNewSession = false;
    let inheritedTurns: Set<string> | undefined;
    let origin: { wirePrompt: string; nativeKey?: string } | undefined;
    try {
      before = await snapshot(project.path);
      run.signal.signal.throwIfAborted();
      if (entry && (entry.permissionMode !== permissionMode
        || (input.resumeCodexThread && entry.session.nativeSessionId !== input.resumeCodexThread))) {
        const previousSession = entry.session;
        entry = undefined;
        warm.delete(key);
        await previousSession.close();
        run.signal.signal.throwIfAborted();
      }
      if (!entry) {
        let saved = linkedSession;
        const harness = driver(input.provider);
        const session = await harness.openSession(project.path, saved?.nativeSessionId, permissionMode, {
          restoreArchived: !!input.resumeCodexThread,
        }).catch(async (error: unknown) => {
          if (saved && error instanceof NativeSessionActiveWriterError) {
            if (codexHistory?.sessionId !== saved.nativeSessionId) {
              throw new Error("Baton could not verify that the previous Codex turn had finished. Your message was not sent.");
            }
            run.signal.signal.throwIfAborted();
            continuedInNewSession = true;
            const lastNativeTurn = codexHistory.turnIds.at(-1);
            if (lastNativeTurn && harness.forkSession) {
              const inherited = store.nativeTurnIds(saved, new Set(codexHistory.turnIds));
              const through = previous.findLast(({ id, external }) => !external && inherited.has(id));
              if (through || !saved.forkedThroughNativeTurnId) {
                const fork = await harness.forkSession(project.path, saved.nativeSessionId, lastNativeTurn, permissionMode);
                if (fork) {
                  saved = { ...saved, nativeSessionId: fork.nativeSessionId, throughTurnId: through?.id ?? null,
                    forkedThroughNativeTurnId: lastNativeTurn };
                  inheritedTurns = inherited;
                  const label = "Continued in a new Codex session with the original history";
                  turn.activities.push({ kind: "tool", label });
                  run.send({ type: "activity", label });
                  return fork;
                }
              }
            }
            run.signal.signal.throwIfAborted();
            saved = undefined;
            const label = "Continued in a new Codex session with recent Baton history";
            turn.activities.push({ kind: "tool", label });
            run.send({ type: "activity", label });
            return harness.openSession(project.path, undefined, permissionMode);
          }
          if (input.resumeCodexThread) {
            throw new Error(`thread/resume: thread ${input.resumeCodexThread} is still unavailable for retry. ${errorMessage(error)}`, { cause: error });
          }
          if (!saved || !(error instanceof NativeSessionUnavailableError)) throw error;
          run.signal.signal.throwIfAborted();
          saved = undefined;
          const label = "Replaced unavailable native session";
          turn.activities.push({
            kind: "tool", label,
            detail: "Baton will restore recent history into a new session.",
          });
          run.send({ type: "activity", label });
          return harness.openSession(project.path, undefined, permissionMode);
        });
        entry = { session, permissionMode, record: saved ?? {
          threadId: thread.id, provider: input.provider, profile,
          nativeSessionId: session.nativeSessionId, throughTurnId: null,
        } };
        warm.set(key, entry);
        // Claude preselects its ID and creates the native session during the turn.
        if (!saved && !continuedInNewSession && input.provider !== "claude") store.saveNativeSession(entry.record);
      }
      run.session = entry.session;
      run.signal.signal.throwIfAborted();
      if (input.model) await entry.session.setModel(input.model, input.reasoning);
      const throughTurnId = continuedInNewSession ? entry.record.throughTurnId
        : store.nativeSession(thread.id, input.provider, entry.record.profile)?.throughTurnId ?? null;
      const seen = previous.findIndex(({ id }) => id === throughTurnId);
      const missing = previous.slice(seen + 1);
      const alreadyNative = inheritedTurns ?? store.nativeTurnIds(entry.record);
      const delta = historyItems(missing.filter(({ id }) => !alreadyNative.has(id)));
      if (delta.length && entry.session.injectHistory) {
        await entry.session.injectHistory(delta);
        entry.record = { ...entry.record, throughTurnId: missing.at(-1)!.id };
        if (!continuedInNewSession) store.saveNativeSession(entry.record);
      }
      if (continuedInNewSession) {
        if (before !== await snapshot(project.path)) {
          before = undefined;
          throw new Error("The workspace changed while Baton was opening a new Codex session. Your message was not sent.");
        }
        run.signal.signal.throwIfAborted();
        entry.record = { ...entry.record, throughTurnId: previous.at(-1)?.id ?? null };
        store.saveNativeSession(entry.record);
      }
      run.signal.signal.throwIfAborted();
      const inlineContext = delta.length && !entry.session.injectHistory
        ? `Prior turns from the same thread (JSON):\n${JSON.stringify(delta)}` : undefined;
      const turnInput = { prompt: input.prompt, inlineContext, ...(images.length ? { images } : {}) };
      origin = { wirePrompt: formatTurnPrompt(turnInput) };
      const steer = entry.session.steer?.bind(entry.session);
      if (steer) {
        run.steer = async (prompt) => {
          if ((turn.steers?.length ?? 0) >= 32) throw new HttpError(409, "This turn has reached its steer limit. Queue the message for the next turn.");
          try { await steer(prompt); }
          catch (error) { throw new HttpError(409, errorMessage(error)); }
          const message = { id: randomUUID(), prompt, createdAt: Date.now() };
          (turn.steers ??= []).push(message);
          try { store.saveSteers(turn); }
          catch { /* The provider accepted the message. Retry saving it when the turn finishes. */ }
          run.send({ type: "steer", message });
        };
        run.send({ type: "steerable", enabled: true });
      }
      for await (const event of entry.session.startTurn(turnInput)) {
        run.signal.signal.throwIfAborted();
        if (event.kind === "assistant_text") {
          if (turn.answer.length < 256_000) {
            const text = event.text.slice(0, 256_000 - turn.answer.length);
            turn.answer += text;
            run.send({ type: "text", text });
          }
        } else if (event.kind === "reasoning") {
          const text = event.text.slice(0, 64_000 - (turn.reasoning?.length ?? 0));
          if (text) {
            turn.reasoning = (turn.reasoning ?? "") + text;
            run.send({ type: "reasoning", text });
          }
        } else if (event.kind === "command_output") {
          commandOutput.append(turn.id, event.commandId, event.text, event.fallback);
          if (event.text && !turn.activities.some(({ commandId }) => commandId === event.commandId)) {
            const activity = { kind: "command", label: "Command output", commandId: event.commandId } as const;
            turn.activities = updateCommand(turn.activities, activity);
            run.send({ type: "command", activity });
          }
        } else if (event.kind === "approval" || event.kind === "question") {
          run.pending.set(event.requestId, event);
          run.send({ type: "interaction", interaction: event });
        } else if (event.kind === "done") {
          turn.status = event.status;
          turn.error = event.error || null;
          origin.nativeKey = event.nativeTurnId;
        } else if ("label" in event) {
          const label = event.label.slice(0, 160);
          if (label !== "Tool update") run.send({ type: "activity", label });
          if (!(event.kind === "command" && event.commandId)
            && turn.activities.filter(({ commandId }) => !commandId).length >= 40) continue;
          const detail = JSON.stringify(event.data)?.slice(0, 2_000);
          if (event.kind === "command" && event.commandId) {
            commandOutput.track(turn.id, event.commandId, !!event.commandFinished);
            const activity = { kind: event.kind, label, detail, commandId: event.commandId } as const;
            turn.activities = updateCommand(turn.activities, activity);
            run.send({ type: "command", activity });
          } else {
            turn.activities.push({ kind: event.kind, label, detail });
          }
        }
      }
      if (turn.status === "running") throw new Error("The provider ended without a completed turn.");
    } catch (error) {
      turn.status = run.signal.signal.aborted ? "interrupted" : "failed";
      turn.error = run.signal.signal.aborted ? "Turn stopped." : errorMessage(error);
    } finally {
      if (run.steer) {
        run.steer = undefined;
        run.send({ type: "steerable", enabled: false });
      }
      commandOutput.finishTurn(turn.id);
      try {
        if (entry && (turn.status !== "completed" || run.signal.signal.aborted)) {
          warm.delete(key);
          await entry.session.close();
        }
        if (before) {
          try {
            turn.changes = await changesBetween(project.path, before, await snapshot(project.path));
          } catch (error) {
            turn.error = [turn.error, `Could not capture Git changes. ${errorMessage(error)}`].filter(Boolean).join(" ");
          }
        }
        turn.completedAt = Date.now();
        await run.steering?.catch(() => {});
        if (origin && turn.steers?.length) origin.wirePrompt = [origin.wirePrompt, ...turn.steers.map(({ prompt }) => prompt)].join("\n");
        store.finish(turn, entry?.record, origin);
        if (entry && warm.get(key) === entry) {
          entry.record.throughTurnId = turn.id;
          const session = entry.session;
          entry.timeout = setTimeout(() => {
            warm.delete(key);
            void session.close();
          }, 15 * 60_000).unref();
        }
        run.send({ type: "finished", turn });
      } catch (error) {
        warm.delete(key);
        await entry?.session.close();
        throw error;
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
    const localRequest = req.headers["x-baton"] === "1" && (!req.headers.origin || req.headers.origin === `http://${host}`);
    if (req.method === "GET") {
      if (path[1] === "turns" && path.length === 4 && path[3] === "command-output") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const turnId = z.uuid().parse(path[2]);
        const commandId = z.string().min(1).max(250).parse(url.searchParams.get("command"));
        if (!commandOutput.subscribe(turnId, commandId, res)) throw new HttpError(404, "Command output is no longer available.");
        return;
      }
      if (url.pathname === "/api/permissions") return json(res, { permissionMode: store.permissionMode() });
      if (url.pathname === "/api/queue-mode") return json(res, { queueMode: store.queueMode() });
      if (path[1] === "images" && path.length === 3) {
        const image = store.image(z.uuid().parse(path[2]));
        if (!image) throw new HttpError(404, "Image not found.");
        res.writeHead(200, {
          "Content-Type": image.mimeType, "Content-Length": image.data.length, "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.end(image.data);
        return;
      }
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
      if (!localRequest) {
        throw new HttpError(403, "This request must come from the local Baton app.");
      }
      const data = await body(req, path[1] === "turns" && path.length === 2 ? maxEncodedImageBytes + 256_000 : undefined);
      if (url.pathname === "/api/permissions") {
        const config = z.object({ permissionMode: permissionModes }).parse(data);
        store.savePermissionMode(config.permissionMode);
        return json(res, config);
      }
      if (url.pathname === "/api/queue-mode") {
        const config = z.object({ queueMode: z.enum(queueModes) }).parse(data);
        store.saveQueueMode(config.queueMode);
        return json(res, config);
      }
      if (options.desktop && url.pathname === "/api/appearance") {
        const { theme } = z.object({ theme: z.enum(["system", "light", "dark"]) }).parse(data);
        store.saveTheme(theme);
        return json(res, { theme });
      }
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
        if (path.length === 4 && path[3] === "project") {
          const { thread } = projectsThread(z.uuid().parse(path[2]));
          requireThreadNotDeleting(thread.id);
          const { projectId } = threadProject.parse(data);
          if (!store.project(projectId)) throw new HttpError(404, "Project not found.");
          if (thread.projectId === projectId) return json(res, thread);
          const moved = store.moveEmptyThread(thread.id, projectId);
          if (!moved) throw new HttpError(409, "The project can only be changed before the first turn.");
          return json(res, moved);
        }
        if (path.length === 4 && path[3] === "delete") {
          await deleteThread(z.uuid().parse(path[2]));
          return json(res, {});
        }
        if (path[2] && path[3] === "sync-native") {
          const { thread, project } = projectsThread(path[2]);
          const { changed, turns } = await synchronize(thread, project);
          return json(res, { changed, turns });
        }
        if (path[2] && path[3] === "native-sessions") {
          const { thread, project } = projectsThread(path[2]);
          requireThreadNotDeleting(thread.id);
          if ([...active.values()].some((run) => run.threadId === thread.id)) {
            throw new HttpError(409, "Finish the current turn before opening a native session.");
          }
          const links = [];
          for (const provider of providerId.options) {
            const config = settings(provider);
            const record = store.nativeSession(thread.id, provider, providerProfile(provider, config));
            if (record) links.push(nativeLink(record, config, project.path));
          }
          await Promise.all(closeThreadSessions(thread.id));
          requireThreadNotDeleting(thread.id);
          if (!store.thread(thread.id)) throw new HttpError(404, "Thread not found.");
          return json(res, links);
        }
        const { projectId } = threadProject.parse(data);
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
        if (path[3] === "steer" && path.length === 4) {
          if (!run.steer || run.signal.signal.aborted) throw new HttpError(409, "Steering is unavailable for this turn. Queue the message instead.");
          if (run.steering) throw new HttpError(409, "A steer message is already being sent.");
          const { prompt } = z.object({ prompt: steerPrompt }).parse(data);
          const steering = run.steering = run.steer(prompt);
          try { await steering; }
          finally { run.steering = undefined; }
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
    theme: () => store.theme(),
    handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
      if (req.url !== "/api" && !req.url?.startsWith("/api/")) return next();
      void route(req, res).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) return res.end();
        const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
        json(res, {
          error: error instanceof z.ZodError ? "Check the request fields and try again." : errorMessage(error),
          code: error instanceof HttpError ? error.code : undefined,
        }, status);
      });
    },
    close(): Promise<void> {
      closing ??= (async () => {
        for (const job of logins.values()) job.controller.abort();
        await Promise.all([...logins.values()].map((job) => job.settled.promise));
        await Promise.allSettled([...syncing.values()].map(({ result }) => result));
        await Promise.allSettled(deleting.values());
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
