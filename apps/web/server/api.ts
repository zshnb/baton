import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { gt, parse as parseVersion } from "semver";
import { z } from "zod";
import { NativeSessionActiveWriterError, NativeSessionReferencedError, NativeSessionUnavailableError, type HarnessDriver, type HarnessSession, type PermissionMode, type Quota } from "@baton/harness";
import { artifactInstructions } from "../artifact.ts";
import { attachmentLimit, exceedsAttachmentSize, maxAttachmentBytes, turnContentType } from "../src/attachments.ts";
import { imageTypes, maxImageBytes, maxPreviewImageBytes, type DisplayImageType, type ImageType } from "../src/images.ts";
import { isProjectFileLink } from "../src/links.ts";
import { fileSearchQueryLimit, skillSearchQueryLimit } from "../src/mentions.ts";
import type { Catalog, Interaction, LoginState, NativeSessionRecord, Project, ProjectDeletion, Provider, ProviderStatus, PublicRelease, StreamMessage, Thread, ThreadView, Turn, WorkspaceChange } from "../src/types.ts";
import { conversationWidths, providerExecutable, queueModes, updateActivity } from "../src/types.ts";
import { activityFiles } from "../src/activity-files.ts";
import { CommandOutputHub } from "./command-output.ts";
import { attachmentName, stageAttachments } from "./attachments.ts";
import { ProjectFileSearch } from "./file-search.ts";
import { currentBranch, changesBetween, checkpointTree, deleteCheckpoints, deleteThreadCheckpoints, gitCheckouts, locateProject, restoreCheckpoint, saveCheckpoint, saveSafetyCheckpoint, scratchProject, snapshot } from "./git.ts";
import { buildHandoffNotice, HistoryMcpServer, type HistoryLease } from "./history-mcp.ts";
import { loadThreadImage, sendImageResponse, sniffDisplayImageType } from "./images.ts";
import { externalLink, openProjectFile, openProjectFolder, resolveLocalFile, resolveProjectFile, revealProjectFile } from "./links.ts";
import { McpAdapters } from "./mcp-adapters.ts";
import { McpProbeService } from "./mcp-probe.ts";
import { McpRegistry, McpRegistryError } from "./mcp-registry.ts";
import { configuredDriver, defaultProviderSettings, modelVisibility, providerConfig, providerConnection, providerDirectory, providerId, providerProfile } from "./providers.ts";
import { SkillManager, SkillManagerError } from "./skill-manager.ts";
import { SkillSearch } from "./skills.ts";
import { Store, type StoredAttachment, type StoredImage } from "./store.ts";

const permissionModes = z.enum(["auto", "full-access"]);
const steerPrompt = z.string().trim().min(1).max(25_000);
const maxEncodedImageBytes = Math.ceil(maxImageBytes / 3) * 4;
// Keep the legacy JSON transport bounded. The composer sends raw bytes.
const maxEncodedAttachmentBytes = Math.ceil(25 * 1024 * 1024 / 3) * 4;
const mcpServerConfigSchema = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string().trim().min(1).max(4_000),
    args: z.array(z.string().max(4_000)).max(200).optional(),
    env: z.record(z.string().min(1).max(256), z.string().max(16_384)).optional(),
    cwd: z.string().max(4_000).optional(),
    timeoutSeconds: z.number().int().positive().max(3_600).optional(),
    extras: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    transport: z.literal("http"),
    url: z.string().trim().url().max(4_000),
    headers: z.record(z.string().min(1).max(256), z.string().max(16_384)).optional(),
    bearerTokenEnvVar: z.string().max(256).optional(),
    timeoutSeconds: z.number().int().positive().max(3_600).optional(),
    extras: z.record(z.string(), z.unknown()).optional(),
  }),
]);
const newTurn = z.object({
  threadId: z.string().uuid(),
  projectId: z.uuid().nullish(),
  provider: providerId,
  model: z.string().max(250).default(""),
  modelLabel: z.string().trim().min(1).max(250),
  reasoning: z.string().max(40).optional(),
  permissionMode: permissionModes.optional(),
  resumeCodexThread: z.uuid().optional(),
  retryTurnId: z.uuid().optional(),
  rerunOfTurnId: z.uuid().optional(),
  freshSession: z.boolean().optional(),
  nativeSessionId: z.string().trim().min(1).max(250).optional(),
  prompt: z.string().trim().max(25_000),
  images: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    mimeType: z.enum(imageTypes),
    data: z.string().min(1).max(maxEncodedImageBytes),
  })).default([]),
  attachments: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    mimeType: z.string().max(255).optional(),
    data: z.union([z.string().max(maxEncodedAttachmentBytes), z.instanceof(Buffer)]),
  })).default([]),
});
const threadProject = z.object({ projectId: z.uuid().nullable() });
const response = z.object({
  requestId: z.string().min(1).max(100),
  decision: z.enum(["allow", "deny", "cancel"]).optional(),
  answers: z.record(z.string(), z.array(z.string().max(4_000)).max(12)).optional(),
});

type SessionEntry = { mcpRevision: number; session: HarnessSession; history: HistoryLease; record: NativeSessionRecord; permissionMode: PermissionMode; imageModel?: string; timeout?: ReturnType<typeof setTimeout> };
type Active = {
  projectId: string;
  threadId: string;
  provider: Provider;
  turn: Turn;
  session?: HarnessSession;
  history?: HistoryLease;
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

const releasesUrl = "https://github.com/zshnb/baton/releases";
const githubRelease = z.object({
  tag_name: z.string(),
  body: z.string().nullish(),
  assets: z.array(z.object({ name: z.string(), state: z.string() })),
});

async function latestPublicRelease(signal: AbortSignal): Promise<Partial<z.infer<typeof githubRelease>> & { tag_name: string }> {
  const response = await fetch("https://api.github.com/repos/zshnb/baton/releases/latest", {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Baton" },
    signal,
  }).catch(() => null);
  if (response?.ok) {
    const result = githubRelease.safeParse(await response.json().catch(() => null));
    if (result.success) return result.data;
  }

  // GitHub's public download pages remain available when the anonymous API quota is exhausted.
  const redirect = await fetch(`${releasesUrl}/latest`, { method: "HEAD", redirect: "manual", signal }).catch(() => null);
  const location = redirect?.headers.get("location");
  const tagPrefix = `${releasesUrl}/tag/`;
  if (location?.startsWith(tagPrefix)) return { tag_name: location.slice(tagPrefix.length) };
  throw new HttpError(502, "Could not reach the latest GitHub Release.");
}

async function publicReleaseNotes(downloadBase: string, signal: AbortSignal): Promise<string | undefined> {
  const manifest = await fetch(`${downloadBase}/latest.json`, { signal }).catch(() => null);
  if (manifest?.ok) {
    const result = z.object({ notes: z.string() }).safeParse(await manifest.json().catch(() => null));
    if (result.success && result.data.notes.trim()) return result.data.notes.trim();
  }
  const changelog = await fetch(`${downloadBase}/CHANGELOG.md`, { signal }).catch(() => null);
  if (changelog?.ok) return (await changelog.text().catch(() => "")).trim() || undefined;
}

async function checkPublicRelease(currentVersion: string): Promise<PublicRelease | null> {
  const current = parseVersion(currentVersion);
  if (!current) throw new HttpError(400, "Baton's current version is invalid.");
  const signal = AbortSignal.timeout(15_000);
  const release = await latestPublicRelease(signal);
  const latest = parseVersion(release.tag_name);
  if (!latest) throw new HttpError(502, "GitHub returned an invalid release version.");
  if (!gt(latest, current)) return null;

  const tag = encodeURIComponent(release.tag_name);
  const downloadBase = `${releasesUrl}/download/${tag}`;
  const asset = `Baton-${latest.version}-macos-${process.arch}.dmg`;
  const downloadUrl = `${downloadBase}/${asset}`;
  const [notes, hasInstaller] = await Promise.all([
    release.assets ? release.body?.trim() : publicReleaseNotes(downloadBase, signal),
    release.assets
      ? release.assets.some(({ name, state }) => name === asset && state === "uploaded")
      : fetch(downloadUrl, { method: "HEAD", signal }).then(({ ok }) => ok, () => false),
  ]);
  return {
    version: latest.version,
    notes: notes || undefined,
    url: `${releasesUrl}/tag/${tag}`,
    downloadUrl: hasInstaller ? downloadUrl : undefined,
  };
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

// Allow large file lists while bounding the JSON allocation independently of file data.
const maxTurnMetadataBytes = 32 * 1024 * 1024;
const uploadHeader = newTurn.extend({
  images: z.never().optional(),
  attachments: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    mimeType: z.string().max(255),
    size: z.int().nonnegative(),
  })).min(1),
});

async function readTurnUpload(req: IncomingMessage) {
  const headerSize = Number(req.headers["x-baton-header-bytes"]);
  if (!Number.isInteger(headerSize) || headerSize < 1 || headerSize > maxTurnMetadataBytes) {
    throw new HttpError(400, "Invalid attachment header size.");
  }
  const header = Buffer.allocUnsafe(headerSize);
  let input: z.infer<typeof uploadHeader> | undefined;
  let data: Buffer | undefined;
  let offset = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    let bytes = chunk as Buffer;
    if (!data) {
      const copied = bytes.copy(header, offset);
      offset += copied;
      if (offset < headerSize) continue;
      let metadata: unknown;
      try {
        metadata = JSON.parse(header.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid attachment header.");
      }
      input = uploadHeader.parse(metadata);
      if (exceedsAttachmentSize(input.attachments)) throw new HttpError(413, attachmentLimit);
      const size = input.attachments.reduce((sum, file) => sum + file.size, 0);
      if (req.headers["content-length"] && Number(req.headers["content-length"]) !== headerSize + size) {
        throw new HttpError(400, "Attachment size mismatch.");
      }
      data = Buffer.allocUnsafe(size);
      offset = 0;
      bytes = bytes.subarray(copied);
    }
    if (offset + bytes.length > data.length) throw new HttpError(400, "Attachment size mismatch.");
    offset += bytes.copy(data, offset);
  }
  if (!input || !data || offset !== data.length) throw new HttpError(400, "Incomplete attachment upload.");
  const files = data;
  offset = 0;
  const attachments = input.attachments.map(({ size, ...file }) => {
    const start = offset;
    offset += size;
    return { ...file, data: files.subarray(start, offset) };
  });
  return { ...input, attachments };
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

function decodeAttachments(input: z.infer<typeof newTurn>) {
  const images = decodeImages(input.images);
  const attachments: StoredAttachment[] = [];
  let imageBytes = images.reduce((total, image) => total + image.data.length, 0);
  let totalBytes = imageBytes;
  for (const { name, mimeType, data: encoded } of input.attachments) {
    const data = typeof encoded === "string" ? Buffer.from(encoded, "base64") : encoded;
    totalBytes += data.length;
    if (totalBytes > maxAttachmentBytes) throw new HttpError(413, attachmentLimit);
    if (typeof encoded === "string" && data.toString("base64") !== encoded) throw new HttpError(400, "Invalid attachment data.");
    const file = { id: randomUUID(), name: attachmentName(name), data };
    const imageType = imageTypes.find((type) => type === mimeType);
    if (imageType && imageBytes + data.length <= maxImageBytes && matchesImageType(data, imageType)) {
      images.push({ ...file, mimeType: imageType });
      imageBytes += data.length;
    } else attachments.push(file);
  }
  return { images, attachments };
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

const displayImageExtensionByMime: Record<DisplayImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "image/svg+xml": "svg",
};

export function createApi(options: {
  directory?: string;
  drivers?: Record<Provider, HarnessDriver>;
  desktop?: boolean;
  onActiveTurnsChanged?: (count: number) => void;
  openUrl?: (url: string) => void | Promise<void>;
  openFile?: (file: string) => void | Promise<void>;
  revealFile?: (file: string) => void | Promise<void>;
} = {}) {
  const directory = options.directory ?? process.env.BATON_DATA_DIR ?? join(homedir(), ".baton");
  const store = new Store(directory);
  const historyMcp = new HistoryMcpServer(store);
  const commandOutput = new CommandOutputHub();
  const fileSearch = new ProjectFileSearch();
  const skillManager = new SkillManager(directory, () => store.skillSharedDir());
  const skillSearch = new SkillSearch(directory, { getSharedDir: () => skillManager.sharedDir() });
  const mcpAdapters = new McpAdapters(directory);
  const mcpRegistry = new McpRegistry(store, mcpAdapters);
  const mcpProbe = new McpProbeService(directory, mcpAdapters, (provider) => settings(provider).executable);
  const warm = new Map<string, SessionEntry>();
  const active = new Map<string, Active>();
  const changeBaselineUpgrades = new Map<string, Promise<void>>();
  const workspaceOperations = new Map<string, Promise<void>>();
  const deleting = new Map<string, Promise<WorkspaceChange>>();
  const deletingProjects = new Map<string, { path: string; result: Promise<ProjectDeletion> }>();
  const logins = new Map<Provider, LoginJob>();
  const catalogCache = new Map<string, { expires: number; value?: ProviderStatus; pending?: Promise<ProviderStatus> }>();
  const quotaReads = new Map<Provider, { expires: number; value: Promise<Quota> }>();
  const observedQuotas = new Map<Provider, Quota>();
  let closing: Promise<void> | undefined;

  function projectsThread(id: string): { thread: Thread; project: Project } {
    const thread = store.thread(id);
    const project = thread && store.workspaceForThread(id);
    if (!thread || !project) throw new HttpError(404, "Thread not found.");
    return { thread, project };
  }

  async function withStandaloneWorkspace(save: (workspace: Omit<Project, "id">) => Thread): Promise<Thread> {
    const workspace = await scratchProject(join(directory, "standalone"));
    try {
      return save(workspace);
    } catch (error) {
      await rm(workspace.path, { recursive: true, force: true });
      throw error;
    }
  }

  const settings = (provider: Provider) => providerConfig.parse({ ...defaultProviderSettings, ...store.providerSettings(provider) });
  const profileFor = (provider: Provider) => providerProfile(provider, directory);
  const driver = (provider: Provider, profile = profileFor(provider)) =>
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

  function invalidateCatalog(provider: Provider) {
    for (const key of catalogCache.keys()) if (key.startsWith(`${provider}:`)) catalogCache.delete(key);
  }

  async function discoveredModel(provider: Provider, project?: Project, stale = false): Promise<Catalog[Provider]> {
    const scopedProject = provider === "deepseek" ? undefined : project;
    const key = `${provider}:${scopedProject?.id ?? ""}`;
    const previous = catalogCache.get(key);
    if (previous?.value && previous.expires > Date.now()) return previous.value;
    if (previous?.pending) return stale && previous.value ? previous.value : previous.pending;
    const entry: NonNullable<typeof previous> = { expires: 0, value: previous?.value };
    entry.pending = probe(provider, scopedProject?.path ?? tmpdir()).then((value) => {
      entry.value = value;
      entry.expires = Date.now() + 90_000;
      entry.pending = undefined;
      return value;
    });
    catalogCache.set(key, entry);
    return stale && entry.value ? entry.value : entry.pending;
  }

  function catalogProject(id: string | null): Project | undefined {
    if (id === null) return undefined;
    const project = store.project(id);
    if (!project) throw new HttpError(404, "Project not found.");
    return project;
  }

  async function visibleModels(provider: Provider, project?: Project, stale = false): Promise<Catalog[Provider]> {
    const status = await discoveredModel(provider, project, stale);
    const { hiddenModelIds } = settings(provider);
    return hiddenModelIds?.length
      ? { ...status, hiddenModelIds, models: status.models.filter(({ id }) => !hiddenModelIds.includes(id)) }
      : status;
  }

  async function models(project?: Project): Promise<Catalog> {
    const entries = await Promise.all(providerId.options.map(async (provider) => [provider, await visibleModels(provider, project)] as const));
    return Object.fromEntries(entries) as Catalog;
  }

  async function providerQuota(provider: Provider): Promise<Quota> {
    if (!settings(provider).enabled || login(provider).status === "waiting") return {};
    let reading = observedQuotas.get(provider);
    const cached = quotaReads.get(provider);
    if (cached && cached.expires > Date.now()) {
      reading = await cached.value;
    } else {
      const harness = driver(provider);
      if (harness.readQuota) {
        const value = harness.readQuota(tmpdir()).catch(() => ({}));
        quotaReads.set(provider, { expires: Date.now() + 30_000, value });
        reading = await value;
      }
    }
    const now = Date.now() / 1_000;
    const activeWindows = ({ fiveHour, weekly }: Omit<Quota, "groups">) => ({
      fiveHour: fiveHour?.resetsAt && fiveHour.resetsAt <= now ? undefined : fiveHour,
      weekly: weekly?.resetsAt && weekly.resetsAt <= now ? undefined : weekly,
    });
    const groups = reading?.groups && Object.fromEntries(Object.entries(reading.groups)
      .map(([group, windows]) => [group, activeWindows(windows)]));
    return { ...activeWindows(reading ?? {}), groups };
  }

  function requireIdleProvider(provider: Provider): void {
    if (workspaceOperations.size || deletingProjects.size || login(provider).status === "waiting"
      || [...active.values()].some((run) => run.provider === provider)) {
      throw new HttpError(409, "Finish the current turn or sign-in before changing this provider.");
    }
  }

  async function closeSession(entry: SessionEntry): Promise<void> {
    clearTimeout(entry.timeout);
    await Promise.all([entry.history.close(), entry.session.close()]);
  }

  async function resetProvider(provider: Provider): Promise<void> {
    invalidateCatalog(provider);
    quotaReads.delete(provider);
    observedQuotas.delete(provider);
    const sessions: Promise<void>[] = [];
    for (const [key, entry] of warm) {
      if (!key.endsWith(`:${provider}`)) continue;
      warm.delete(key);
      sessions.push(closeSession(entry));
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
          publishUrl: (url) => {
            if (signal.aborted) return;
            job.state = { status: "waiting", url };
            const target = url.startsWith("https:") ? externalLink(url) : undefined;
            if (target) {
              void Promise.resolve().then(() => options.openUrl?.(target)).catch(() => {});
            }
          },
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
        invalidateCatalog(provider);
        job.settled.resolve();
      }
    })();
    return job.state;
  }

  function stop(run: Active): void {
    run.signal.abort(new Error("Turn stopped."));
    void run.history?.close();
    void run.session?.close();
  }

  function closeThreadSessions(threadId: string): Promise<void>[] {
    const sessions: Promise<void>[] = [];
    for (const [key, entry] of warm) {
      if (entry.record.threadId !== threadId) continue;
      warm.delete(key);
      sessions.push(closeSession(entry));
    }
    return sessions;
  }

  function requireThreadNotDeleting(id: string): void {
    if (deleting.has(id)) throw new HttpError(409, "This thread is being deleted.");
  }

  function requireProjectNotDeleting(id: string): void {
    if (deletingProjects.has(id)) throw new HttpError(409, "This project is being deleted.", "repository_busy");
  }

  function deleteProject(id: string): Promise<ProjectDeletion> {
    const existing = deletingProjects.get(id);
    if (existing) return existing.result;
    const project = store.project(id);
    if (!project) return Promise.resolve({ threadIds: [] });
    const threadIds = store.projectThreadIds(id);
    if (workspaceOperations.has(id) || threadIds.some((threadId) => deleting.has(threadId))
      || [...active.values()].some((run) => run.projectId === id)) {
      throw new HttpError(409, "Finish the current operation in this repository before deleting the project.", "repository_busy");
    }
    const result = (async () => {
      await Promise.all(threadIds.flatMap(closeThreadSessions));
      const backupRef = store.recovery(id);
      const removed = store.deleteProject(id);
      for (const provider of providerId.options) catalogCache.delete(`${provider}:${id}`);
      fileSearch.invalidate(project.path);
      skillSearch.invalidate(project.path);
      return { threadIds: removed, backupRef };
    })().finally(() => deletingProjects.delete(id));
    deletingProjects.set(id, { path: project.path, result });
    return result;
  }

  function deleteThread(id: string): Promise<WorkspaceChange> {
    const existing = deleting.get(id);
    if (existing) return existing;
    if ([...active.values()].some((run) => run.threadId === id)) {
      throw new HttpError(409, "Finish the current turn before deleting this thread.");
    }
    const thread = store.thread(id);
    if (!thread) return Promise.resolve({});
    const project = store.workspaceForThread(id)!;
    requireProjectNotDeleting(project.id);
    if (workspaceOperations.has(project.id)) throw new HttpError(409, "This repository has a workspace operation in progress.");
    const remove = async (): Promise<WorkspaceChange> => {
      await Promise.all(closeThreadSessions(id));
      const retained = await deleteNativeSessions(project, store.nativeSessions(id));
      store.deleteThread(id);
      await deleteThreadCheckpoints(project.path, id);
      return retained.length ? { retainedCodexHistory: true } : {};
    };
    const result = (store.recovery(project.id) ? mutateWorkspace(project, thread, remove) : remove())
      .finally(() => deleting.delete(id));
    deleting.set(id, result);
    return result;
  }

  async function deleteNativeSessions(project: Project, sessions: NativeSessionRecord[]): Promise<NativeSessionRecord[]> {
    // Claude Code and DeepSeek Harness have no per-session deletion command.
    let pending = sessions.filter(({ provider }) => provider !== "claude" && provider !== "deepseek");
    const busy: NativeSessionRecord[] = [];
    while (pending.length) {
      const referenced: NativeSessionRecord[] = [];
      for (const session of pending) {
        const { provider, profile, nativeSessionId } = session;
        if (profile !== profileFor(provider)) continue;
        try {
          const harness = driver(provider, profile);
          if (!harness.deleteNativeSession) throw new Error("This driver does not support native deletion.");
          await harness.deleteNativeSession(project.path, nativeSessionId);
        } catch (error) {
          if (error instanceof NativeSessionUnavailableError) continue;
          if (error instanceof NativeSessionActiveWriterError) busy.push(session);
          else if (error instanceof NativeSessionReferencedError) referenced.push(session);
          else throw new HttpError(502, `Could not delete the ${provider} conversation. ${errorMessage(error)}`);
        }
      }
      // Retry after removing forks from this deletion set. Preserve history needed by any surviving fork.
      if (referenced.length === pending.length) return [...busy, ...referenced];
      pending = referenced;
    }
    return busy;
  }

  function checkpointRef(turn: Pick<Turn, "threadId" | "id">, phase: "base" | "after" | "changes-base"): string {
    return `refs/baton/checkpoints/${turn.threadId}/${turn.id}/${phase}`;
  }

  function upgradeChangeBaselines(threadId: string, project: Project): Promise<void> {
    const pending = changeBaselineUpgrades.get(threadId);
    if (pending) return pending;
    const legacy = store.legacyChangeBaselines(threadId);
    if (!legacy.length) return Promise.resolve();
    const upgrade = (async () => {
      const checkouts = await gitCheckouts(project.path);
      for (const turn of legacy) {
        const checkout = checkouts.find(({ time }) => time <= turn.completedAt);
        const branch = checkout?.branch ?? checkouts.at(-1)?.from ?? "";
        if (!checkout || checkout.time < turn.createdAt) {
          store.saveChangeBaseline(turn.id, branch);
          continue;
        }
        const ref = checkpointRef({ id: turn.id, threadId }, "changes-base");
        try {
          const changes = await changesBetween(project.path, checkout.commit, turn.afterCheckpoint, undefined, false);
          await saveCheckpoint(project.path, ref, await checkpointTree(project.path, checkout.commit));
          if (!store.saveChangeBaseline(turn.id, branch, ref, changes)) await deleteCheckpoints(project.path, new Set([ref]));
        } catch { /* A historical checkpoint or reflog object may no longer be available. */ }
      }
    })().finally(() => changeBaselineUpgrades.delete(threadId));
    changeBaselineUpgrades.set(threadId, upgrade);
    return upgrade;
  }

  async function view(threadId: string, project: Project, leaf?: string): Promise<ThreadView> {
    await upgradeChangeBaselines(threadId, project);
    const result = store.view(threadId, leaf);
    const latestCodex = result.turns.findLast((turn) => turn.provider === "codex"
      && (turn.status === "completed" || turn.contextUsage));
    if (latestCodex && !latestCodex.contextUsage) {
      const native = store.latestNativeCodexTurn([latestCodex], profileFor("codex"));
      if (native) {
        const usage = await driver("codex").readTurnContextUsage?.(native.nativeSessionId, native.nativeKey);
        if (usage) {
          store.saveContextUsage(latestCodex.id, usage);
          latestCodex.contextUsage = usage;
        }
      }
    }
    const abandoned = (turn: Pick<Turn, "status" | "id">) => turn.status === "running" && !active.has(turn.id);
    const normalize = (variant: NonNullable<Turn["variants"]>[number]) => abandoned(variant)
      ? { ...variant, status: "interrupted" as const } : variant;
    result.turns = result.turns.map((turn) => ({
      ...turn,
      ...(turn.variants && { variants: turn.variants.map(normalize) }),
      ...(abandoned(turn) && { status: "interrupted", error: "The last local server stopped during this turn.",
        canRerun: !turn.external && !!turn.baseCheckpoint }),
    }));
    if (result.detachedRoots) result.detachedRoots = result.detachedRoots.map(normalize);
    const completed = result.turns.filter(({ status }) => status === "completed");
    const branchAnchorId = result.turns.at(-1)?.branchAnchorId ?? "";
    const activeNativeProviders = providerId.options.filter((provider) =>
      store.hasActiveNativeSession(threadId, provider, profileFor(provider), branchAnchorId, completed));
    if (activeNativeProviders.length) result.activeNativeProviders = activeNativeProviders;
    const nativeSessions = providerId.options.flatMap((provider) =>
      store.branchNativeSessions(threadId, provider, profileFor(provider), branchAnchorId, completed));
    if (nativeSessions.length) result.nativeSessions = nativeSessions;
    return result;
  }

  async function recoverWorkspace(project: Project): Promise<string | undefined> {
    const recovery = store.recovery(project.id);
    if (!recovery) return;
    const actual = await snapshot(project.path);
    let backup: string | undefined;
    if (actual !== await checkpointTree(project.path, recovery)) {
      backup = await saveSafetyCheckpoint(project.path, actual);
      await restoreCheckpoint(project.path, actual, recovery);
    }
    store.clearRecovery(project.id);
    return backup;
  }

  async function prepareSwitch(project: Project, actual: string, expected?: string | null) {
    const dirty = !expected || actual !== await checkpointTree(project.path, expected);
    const recovery = dirty ? await saveSafetyCheckpoint(project.path, actual) : expected!;
    store.setRecovery(project.id, recovery);
    return { recovery, backupRef: dirty ? recovery : undefined };
  }

  async function mutateWorkspace<T extends WorkspaceChange>(
    project: Project, thread: Thread, operation: () => Promise<T>,
  ): Promise<T> {
    requireThreadNotDeleting(thread.id);
    requireProjectNotDeleting(project.id);
    if (workspaceOperations.has(project.id)
      || [...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Finish the current operation in this repository first.", "repository_busy");
    }
    const done = Promise.withResolvers<void>();
    workspaceOperations.set(project.id, done.promise);
    try {
      const backupRef = await recoverWorkspace(project);
      const result = await operation();
      return { ...result, backupRef: result.backupRef ?? backupRef };
    } catch (error) {
      await recoverWorkspace(project).catch((failure: unknown) => {
        throw new Error(`Could not restore the workspace. Recovery checkpoint: ${store.recovery(project.id)}. ${errorMessage(failure)}`);
      });
      throw error;
    } finally {
      workspaceOperations.delete(project.id);
      done.resolve();
    }
  }

  async function changeBranch(turn: Turn, thread: Thread, project: Project, action: string): Promise<ThreadView> {
    return mutateWorkspace(project, thread, async () => {
      await Promise.all(closeThreadSessions(thread.id));
      if (action === "apply") {
        const tip = store.branchTip(turn.id);
        const branch = store.turns(thread.id, tip);
        const target = branch.findLast(({ afterCheckpoint }) => !!afterCheckpoint)?.afterCheckpoint;
        if (turn.status !== "completed" || !turn.afterCheckpoint || !target) {
          throw new HttpError(409, "Only completed checkpointed variants can be applied.");
        }
        const actual = await snapshot(project.path);
        const { backupRef } = await prepareSwitch(project, actual, store.latestCheckpoint(thread.id));
        await restoreCheckpoint(project.path, actual, target);
        store.apply(thread.id, tip, project.id);
        return { ...await view(thread.id, project), backupRef };
      }
      if (turn.external || !turn.baseCheckpoint) throw new HttpError(409, "This turn has no workspace checkpoint.");
      const subtree = store.subtree(turn.id);
      const removed = new Set(subtree.map(({ id }) => id));
      const activePath = store.turns(thread.id);
      const onMain = activePath.some(({ id }) => id === turn.id);
      if (onMain !== (action === "rollback")) throw new HttpError(409, "The selected branch changed. Refresh the thread and try again.");
      const anchors = new Set(subtree.filter(({ id, branchAnchorId }) => id === branchAnchorId).map(({ id }) => id));
      const sessions: NativeSessionRecord[] = [];
      const retired: NativeSessionRecord[] = [];
      for (const entry of store.nativeSessions(thread.id)) {
        const ids = [...store.nativeTurnIds(entry)];
        const ownBranchRemoved = anchors.has(entry.branchAnchorId ?? "");
        if (!ownBranchRemoved && !(entry.throughTurnId && removed.has(entry.throughTurnId))
          && !ids.some((id) => removed.has(id))) continue;
        if (ids.some((id) => !removed.has(id))) retired.push(entry);
        else sessions.push(entry);
      }
      let backupRef: string | undefined;
      if (onMain) {
        const actual = await snapshot(project.path);
        ({ backupRef } = await prepareSwitch(project, actual, store.latestCheckpoint(thread.id)));
        await restoreCheckpoint(project.path, actual, turn.baseCheckpoint);
      }
      const retained = await deleteNativeSessions(project, sessions);
      store.deleteBranch(turn, subtree, sessions.filter((session) => !retained.includes(session)), [...retired, ...retained], project.id);
      const kept = new Set(store.threadCheckpoints(thread.id));
      const refs = new Set(subtree.flatMap(({ baseCheckpoint, afterCheckpoint, changesBaseCheckpoint }) =>
        [baseCheckpoint, afterCheckpoint, changesBaseCheckpoint].filter((ref): ref is string => !!ref && !kept.has(ref))));
      await deleteCheckpoints(project.path, refs);
      return { ...await view(thread.id, project), backupRef, ...(retained.length ? { retainedCodexHistory: true } : {}) };
    });
  }

  async function serveTurn(input: z.infer<typeof newTurn>, res: ServerResponse): Promise<void> {
    if (closing) throw new HttpError(503, "Baton is closing.");
    const { thread, project } = projectsThread(input.threadId);
    let { images, attachments } = decodeAttachments(input);
    const hasAttachments = () => images.length + attachments.length > 0;
    if (input.retryTurnId && (!input.resumeCodexThread || hasAttachments())) {
      throw new HttpError(400, "Retry with the original message attachments.");
    }
    if (!input.prompt && !hasAttachments() && !input.retryTurnId && !input.rerunOfTurnId) throw new HttpError(400, "Enter a message or attach a file.");
    if (input.projectId !== undefined && input.projectId !== thread.projectId) {
      throw new HttpError(409, "This thread changed projects. Reopen it before sending a message.");
    }
    if (!settings(input.provider).enabled) throw new HttpError(409, "This provider is disabled in Settings.");
    if (login(input.provider).status === "waiting") throw new HttpError(409, "Finish signing in before starting a turn.");
    if (res.destroyed) return;
    requireThreadNotDeleting(thread.id);
    requireProjectNotDeleting(project.id);
    if ([...active.values()].some((run) => run.projectId === project.id)) {
      throw new HttpError(409, "Another turn is running in this repository.");
    }
    if (workspaceOperations.has(project.id)) {
      throw new HttpError(409, "Finish the current operation in this repository first.", "repository_busy");
    }
    const permissionMode = store.permissionMode();
    if (input.permissionMode && input.permissionMode !== permissionMode) {
      throw new HttpError(409, "The global permission mode changed. Review the displayed mode and send again.", "permission_mode_changed");
    }
    const profile = profileFor(input.provider);
    if (input.freshSession && (input.retryTurnId || input.resumeCodexThread || input.nativeSessionId)) {
      throw new HttpError(400, "Cannot combine freshSession with a specific native session or retry.");
    }
    if (input.nativeSessionId && (input.retryTurnId || input.resumeCodexThread || input.rerunOfTurnId)) {
      throw new HttpError(400, "Cannot select a native session while retrying or rerunning a turn.");
    }
    const original = input.rerunOfTurnId && store.turn(input.rerunOfTurnId);
    if (input.rerunOfTurnId && (!original || original.threadId !== thread.id || original.external || !original.baseCheckpoint
      || (original.status === "running" && active.has(original.id)) || input.retryTurnId || input.resumeCodexThread)) {
      throw new HttpError(409, "This turn cannot be rerun.");
    }
    const rerun = original || undefined;
    let chain = rerun && !rerun.parentId ? [] : store.view(thread.id, rerun?.parentId ?? undefined).turns;
    const completedBefore = chain.filter(({ status }) => status === "completed");
    const activeBranchAnchor = store.branchAnchor(thread.id);
    const parentBranchAnchor = chain.at(-1)?.branchAnchorId ?? "";
    const selectedSession = input.nativeSessionId
      ? store.nativeSessionById(thread.id, input.provider, profile, activeBranchAnchor, input.nativeSessionId)
      : undefined;
    if (input.nativeSessionId && !selectedSession) {
      throw new HttpError(409, "The selected native session is no longer available on this branch.");
    }
    const existingSession = rerun ? undefined : store.activeNativeSession(thread.id, input.provider, profile, activeBranchAnchor, completedBefore);
    const hadNativeSession = store.hasActiveNativeSession(thread.id, input.provider, profile, rerun ? parentBranchAnchor : activeBranchAnchor, completedBefore);
    const freshSession = rerun
      ? Boolean((input.freshSession || (rerun.freshSession && input.provider === rerun.provider)) && hadNativeSession)
      : Boolean(input.freshSession && (hadNativeSession || warm.has(`${thread.id}:${activeBranchAnchor}:${input.provider}`)));
    const linkedSession = freshSession ? undefined : (selectedSession ?? existingSession);
    if (input.resumeCodexThread && (input.provider !== "codex"
      || linkedSession?.nativeSessionId !== input.resumeCodexThread)) {
      throw new HttpError(409, "This Baton thread is no longer linked to the Codex conversation you are retrying.");
    }
    const restoreAttachments = (id: string) => {
      images = store.turnImages(id).map((image) => ({ ...image, id: randomUUID() }));
      attachments = store.turnAttachments(id).map((file) => ({ ...file, id: randomUUID() }));
    };
    if (rerun && !hasAttachments()) restoreAttachments(rerun.id);
    if (input.retryTurnId) {
      const original = chain.find(({ id }) => id === input.retryTurnId);
      if (!original || original.provider !== "codex" || original.prompt !== input.prompt) {
        throw new HttpError(409, "The original Codex message is unavailable for retry.");
      }
      restoreAttachments(original.id);
    }
    if (!input.prompt && !hasAttachments()) throw new HttpError(400, "Enter a message or attach a file.");
    const id = randomUUID();
    const turn: Turn = {
      id, variantGroupId: rerun?.variantGroupId ?? id, branchAnchorId: rerun ? id : store.branchAnchor(thread.id), parentId: chain.at(-1)?.id ?? null, threadId: thread.id,
      provider: input.provider, model: input.model, modelLabel: input.modelLabel, prompt: input.prompt,
      ...(freshSession ? { freshSession: true as const } : {}),
      ...(linkedSession ? { nativeSessionId: linkedSession.nativeSessionId } : {}),
      ...(images.length ? { images: images.map(({ id, name, mimeType }) => ({ id, name, mimeType })) } : {}),
      ...(attachments.length ? { attachments: attachments.map(({ id, name }) => ({ id, name })) } : {}),
      answer: "", activities: [], changes: [], status: "running", error: null,
      createdAt: Date.now(), completedAt: null,
    };
    const run: Active = {
      projectId: project.id, threadId: thread.id, provider: input.provider, turn, signal: new AbortController(),
      pending: new Map(), done: Promise.withResolvers(),
      send(event) {
        if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + "\n");
      },
    };
    active.set(turn.id, run);
    options.onActiveTurnsChanged?.(active.size);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
    });
    res.on("close", () => { if (active.has(turn.id) && !res.writableEnded) stop(run); });
    run.send({ type: "preparing", startedAt: turn.createdAt });
    let before: string | undefined;
    let beforeHead: string | undefined;
    let beforeCheckout: string | undefined;
    let backupRef: string | undefined;
    let switched = false;
    let started = false;
    try {
      if (rerun) await Promise.all(closeThreadSessions(thread.id));
      backupRef = await recoverWorkspace(project);
      const actual = await snapshot(project.path);
      run.signal.signal.throwIfAborted();
      if (rerun) {
        const backup = await prepareSwitch(project, actual, store.latestCheckpoint(thread.id));
        switched = true;
        backupRef = backup.backupRef ?? backupRef;
        await restoreCheckpoint(project.path, actual, rerun.baseCheckpoint!);
        skillSearch.invalidate(project.path);
        before = await checkpointTree(project.path, rerun.baseCheckpoint!);
      } else before = actual;
      if (!rerun || rerun.parentId) chain = (await view(thread.id, project, rerun?.parentId ?? undefined)).turns;
      const [checkouts, head] = await Promise.all([
        gitCheckouts(project.path), checkpointTree(project.path, "HEAD").catch(() => undefined),
      ]);
      beforeCheckout = checkouts[0]?.entry;
      beforeHead = head;
      if (res.destroyed) {
        if (switched) await recoverWorkspace(project);
        return;
      }
      turn.baseCheckpoint = await saveCheckpoint(project.path, checkpointRef(turn, "base"), before);
      if (!store.start(turn, project.id, { images, attachments, rerun: !!rerun })) {
        throw new HttpError(409, "This thread changed while the turn was starting.");
      }
      started = true;
    } catch (error) {
      try {
        if (switched) await recoverWorkspace(project);
        run.send({ type: "error", error: errorMessage(error), ...(error instanceof HttpError && { code: error.code }) });
      } finally {
        res.end();
      }
      return;
    } finally {
      if (!started) {
        active.delete(turn.id);
        options.onActiveTurnsChanged?.(active.size);
        run.done.resolve();
      }
    }
    run.send({ type: "history", turns: chain });
    const previous = chain.filter(({ status }) => status === "completed");
    run.send({ type: "turn", turn });

    const key = `${thread.id}:${turn.branchAnchorId ?? ""}:${input.provider}`;
    const imageModel = input.provider === "deepseek" && images.length ? input.model : undefined;
    let entry = warm.get(key);
    clearTimeout(entry?.timeout);
    let openingHistory: HistoryLease | undefined;
    let origin: { nativeKey?: string } | undefined;
    let staged: Awaited<ReturnType<typeof stageAttachments>> | undefined;
    try {
      run.signal.signal.throwIfAborted();
      // Reload changed MCP settings between turns without interrupting a running agent.
      const mcpRevision = mcpProbe.revision(input.provider);
      if (entry && (freshSession || entry.mcpRevision !== mcpRevision
        || (linkedSession && entry.session.nativeSessionId !== linkedSession.nativeSessionId)
        || (!linkedSession && entry.record.throughTurnId !== null)
        || entry.permissionMode !== permissionMode
        || (imageModel !== undefined && entry.imageModel !== imageModel)
        || (input.resumeCodexThread && entry.session.nativeSessionId !== input.resumeCodexThread))) {
        const previousEntry = entry;
        entry = undefined;
        warm.delete(key);
        await closeSession(previousEntry);
        run.signal.signal.throwIfAborted();
      }
      if (!entry) {
        let saved = linkedSession;
        const harness = driver(input.provider);
        let history = openingHistory = await historyMcp.issue();
        const sessionOptions = () => ({ restoreArchived: !!input.resumeCodexThread, imageModel, historyMcp: history.config });
        let forked: HarnessSession | undefined;
        if (previous.length && !saved && !freshSession && input.provider === "codex" && harness.forkSession) {
          const common = store.latestNativeCodexTurn(previous, profile);
          if (common) {
            forked = await harness.forkSession(project.path, common.nativeSessionId, common.nativeKey, permissionMode, sessionOptions());
            if (forked) {
              saved = { threadId: thread.id, provider: input.provider, profile, nativeSessionId: forked.nativeSessionId,
                throughTurnId: common.id, branchAnchorId: turn.branchAnchorId };
            } else {
              await history.close();
              history = openingHistory = await historyMcp.issue();
            }
          }
        }
        const open = (nativeId?: string) => harness.openSession(project.path, nativeId, permissionMode, sessionOptions());
        const session = forked ?? await open(saved?.nativeSessionId).catch(async (error: unknown) => {
          if (saved && error instanceof NativeSessionActiveWriterError) {
            before = undefined;
            throw new Error("Codex is still using this session. Finish that turn and try again.", { cause: error });
          }
          if (input.resumeCodexThread) {
            throw new Error(`thread/resume: thread ${input.resumeCodexThread} is still unavailable for retry. ${errorMessage(error)}`, { cause: error });
          }
          if (!saved || !(error instanceof NativeSessionUnavailableError)) throw error;
          run.signal.signal.throwIfAborted();
          store.retireNativeSession(thread.id, saved.nativeSessionId);
          saved = undefined;
          await history.close();
          history = openingHistory = await historyMcp.issue();
          const label = "Replaced unavailable native session";
          const activity = {
            kind: "tool", label,
            detail: "The new session can retrieve prior turns through Baton history tools.",
          } as const;
          turn.activities = updateActivity(turn.activities, activity);
          run.send({ type: "activity", label, activity });
          return open();
        });
        entry = { session, history, mcpRevision, permissionMode, imageModel, record: saved ?? {
          threadId: thread.id, provider: input.provider, profile,
          nativeSessionId: session.nativeSessionId, throughTurnId: null, branchAnchorId: turn.branchAnchorId,
        } };
        openingHistory = undefined;
        warm.set(key, entry);
        // Claude and Pi preselect their IDs and create the native session during the turn.
        if (!saved && !rerun && !freshSession && input.provider !== "claude" && input.provider !== "pi") store.saveNativeSession(entry.record);
      }
      run.session = entry.session;
      run.history = entry.history;
      run.signal.signal.throwIfAborted();
      if (input.model) await entry.session.setModel(input.model, input.reasoning);
      const { throughTurnId } = entry.record;
      const seen = previous.findIndex(({ id }) => id === throughTurnId) + 1;
      const alreadyNative = store.nativeTurnIds(entry.record);
      const unseen = previous.slice(seen).flatMap(({ id }, index) => alreadyNative.has(id) ? [] : [seen + index + 1]);
      // Claude Code starts its subprocess and verifies MCP in startTurn().
      if (unseen.length && input.provider !== "claude" && !await entry.history.waitForTools(run.signal.signal)) {
        throw new Error(`The Baton history tools did not connect. Update ${providerExecutable[input.provider]} to a version that supports Streamable HTTP MCP.`);
      }
      const handoffNotice = await buildHandoffNotice(project.path, previous, unseen, seen, { freshSession });
      run.signal.signal.throwIfAborted();
      entry.history.bind({
        projectPath: project.path, turns: previous, branchTurns: [...chain, turn], unseen,
        // These providers can run text-only models that omit MCP image blocks.
        stageImages: input.provider === "deepseek" || input.provider === "pi",
        onRead(label) {
          if (run.signal.signal.aborted) return;
          const activity = { kind: "tool" as const, label: label.slice(0, 160), activityId: randomUUID() };
          turn.activities = updateActivity(turn.activities, activity);
          run.send({ type: "activity", label: activity.label, activity });
        },
      });
      if (attachments.length) staged = await stageAttachments(attachments);
      const skillRoot = thread.projectId ? project.path : undefined;
      async function skillInput(prompt: string, context?: string) {
        const selected = await skillSearch.resolve(input.provider, skillRoot, prompt);
        const readByPath = selected.filter(({ scope, path }) => input.provider !== "codex" || scope === "native"
          || (skillRoot && path.startsWith(join(skillRoot, ".codex", "skills") + sep)));
        const references = readByPath.length
          ? "Referenced skills (read each SKILL.md before proceeding):\n"
            + readByPath.map(({ name, path }) => `- $${name}: ${JSON.stringify(path)}`).join("\n")
          : undefined;
        return {
          prompt: [prompt || (context ? "See the attached files." : ""), context, references].filter(Boolean).join("\n\n"),
          ...(input.provider === "codex" && selected.length ? { skills: selected.map(({ name, path }) => ({ name, path })) } : {}),
        };
      }
      const withSkills = await skillInput(input.prompt, staged?.context);
      run.signal.signal.throwIfAborted();
      const turnInput = { ...withSkills, handoffNotice, hostNotice: artifactInstructions, ...(images.length ? { images } : {}) };
      origin = {};
      const steer = entry.session.steer?.bind(entry.session);
      if (steer) {
        run.steer = async (prompt) => {
          if ((turn.steers?.length ?? 0) >= 32) throw new HttpError(409, "This turn has reached its steer limit. Queue the message for the next turn.");
          const message = { id: randomUUID(), prompt, createdAt: Date.now(), answerOffset: turn.answer.length };
          try {
            const next = await skillInput(prompt);
            run.signal.signal.throwIfAborted();
            await steer(next.prompt, next.skills);
          }
          catch (error) { throw new HttpError(409, errorMessage(error)); }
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
        } else if (event.kind === "assistant_image") {
          const count = turn.assistantImages?.length ?? 0;
          if (count < 16 && event.data.byteLength <= maxPreviewImageBytes) {
            const mimeType = sniffDisplayImageType(event.data);
            if (mimeType) {
              const ext = displayImageExtensionByMime[mimeType];
              const base = attachmentName(event.name || "generated-image");
              const name = /\.[a-z0-9]+$/i.test(base) ? base : `${base}-${count + 1}.${ext}`;
              const alt = event.alt?.trim().slice(0, 2_000) || undefined;
              const image = { id: randomUUID(), name, mimeType, ...(alt ? { alt } : {}) };
              store.saveAssistantImage(turn.id, { ...image, data: event.data });
              (turn.assistantImages ??= []).push(image);
              run.send({ type: "assistant_image", image });
            }
          }
        } else if (event.kind === "reasoning") {
          const text = event.text.slice(0, 64_000 - (turn.reasoning?.length ?? 0));
          if (text) {
            turn.reasoning = (turn.reasoning ?? "") + text;
            run.send({ type: "reasoning", text });
          }
        } else if (event.kind === "quota") {
          observedQuotas.set(input.provider, { ...observedQuotas.get(input.provider), ...event.quota });
        } else if (event.kind === "context_usage") {
          turn.contextUsage = event.usage;
          run.send({ type: "context_usage", usage: event.usage });
        } else if (event.kind === "command_output") {
          commandOutput.append(turn.id, event.commandId, event.text, event.fallback);
          if (event.text && !turn.activities.some(({ commandId }) => commandId === event.commandId)) {
            const activity = { kind: "command", label: "Command output", commandId: event.commandId } as const;
            turn.activities = updateActivity(turn.activities, activity);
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
          const detail = JSON.stringify(event.data)?.slice(0, 2_000);
          const paths = activityFiles(event.kind, event.label, event.data);
          const files = paths.length ? { files: paths } : {};
          if (event.kind === "command" && event.commandId) {
            if (label !== "Tool update") run.send({ type: "activity", label });
            commandOutput.track(turn.id, event.commandId, !!event.commandFinished);
            const activity = { kind: event.kind, label, detail, commandId: event.commandId, ...files } as const;
            turn.activities = updateActivity(turn.activities, activity);
            run.send({ type: "command", activity });
          } else {
            const activity = { kind: event.kind, label, detail, activityId: event.activityId, ...files };
            turn.activities = updateActivity(turn.activities, activity);
            run.send({ type: "activity", label, activity, awaitingQuestion: event.awaitingQuestion });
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
      await Promise.all([entry?.history.release(), openingHistory?.close()]);
      commandOutput.finishTurn(turn.id);
      if (staged) await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
      try {
        if (entry && (turn.status !== "completed" || run.signal.signal.aborted)) {
          warm.delete(key);
          await closeSession(entry);
        }
        if (before) {
          try {
            const [after, branch, checkouts] = await Promise.all([
              snapshot(project.path), currentBranch(project.path), gitCheckouts(project.path),
            ]);
            turn.afterCheckpoint = await saveCheckpoint(project.path, checkpointRef(turn, "after"), after);
            turn.gitBranch = branch;
            const checkout = checkouts[0]?.entry !== beforeCheckout ? checkouts[0] : undefined;
            if (checkout) {
              const tree = await checkpointTree(project.path, checkout.commit);
              turn.changesBaseCheckpoint = await saveCheckpoint(project.path, checkpointRef(turn, "changes-base"),
                tree === beforeHead ? before : tree);
            }
            turn.changes = await changesBetween(project.path, turn.changesBaseCheckpoint ?? before, after, undefined, false);
          } catch (error) {
            if (rerun && !turn.afterCheckpoint) turn.status = "failed";
            turn.error = [turn.error, `Could not capture Git changes. ${errorMessage(error)}`].filter(Boolean).join(" ");
          }
        }
        turn.completedAt = Date.now();
        await run.steering?.catch(() => {});
        if (rerun && run.signal.signal.aborted && turn.status === "completed") {
          turn.status = "interrupted";
          turn.error = "Turn stopped.";
        }
        if (rerun && turn.status !== "completed") {
          if (entry) await closeSession(entry);
          warm.delete(key);
          const recovery = store.recovery(project.id)!;
          await restoreCheckpoint(project.path, await snapshot(project.path), recovery);
        }
        if (entry && origin && (turn.status === "completed"
          || (turn.provider === "antigravity" && turn.status === "interrupted" && turn.answer.trim()))) {
          turn.nativeSessionId = entry.record.nativeSessionId;
        } else {
          delete turn.nativeSessionId;
        }
        const notification = store.finish(turn, entry?.record, origin, rerun ? project.id : undefined);
        quotaReads.delete(input.provider);
        if (entry && warm.get(key) === entry) {
          if (turn.status === "completed") entry.record.throughTurnId = turn.id;
          const idleEntry = entry;
          entry.timeout = setTimeout(() => {
            warm.delete(key);
            void closeSession(idleEntry);
          }, 15 * 60_000).unref();
        }
        fileSearch.invalidate(project.path);
        const updatedThread = store.thread(thread.id);
        run.send({ type: "finished", turn, thread: updatedThread, view: { ...await view(thread.id, project), backupRef },
          notification: notification && { ...notification, title: updatedThread?.title ?? thread.title } });
      } catch (error) {
        warm.delete(key);
        if (entry) await closeSession(entry);
        if (rerun) await recoverWorkspace(project);
        throw error;
      } finally {
        skillSearch.invalidate(project.path, input.provider);
        active.delete(turn.id);
        options.onActiveTurnsChanged?.(active.size);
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
    const assertSameOriginImageRequest = () => {
      const site = req.headers["sec-fetch-site"];
      if (typeof site === "string" && site !== "same-origin" && site !== "none") {
        throw new HttpError(403, "Cross-site image requests are not allowed.");
      }
    };
    if (req.method === "GET") {
      if (url.pathname === "/api/skills") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const { provider, projectId, q } = z.object({
          provider: providerId, projectId: z.uuid().optional(), q: z.string().max(skillSearchQueryLimit).default(""),
        }).parse(Object.fromEntries(url.searchParams));
        const project = catalogProject(projectId ?? null);
        return json(res, await skillSearch.search(provider, project?.path, q));
      }
      if (url.pathname === "/api/skills/manage") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const { projectId } = z.object({ projectId: z.uuid().optional() }).parse(Object.fromEntries(url.searchParams));
        const project = catalogProject(projectId ?? null);
        return json(res, await skillManager.list(project?.path));
      }
      if (url.pathname === "/api/mcp/servers") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        return json(res, await mcpRegistry.list());
      }
      if (url.pathname === "/api/mcp/probe") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        return json(res, mcpProbe.cached());
      }
      if (url.pathname === "/api/mcp/oauth/pending") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        return json(res, mcpProbe.pendingOAuth());
      }
      if (url.pathname === "/api/mcp/oauth/status") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const { provider, serverName } = z.object({
          provider: providerId,
          serverName: z.string().min(1).max(80),
        }).parse(Object.fromEntries(url.searchParams));
        return json(res, mcpProbe.oauthStatus(provider, serverName));
      }
      if (path[1] === "projects" && path.length === 4 && path[3] === "branch") {
        const project = store.project(z.uuid().parse(path[2]));
        if (!project) throw new HttpError(404, "Project not found.");
        const branch = await currentBranch(project.path);
        store.saveBranch(project.id, branch);
        return json(res, { branch });
      }
      if (path[1] === "projects" && path.length === 4 && path[3] === "files") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const project = store.project(z.uuid().parse(path[2]));
        if (!project) throw new HttpError(404, "Project not found.");
        const query = z.string().max(fileSearchQueryLimit).parse(url.searchParams.get("q") ?? "");
        return json(res, await fileSearch.search(project.path, query));
      }
      if (options.desktop && url.pathname === "/api/desktop-release") {
        const version = z.string().max(128).parse(url.searchParams.get("version"));
        return json(res, await checkPublicRelease(version));
      }
      if (path[1] === "turns" && path.length === 4 && path[3] === "command-output") {
        if (!localRequest) throw new HttpError(403, "This request must come from the local Baton app.");
        const turnId = z.uuid().parse(path[2]);
        const commandId = z.string().min(1).max(250).parse(url.searchParams.get("command"));
        if (!commandOutput.subscribe(turnId, commandId, res)) throw new HttpError(404, "Command output is no longer available.");
        return;
      }
      if (url.pathname === "/api/diff") {
        const file = z.string().min(1).max(4096).refine((path) => !path.includes("\0")).optional()
          .parse(url.searchParams.get("file") ?? undefined);
        const { turnId, threadId, left, right, leafId, statsOnly, comparison } = z.object({
          turnId: z.uuid().optional(), threadId: z.uuid().optional(), left: z.uuid().optional(), right: z.uuid().optional(),
          leafId: z.uuid().optional(), statsOnly: z.literal("1").optional(),
          comparison: z.enum(["left", "right", "divergence"]).optional(),
        }).parse(Object.fromEntries(url.searchParams));
        if ((leafId && !threadId) || (statsOnly && file)) {
          throw new HttpError(400, "Select a thread for a branch diff, or remove the file filter to request stats.");
        }
        const load = (id: string) => {
          const turn = store.turn(id);
          if (!turn) throw new HttpError(404, "Turn not found.");
          return turn;
        };
        if (left && right && left !== right && !turnId && !threadId) {
          const { project, thread } = projectsThread(load(left).threadId);
          if (load(right).threadId !== thread.id) throw new HttpError(409, "Select two checkpointed variants from the same turn.");
          await upgradeChangeBaselines(thread.id, project);
          const a = load(left), b = load(right);
          if (a.threadId !== b.threadId || a.variantGroupId !== b.variantGroupId
            || !a.baseCheckpoint || !b.baseCheckpoint || !a.afterCheckpoint || !b.afterCheckpoint) {
            throw new HttpError(409, "Select two checkpointed variants from the same turn.");
          }
          const diff = (from: string, to: string) => changesBetween(project.path, from, to, file, !statsOnly);
          const [leftChanges, rightChanges, divergence] = await Promise.all([
            !comparison || comparison === "left" ? diff(a.changesBaseCheckpoint ?? a.baseCheckpoint, a.afterCheckpoint) : [],
            !comparison || comparison === "right" ? diff(b.changesBaseCheckpoint ?? b.baseCheckpoint, b.afterCheckpoint) : [],
            !comparison || comparison === "divergence" ? diff(a.afterCheckpoint, b.afterCheckpoint) : [],
          ]);
          const applied = store.turns(a.threadId).find(({ id }) => id === left || id === right)?.id;
          return json(res, { left: leftChanges, right: rightChanges, divergence, applied: applied === left ? "left" : applied === right ? "right" : null });
        }
        if (left || right || comparison || !!turnId === !!threadId) throw new HttpError(400, "Select a turn, thread, or two variants.");
        const { project, thread } = projectsThread(turnId ? load(turnId).threadId : threadId!);
        if (leafId && load(leafId).threadId !== thread.id) throw new HttpError(404, "Turn not found in this thread.");
        await upgradeChangeBaselines(thread.id, project);
        const turns = turnId ? [load(turnId)] : store.turns(thread.id, leafId);
        let base = turnId ? undefined : thread.initialCheckpoint;
        let after: string | null | undefined;
        let branch: string | undefined;
        for (const turn of turns) {
          if (!turn.afterCheckpoint) continue;
          if (turn.changesBaseCheckpoint || !base || (branch && turn.gitBranch && branch !== turn.gitBranch)) {
            base = turn.changesBaseCheckpoint ?? turn.baseCheckpoint;
          }
          after = turn.afterCheckpoint;
          branch = turn.gitBranch ?? branch;
        }
        return json(res, base && after ? await changesBetween(project.path, base, after, file, !statsOnly) : []);
      }
      if (path[1] === "turns" && path.length === 4 && path[3] === "branch") {
        const turn = store.turn(z.uuid().parse(path[2]));
        if (!turn) throw new HttpError(404, "Turn not found.");
        const { project } = projectsThread(turn.threadId);
        return json(res, await view(turn.threadId, project, store.branchTip(turn.id)));
      }
      if (url.pathname === "/api/permissions") return json(res, { permissionMode: store.permissionMode() });
      if (url.pathname === "/api/queue-mode") return json(res, { queueMode: store.queueMode() });
      if (url.pathname === "/api/conversation-width") return json(res, { conversationWidth: store.conversationWidth() });
      if (path[1] === "images" && path.length === 3) {
        assertSameOriginImageRequest();
        const image = store.image(z.uuid().parse(path[2]));
        if (!image) throw new HttpError(404, "Image not found.");
        const download = url.searchParams.get("download") === "1";
        sendImageResponse(res, image.data, image.mimeType, {
          immutable: !download,
          ...(download ? { downloadName: image.name } : {}),
        });
        return;
      }
      if (path[1] === "attachments" && path.length === 4 && path[3] === "preview") {
        assertSameOriginImageRequest();
        const id = z.uuid().parse(path[2]);
        if ((store.attachmentSize(id) ?? 0) > maxPreviewImageBytes) throw new HttpError(413, "Image is too large to preview.");
        const file = store.attachment(id);
        if (!file) throw new HttpError(404, "Attachment not found.");
        const mimeType = sniffDisplayImageType(file.data);
        if (!mimeType) throw new HttpError(415, "Attachment is not a supported image.");
        sendImageResponse(res, file.data, mimeType, { immutable: true });
        return;
      }
      if (path[1] === "attachments" && path.length === 3) {
        const file = store.attachment(z.uuid().parse(path[2]));
        if (!file) throw new HttpError(404, "Attachment not found.");
        const filename = encodeURIComponent(file.name).replace(/[!'()*]/g,
          (character) => "%" + character.charCodeAt(0).toString(16));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream", "Content-Length": file.data.length, "Cache-Control": "no-store",
          "Content-Disposition": "attachment; filename*=UTF-8''" + filename,
          "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.end(file.data);
        return;
      }
      if (url.pathname === "/api/bootstrap") return json(res, {
        workspace: store.workspace(), notifications: store.threadNotifications(), permissionMode: store.permissionMode(),
        queueMode: store.queueMode(), conversationWidth: store.conversationWidth(),
      });
      if (path.length === 1) return json(res, store.workspace());
      if (path.length === 2 && path[1] === "thread-notifications") return json(res, store.threadNotifications());
      if (path[1] === "providers") {
        if (path.length === 2) return json(res, Object.fromEntries(providerId.options.map((provider) => [
          provider, { settings: settings(provider), login: login(provider), profileDirectory: providerDirectory(provider, directory) },
        ])));
        const provider = providerId.parse(path[2]);
        if (path[3] === "status") {
          const project = catalogProject(url.searchParams.get("project"));
          return json(res, await probe(provider, project?.path ?? tmpdir()));
        }
        if (path.length === 4 && path[3] === "quota") return json(res, await providerQuota(provider));
        if (path[3] === "login") return json(res, login(provider));
      }
      if (path[1] === "threads" && path.length === 4 && path[3] === "image") {
        assertSameOriginImageRequest();
        const threadId = z.uuid().parse(path[2]);
        const { src, turnId } = z.object({
          src: z.string().min(1).max(4096),
          turnId: z.uuid().optional(),
        }).parse({
          src: url.searchParams.get("src") ?? "",
          turnId: url.searchParams.get("turnId") ?? undefined,
        });
        const { project } = projectsThread(threadId);
        let turn: Turn | undefined;
        let turnOnActiveBranch: boolean | undefined;
        if (turnId) {
          const running = active.get(turnId);
          if (running && running.threadId === threadId) {
            turn = running.turn;
            turnOnActiveBranch = true;
          } else {
            const saved = store.turn(turnId);
            if (!saved || saved.threadId !== threadId) throw new HttpError(404, "Turn not found in this thread.");
            turn = saved;
            turnOnActiveBranch = store.turns(threadId).some(({ id }) => id === saved.id);
          }
        }
        const activeTurns = [...active.values()].filter((run) => run.threadId === threadId).map((run) => run.turn);
        const referenceTurns = turn ? [turn] : [...activeTurns, ...store.turns(threadId)];
        const result = await loadThreadImage({
          projectPath: project.path,
          src,
          turn,
          turnOnActiveBranch,
          referenceTurns,
        });
        if (result.status !== "ok") {
          if (result.status === "too_large") throw new HttpError(413, "Image is too large to display.");
          if (result.status === "unsupported") throw new HttpError(415, "File is not a supported image.");
          throw new HttpError(404, "Image not found.");
        }
        sendImageResponse(res, result.data, result.mimeType, { immutable: result.immutable });
        return;
      }
      if (path[1] === "threads" && path[2]) {
        const { thread, project } = projectsThread(path[2]);
        return json(res, await view(thread.id, project));
      }
      if (path[1] === "models") {
        const project = catalogProject(url.searchParams.get("project"));
        return json(res, path[2] ? await visibleModels(providerId.parse(path[2]), project, url.searchParams.has("stale")) : await models(project));
      }
    }
    if (req.method === "POST") {
      if (!localRequest) {
        throw new HttpError(403, "This request must come from the local Baton app.");
      }
      const postingTurn = path[1] === "turns" && path.length === 2;
      const data = postingTurn && req.headers["content-type"] === turnContentType
        ? await readTurnUpload(req)
        : await body(req, postingTurn ? maxEncodedAttachmentBytes + 256_000 : undefined);
      if (options.desktop && url.pathname === "/api/reveal-file") {
        const { threadId, file } = z.object({
          threadId: z.uuid(),
          file: z.union([
            z.object({ path: z.string().min(1).max(4096) }),
            z.object({ href: z.string().trim().min(1).max(16_384).refine(isProjectFileLink) }),
          ]),
        }).parse(data);
        const { project } = projectsThread(threadId);
        const resolved = "path" in file ? await resolveLocalFile(file.path, project.path)
          : await resolveProjectFile(project.path, file.href);
        if (!resolved) throw new HttpError(404, "Could not find this file.");
        try { await (options.revealFile ?? revealProjectFile)(resolved); }
        catch { throw new HttpError(502, "Could not show this file in Finder."); }
        return json(res, {});
      }
      if (options.desktop && process.platform === "darwin" && url.pathname === "/api/open-project-folder") {
        const { projectId } = z.object({ projectId: z.uuid() }).parse(data);
        const project = store.project(projectId);
        if (!project) throw new HttpError(404, "Project not found.");
        try { await openProjectFolder(project.path); }
        catch { throw new HttpError(502, "Could not open this project in Finder."); }
        return json(res, {});
      }
      if (options.desktop && url.pathname === "/api/open-link") {
        const { href, projectId, threadId } = z.object({
          href: z.string().trim().min(1).max(16_384), projectId: z.uuid().optional(), threadId: z.uuid().optional(),
        }).parse(data);
        const target = externalLink(href, { localPreviewFromPort: req.socket.localPort });
        if (target && options.openUrl) {
          try { await options.openUrl(target); }
          catch { throw new HttpError(502, "Could not open this link."); }
        } else if (isProjectFileLink(href)) {
          const project = threadId ? store.workspaceForThread(threadId) : projectId ? store.project(projectId) : undefined;
          const file = await resolveProjectFile(project?.path, href);
          if (!file) throw new HttpError(404, "Could not find this file.");
          try { await (options.openFile ?? openProjectFile)(file); }
          catch { throw new HttpError(502, "Could not open this file."); }
        } else {
          throw new HttpError(400, "This link cannot be opened in Baton.");
        }
        return json(res, {});
      }
      if (path[1] === "threads" && path.length === 4 && path[3] === "rename") {
        const id = z.uuid().parse(path[2]);
        const { title } = z.object({ title: z.string().trim().min(1).max(120) }).parse(data);
        const thread = store.renameThread(id, title);
        if (!thread) throw new HttpError(404, "Thread not found.");
        return json(res, thread);
      }
      if (url.pathname === "/api/permissions") {
        const config = z.object({ permissionMode: permissionModes }).parse(data);
        store.savePermissionMode(config.permissionMode);
        return json(res, config);
      }
      if (path[1] === "skills") {
        const runSkillAction = async <T,>(action: () => Promise<T>): Promise<T> => {
          try { return await action(); }
          catch (error) {
            if (error instanceof SkillManagerError) throw new HttpError(error.status, error.message);
            throw error;
          }
        };
        if (path.length === 3 && path[2] === "settings") {
          const { sharedDir } = z.object({
            sharedDir: z.string().max(4_000).refine((value) => value.trim() === "" || (isAbsolute(value.trim()) && !value.includes("\0")),
              "Provide an absolute folder path or leave empty for the default."),
          }).parse(data);
          store.saveSkillSharedDir(sharedDir);
          skillSearch.invalidateAll();
          return json(res, { sharedDir: skillManager.sharedDir() });
        }
        if (path.length === 3 && path[2] === "toggle") {
          const { dirName, provider, enabled, replaceCopy } = z.object({
            dirName: z.string().min(1).max(255),
            provider: providerId,
            enabled: z.boolean(),
            replaceCopy: z.boolean().optional(),
          }).parse(data);
          await runSkillAction(() => skillManager.toggle(dirName, provider, enabled, replaceCopy));
          skillSearch.invalidateAll();
          return json(res, {});
        }
        if (path.length === 3 && path[2] === "sync-provider") {
          const { provider, mode } = z.object({
            provider: providerId,
            mode: z.enum(["link-missing", "replace-copies"]),
          }).parse(data);
          const summary = await runSkillAction(() => skillManager.syncProvider(provider, mode));
          skillSearch.invalidateAll();
          return json(res, summary);
        }
        if (path.length === 3 && path[2] === "import") {
          const { sourcePath, mode, enableProviders } = z.object({
            sourcePath: z.string().min(1).max(4_000),
            mode: z.enum(["link", "copy"]).default("link"),
            enableProviders: z.array(providerId).optional(),
          }).parse(data);
          const imported = await runSkillAction(() => skillManager.importSkill(sourcePath, mode, enableProviders));
          skillSearch.invalidateAll();
          return json(res, imported);
        }
        if (path.length === 3 && path[2] === "adopt") {
          const { sourcePath, provider } = z.object({
            sourcePath: z.string().min(1).max(4_000),
            provider: providerId,
          }).parse(data);
          const adopted = await runSkillAction(() => skillManager.adoptSkill(sourcePath, provider));
          skillSearch.invalidateAll();
          return json(res, adopted);
        }
        if (path.length === 3 && path[2] === "delete") {
          const { dirName } = z.object({ dirName: z.string().min(1).max(255) }).parse(data);
          await runSkillAction(() => skillManager.deleteSkill(dirName));
          skillSearch.invalidateAll();
          return json(res, {});
        }
        if (path.length === 3 && path[2] === "read") {
          const { path: filePath, projectId } = z.object({
            path: z.string().min(1).max(4_000),
            projectId: z.uuid().optional(),
          }).parse(data);
          const project = catalogProject(projectId ?? null);
          return json(res, await runSkillAction(() => skillManager.readPreview(filePath, project?.path)));
        }
        if (options.desktop && path.length === 3 && path[2] === "open") {
          const { path: filePath, reveal, projectId } = z.object({
            path: z.string().min(1).max(4_000),
            reveal: z.boolean().optional(),
            projectId: z.uuid().optional(),
          }).parse(data);
          const project = catalogProject(projectId ?? null);
          const resolved = await runSkillAction(() => skillManager.resolveAllowedSkillFile(filePath, project?.path));
          try {
            if (reveal) await revealProjectFile(resolved);
            else await openProjectFile(resolved);
          } catch {
            throw new HttpError(502, reveal ? "Could not show this skill in Finder." : "Could not open this skill.");
          }
          return json(res, {});
        }
      }
      if (path[1] === "mcp") {
        const runMcpAction = async <T,>(action: () => Promise<T> | T): Promise<T> => {
          try { return await action(); }
          catch (error) {
            if (error instanceof McpRegistryError) throw new HttpError(error.status, error.message, error.code);
            throw error;
          }
        };
        if (path.length === 3 && path[2] === "servers") {
          const input = z.object({
            name: z.string().min(1).max(80),
            config: mcpServerConfigSchema,
            enabledProviders: z.array(providerId).optional(),
            overrides: z.record(providerId, mcpServerConfigSchema.nullable()).optional(),
            force: z.boolean().optional(),
          }).parse(data);
          const created = await runMcpAction(() => mcpRegistry.create(input));
          mcpProbe.invalidate();
          return json(res, created);
        }
        if (path.length === 3 && path[2] === "discover-import") {
          const { names } = z.object({ names: z.array(z.string().min(1).max(80)).optional() }).parse(data);
          return json(res, await runMcpAction(() => mcpRegistry.discoverAndImport(names)));
        }
        if (path.length === 3 && path[2] === "import-json") {
          const { json: rawJson, enabledProviders, force } = z.object({
            json: z.string().min(2).max(200_000),
            enabledProviders: z.array(providerId).default([]),
            force: z.boolean().optional(),
          }).parse(data);
          const imported = await runMcpAction(() => mcpRegistry.importJson(rawJson, enabledProviders, force));
          mcpProbe.invalidate();
          return json(res, imported);
        }
        if (path.length === 3 && path[2] === "sync") {
          const input = z.object({
            serverId: z.uuid().optional(),
            provider: providerId.optional(),
            force: z.boolean().optional(),
          }).parse(data);
          const result = await runMcpAction(() => mcpRegistry.sync(input));
          mcpProbe.invalidate(input.provider);
          return json(res, result);
        }
        if (path.length === 3 && path[2] === "probe") {
          const { providers: targetProviders, force } = z.object({
            providers: z.array(providerId).min(1).optional(),
            force: z.boolean().optional(),
          }).parse(data);
          const selected = targetProviders ?? providerId.options.filter((p) => settings(p).enabled);
          return json(res, await mcpProbe.probe(selected, force));
        }
        if (path.length === 4 && path[2] === "oauth" && (path[3] === "login" || path[3] === "cancel")) {
          const { provider, serverName } = z.object({
            provider: providerId,
            serverName: z.string().min(1).max(80),
          }).parse(data);
          if (path[3] === "login") return json(res, mcpProbe.startOAuth(provider, serverName));
          return json(res, await mcpProbe.cancelOAuth(provider, serverName));
        }
        if (path.length === 5 && path[2] === "servers") {
          const id = z.uuid().parse(path[3]);
          if (path[4] === "reveal") {
            return json(res, await runMcpAction(() => mcpRegistry.reveal(id)));
          }
          if (path[4] === "update") {
            const input = z.object({
              name: z.string().min(1).max(80).optional(),
              config: mcpServerConfigSchema.optional(),
              force: z.boolean().optional(),
            }).parse(data);
            const updated = await runMcpAction(() => mcpRegistry.update(id, input));
            mcpProbe.invalidate();
            return json(res, updated);
          }
          if (path[4] === "binding") {
            const input = z.object({
              provider: providerId,
              enabled: z.boolean().optional(),
              override: mcpServerConfigSchema.nullable().optional(),
              force: z.boolean().optional(),
            }).parse(data);
            const bound = await runMcpAction(() => mcpRegistry.setBinding(id, input.provider, input));
            mcpProbe.invalidate(input.provider);
            return json(res, bound);
          }
          if (path[4] === "resolve-drift") {
            const { provider, resolution } = z.object({
              provider: providerId,
              resolution: z.enum(["keep-central", "adopt-native"]),
            }).parse(data);
            await runMcpAction(() => mcpRegistry.resolveDrift(id, provider, resolution));
            mcpProbe.invalidate(provider);
            return json(res, {});
          }
          if (path[4] === "delete") {
            const { removeFromProviders } = z.object({ removeFromProviders: z.boolean().default(true) }).parse(data);
            const deleted = await runMcpAction(() => mcpRegistry.delete(id, removeFromProviders));
            mcpProbe.invalidate();
            return json(res, deleted);
          }
        }
      }
      if (url.pathname === "/api/queue-mode") {
        const config = z.object({ queueMode: z.enum(queueModes) }).parse(data);
        store.saveQueueMode(config.queueMode);
        return json(res, config);
      }
      if (url.pathname === "/api/conversation-width") {
        const config = z.object({ conversationWidth: z.enum(conversationWidths) }).parse(data);
        store.saveConversationWidth(config.conversationWidth);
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
          const config = { ...settings(provider), ...providerConnection.parse(data) };
          store.saveProviderSettings(provider, config);
          logins.delete(provider);
          await resetProvider(provider);
          return json(res, config);
        }
        if (path.length === 4 && path[3] === "model-visibility") {
          const visibility = modelVisibility.parse(data);
          store.saveProviderSettings(provider, { ...settings(provider), ...visibility });
          return json(res, visibility);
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
        if (path.length === 4 && path[3] === "delete") {
          return json(res, await deleteProject(z.uuid().parse(path[2])));
        }
        if (path.length === 2) {
          const { folder } = z.object({ folder: z.string().min(1).max(4_000) }).parse(data);
          const project = await locateProject(folder).catch((error: unknown) => { throw new HttpError(400, errorMessage(error)); });
          if ([...deletingProjects.values()].some(({ path }) => path === project.path)) {
            throw new HttpError(409, "This project is being deleted.", "repository_busy");
          }
          return json(res, store.openProject(project));
        }
      }
      if (path[1] === "scratch") return json(res, store.openProject(await scratchProject()));
      if (path[1] === "threads") {
        if (path.length === 4 && path[3] === "read") {
          const id = z.uuid().parse(path[2]);
          const { through } = z.object({ through: z.int().nonnegative() }).parse(data);
          return json(res, store.markThreadRead(id, through));
        }
        if (path.length === 4 && path[3] === "project") {
          const { thread, project } = projectsThread(z.uuid().parse(path[2]));
          requireThreadNotDeleting(thread.id);
          const { projectId } = threadProject.parse(data);
          if (thread.projectId === projectId) return json(res, thread);
          const targetProject = catalogProject(projectId);
          const move = (target: string | Omit<Project, "id">) => {
            requireThreadNotDeleting(thread.id);
            requireProjectNotDeleting(project.id);
            if (projectId) requireProjectNotDeleting(projectId);
            if (store.workspaceForThread(thread.id)?.id !== project.id
              || [...active.values()].some((run) => run.threadId === thread.id)) {
              throw new HttpError(409, "This thread changed while switching projects.");
            }
            const moved = store.moveEmptyThread(thread.id, target);
            if (!moved) throw new HttpError(409, "The project can only be changed before the first turn.");
            skillSearch.invalidate(project.path);
            if (targetProject) skillSearch.invalidate(targetProject.path);
            return moved;
          };
          return json(res, projectId ? move(projectId) : await withStandaloneWorkspace(move));
        }
        if (path.length === 4 && path[3] === "delete") {
          return json(res, await deleteThread(z.uuid().parse(path[2])));
        }
        if (path.length === 2) {
          const { projectId } = threadProject.partial().parse(data);
          if (!projectId) return json(res, await withStandaloneWorkspace((workspace) => store.createThread(workspace)));
          if (!store.project(projectId)) throw new HttpError(404, "Project not found.");
          requireProjectNotDeleting(projectId);
          return json(res, store.createThread(projectId));
        }
      }
      if (path[1] === "turns" && !path[2]) return serveTurn(newTurn.parse(data), res);
      if (path[1] === "turns" && path[2]) {
        if (path.length === 4 && ["apply", "rollback", "delete-variant"].includes(path[3])) {
          const turn = store.turn(z.uuid().parse(path[2]));
          if (!turn) throw new HttpError(404, "Turn not found.");
          const { project, thread } = projectsThread(turn.threadId);
          const result = await changeBranch(turn, thread, project, path[3]);
          fileSearch.invalidate(project.path);
          skillSearch.invalidate(project.path);
          return json(res, result);
        }
        const run = active.get(path[2]);
        if (!run) throw new HttpError(404, "This turn has ended.");
        if (path[3] === "pending" && path.length === 4) {
          return json(res, [...run.pending.values()]);
        }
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
        await mcpProbe.close();
        await Promise.allSettled(deleting.values());
        await Promise.allSettled([...deletingProjects.values()].map(({ result }) => result));
        await Promise.allSettled(workspaceOperations.values());
        for (const run of active.values()) stop(run);
        await Promise.all([...active.values()].map((run) => run.done.promise));
        await Promise.all([...warm.values()].map(closeSession));
        await historyMcp.close();
        await Promise.allSettled(changeBaselineUpgrades.values());
        store.close();
      })();
      return closing;
    },
  };
}
