import { promptSummary, quoteKey, quoteLength, quoteLimit, withQuotes, type DraftQuote } from "./quotes.ts";
import { memo, useCallback, useEffect, useEffectEvent, lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PermissionMode, Quota } from "@baton/harness";
import { isTauri } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChevronDown, ChevronRight, Copy, Pencil, Search, FolderGit2, FolderOpen, GitBranch, GitCompareArrows, LoaderCircle, MessageSquare, MessageSquarePlus, MessagesSquare, PanelLeftClose, PanelLeftOpen, Plus, Settings2, Trash2, X } from "lucide-react";
import { api, ApiError, streamTurn } from "./client.ts";
import { Composer, reasoningEffort, routedSelection, selectedModel, type ModelSelection, type SessionTarget } from "./Composer.tsx";
import { BatonMark, Conversation, ProviderMark, type PendingTurn } from "./Conversation.tsx";
import { Stat, totals } from "./diff-stats.tsx";
import { CommandPalette, matchesSearch, type PaletteAction } from "./CommandPalette.tsx";
import { SidebarContextMenu, type SidebarAction } from "./SidebarContextMenu.tsx";
import { PanelResize } from "./PanelResize.tsx";
import { Button, IconButton, Input, Tooltip } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { useCopy, useNotify } from "./components/ui/Feedback.tsx";
import { encodeAttachment, maxAttachmentBytes, maxAttachments } from "./attachments.ts";
import { fileDisplayImageType, maxPreviewImageBytes } from "./images.ts";
import { replaceProviderMention, routePrompt } from "./mentions.ts";
import { projectProviderSessions, resolveContextTurn } from "./native-sessions.ts";
import { shellWord } from "./shell.ts";
import type { Catalog, Change, ConversationWidth, Interaction, NativeSessionSummary, Opened, Project, ProjectDeletion, Provider, QueueMode, Thread, ThreadReadState, ThreadView, Turn, TurnVariantSummary, Workspace, WorkspaceChange } from "./types.ts";
import { providerIds, providerName, updateActivity } from "./types.ts";
import { trackProgress, type TurnProgress } from "./turn-progress.ts";

const Diff = lazy(() => import("./Diff.tsx").then(({ Diff }) => ({ default: Diff })));
const RerunDialog = lazy(() => import("./RerunDialog.tsx").then(({ RerunDialog }) => ({ default: RerunDialog })));
const Settings = lazy(() => import("./Settings.tsx").then(({ Settings }) => ({ default: Settings })));
import type { SettingsSection } from "./Settings.tsx";

const empty: Workspace = { projects: [], threads: [] };
const lastThread = "baton.lastThread";
const noTurns: Turn[] = [];
const noFiles: File[] = [];
const noJobs: OutgoingTurn[] = [];
const noNativeSessions: NativeSessionSummary[] = [];

function storedWidth(key: string, fallback: number, min: number, max: number) {
  const width = Number(localStorage.getItem(key));
  return width >= min && width <= max ? width : fallback;
}

function storedSelection(key: string): ModelSelection | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as ModelSelection | null;
    if (value && providerIds.includes(value.provider) && typeof value.model === "string" &&
      (value.reasoning === undefined || typeof value.reasoning === "string")) return value;
  } catch { /* Ignore a damaged preference. */ }
}

function useLatestCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
  const latest = useRef(callback);
  useLayoutEffect(() => { latest.current = callback; });
  return useCallback((...args: Args) => latest.current(...args), []);
}

function createDrafts() {
  const values = new Map<string, string>();
  const listeners = new Set<() => void>();
  return {
    get: (id: string) => values.get(id) ?? "",
    set(id: string, value: string) {
      if ((values.get(id) ?? "") === value) return;
      if (value) values.set(id, value);
      else values.delete(id);
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

function ThreadComposer({ drafts, threadId, ...props }: Omit<React.ComponentProps<typeof Composer>, "draft" | "setDraft"> & {
  drafts: ReturnType<typeof createDrafts>; threadId: string;
}) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(threadId));
  return <Composer {...props} draft={draft} setDraft={(value) => drafts.set(threadId, value)} />;
}
const emptyThread: Thread = { id: "", projectId: null, title: "" };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const mac = /Mac/.test(navigator.platform);
const modifier = mac ? "⌘" : "Ctrl+";
const shortcut = (key: string) => <span className="tooltip-keys"><kbd>{mac ? "⌘" : "Ctrl"}</kbd><kbd>{key}</kbd></span>;
const unreadLabel = (count: number) => `${count} unread ${count === 1 ? "reply" : "replies"}`;
function activityAge(timestamp: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  return minutes >= 1440 ? `${Math.floor(minutes / 1440)}d` : minutes >= 60 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`;
}
const windowIsForeground = () => document.hasFocus() && document.visibilityState === "visible";
type RunningTurn = {
  progress?: TurnProgress;
  turnId: string; provider: Provider; requests: Interaction[]; activity?: string; awaitingQuestion?: boolean; steerable?: boolean;
};
type ThreadRuns = Partial<Record<string, { pending: PendingTurn } | RunningTurn>>;
type OutgoingTurn = {
  id: string;
  text: string;
  files: File[];
  quotes?: DraftQuote[];
  originalAttachments?: Pick<Turn, "images" | "attachments">;
  sessionIndex?: number;
  input: {
    threadId: string;
    projectId: Thread["projectId"];
    provider: Provider;
    prompt: string;
    model: string;
    modelLabel: string;
    permissionMode: PermissionMode;
    reasoning?: string;
    resumeCodexThread?: string;
    retryTurnId?: string;
    rerunOfTurnId?: string;
    freshSession?: boolean;
    nativeSessionId?: string;
  };
};
type Queues = Partial<Record<string, OutgoingTurn[]>>;
const tooManyFiles = (files: File[]) => files.length > maxAttachments || files.reduce((total, file) => total + file.size, 0) > maxAttachmentBytes;
const attachmentLimit = "Attach up to 4 files, 25 MB in total.";

function OpenProject({ close, onOpen }: { close: () => void; onOpen: (folder?: string) => Promise<void> }) {
  const desktop = isTauri();
  const [folder, setFolder] = useState("");
  const [pending, setPending] = useState<"open" | "pick">();
  const folderField = useRef<HTMLInputElement | HTMLButtonElement>(null);
  const [error, setError] = useState("");
  const path = desktop ? folder : folder.trim();
  async function open(path?: string) {
    setPending("open");
    setError("");
    try { await onOpen(path); }
    catch (failure) { setError(message(failure)); }
    finally { setPending(undefined); }
  }

  async function chooseFolder() {
    setPending("pick");
    setError("");
    try {
      const selected = await pickFolder({ directory: true, multiple: false, title: "Choose a Git repository" });
      if (selected !== null) setFolder(selected);
    } catch (failure) { setError(message(failure)); }
    finally { setPending(undefined); }
  }

  return <Dialog className="open-dialog" title="Open a project" close={close} pending={!!pending} initialFocus={folderField}>
    <div className="dialog-header">
      <h2 id="open-title">Open a project</h2>
      <DialogClose disabled={!!pending} render={<IconButton label="Close dialog"><X size={18} /></IconButton>} />
    </div>
    <p>{desktop ? "Choose a local Git repository." : "Enter the path to a local Git repository."}</p>
    <form onSubmit={(event) => { event.preventDefault(); if (path && !pending) void open(path); }}>
      {desktop ? <>
        <label htmlFor="project-folder">Project folder</label>
        <Tooltip text={folder || "Choose a folder"}><button type="button" ref={(node) => { folderField.current = node; }}
          id="project-folder" className="folder-picker" disabled={!!pending} onClick={() => void chooseFolder()}>
          <FolderOpen size={17} /><span>{folder || "Choose a folder…"}</span>
          {folder ? <strong>Change</strong> : <ChevronRight size={15} />}
        </button></Tooltip>
      </> : <>
        <label htmlFor="project-folder">Repository path</label>
        <Input id="project-folder" ref={(node) => { folderField.current = node; }} placeholder="/Users/you/projects/my-app" value={folder}
          maxLength={4_000} onChange={(event) => setFolder(event.target.value)} disabled={!!pending} />
      </>}
      {error && <div className="dialog-error" role="alert">{error}</div>}
      <div className="dialog-actions">
        <Button onClick={() => void open()} disabled={!!pending}>Create scratch repo</Button>
        <Button type="submit" variant="primary" loading={pending === "open"} disabled={!path || !!pending}>Open project</Button>
      </div>
    </form>
  </Dialog>;
}

function UnreadBadge({ count }: { count: number }) {
  return count > 0 ? <span className="unread-badge" role="status" aria-label={unreadLabel(count)} title={unreadLabel(count)}>{count}</span> : null;
}

const Sidebar = memo(function Sidebar({ workspace, current, collapsed, overlay, toggle, pick, open, newThread, runs, unread, unreadTotal, deleting, deleteThread, confirmDeleteProject, openSettings, width, resize, rename, updateReady, openPalette, connected }: {
  workspace: Workspace;
  current: Thread;
  collapsed: boolean;
  overlay: boolean;
  toggle: () => void;
  pick: (thread: Thread) => void;
  open: () => void;
  newThread: (projectId?: Thread["projectId"]) => void;
  runs: ThreadRuns;
  unread: Record<string, number>;
  unreadTotal: number;
  deleting: string | null;
  deleteThread: (thread: Thread) => void;
  confirmDeleteProject: (project: Project) => void;
  openSettings: () => void;
  rename: (thread: Thread) => void;
  updateReady: boolean;
  openPalette: () => void;
  connected: number;
  width: number;
  resize: (width: number) => void;
}) {
  const copy = useCopy();
  const notify = useNotify();
  const [filter, setFilter] = useState("");
  const [closedGroups, setClosedGroups] = useState<Thread["projectId"][]>([]);
  useEffect(() => {
    setClosedGroups((groups) => groups.includes(current.projectId) ? groups.filter((id) => id !== current.projectId) : groups);
  }, [current.id, current.projectId]);

  function group(project?: Project) {
    const id = project?.id ?? null;
    const allThreads = workspace.threads.filter((thread) => thread.projectId === id);
    const name = project?.name ?? "No project";
    const searching = !!filter.trim();
    const threads = allThreads.filter(({ title }) => matchesSearch(`${title} ${name}`, filter))
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    if (searching && !threads.length) return null;
    const expanded = searching || !closedGroups.includes(id);
    const groupUnread = expanded ? 0 : threads.reduce((total, thread) => total + (unread[thread.id] ?? 0), 0);
    const icon = project ? <FolderGit2 size={15} /> : <MessageSquare size={15} />;
    return <div className="project" key={id ?? "standalone"}>
      <div className="project-row">
        <SidebarContextMenu label={`${name} project actions`} actions={[
          { label: "New thread", icon: <Plus size={15} />, run: () => newThread(id) },
          ...(project ? [
            ...(overlay ? [{ label: "Open in Finder", icon: <FolderOpen size={15} />, run: () => {
              void api("/open-project-folder", { projectId: project.id }).catch((error) => notify({
                title: "Could not open project", description: message(error), type: "error",
              }));
            } }] : []),
            { label: "Copy path", icon: <Copy size={15} />, run: () => void copy(project.path, "Path copied") },
            { label: "Delete project…", icon: <Trash2 size={15} />, danger: true,
              disabled: deleting !== null || allThreads.some((thread) => thread.id in runs), run: () => confirmDeleteProject(project) },
          ] : []),
        ]}>
          <button className="project-heading" type="button" aria-expanded={expanded} title={project?.path}
            aria-label={groupUnread ? `${name}, ${unreadLabel(groupUnread)}` : undefined} onClick={() =>
              setClosedGroups((groups) => expanded ? [...groups, id] : groups.filter((entry) => entry !== id))}>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            {icon}<strong>{name}</strong>{groupUnread > 0 && <span className="unread-dot" aria-hidden="true" />}
          </button>
        </SidebarContextMenu>
        <IconButton className="project-new" label={project ? `New thread in ${name}` : "New thread without a project"}
          onClick={() => newThread(id)}><Plus size={14} /></IconButton>
      </div>
      {expanded && <div className="thread-list">
        {threads.map((thread) => {
          const count = unread[thread.id] ?? 0;
          const run = runs[thread.id];
          const waiting = !!(run && "requests" in run && run.requests.length);
          const label = [thread.title, waiting ? "Waiting for approval or input" : run ? "Running" : "",
            count ? unreadLabel(count) : ""].filter(Boolean).join(", ");
          const actions: SidebarAction[] = [
            { label: "Rename…", icon: <Pencil size={14} />, disabled: deleting !== null, run: () => rename(thread) },
            { label: "Copy title", icon: <Copy size={14} />, run: () => void copy(thread.title, "Title copied") },
            { label: "Delete thread", icon: <Trash2 size={14} />, danger: true,
              disabled: deleting !== null || !!run, run: () => deleteThread(thread) },
          ];
          return <div className="thread-row" key={thread.id}>
            <SidebarContextMenu label={`Actions for ${thread.title}`} actions={actions}>
              <button type="button" className="thread-button" onClick={() => pick(thread)} title={label}
                data-unread={count > 0 || undefined} aria-label={label}
                aria-current={current.id === thread.id ? "page" : undefined}>
                <span className="thread-title">{thread.title}</span>
                <span className="thread-state" aria-hidden="true">
                  {waiting ? <i className="working-dot waiting-state" /> : run ? <LoaderCircle className="spin running-state" size={13} />
                    : count > 0 ? <i className="unread-dot" /> : thread.lastActivityAt ? activityAge(thread.lastActivityAt) : null}
                </span>
              </button>
            </SidebarContextMenu>
            {!run && <IconButton className="thread-delete" label={`Permanently delete “${thread.title}”`}
              tooltip="Delete this thread and linked Codex or Antigravity conversations"
              disabled={deleting !== null} aria-busy={deleting === thread.id || undefined} onClick={() => deleteThread(thread)}>
              {deleting === thread.id ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
            </IconButton>}
          </div>;
        })}
      </div>}
    </div>;
  }

  return <nav className="sidebar" aria-label="Projects and threads" inert={collapsed}>
    <div className="brand-row" data-tauri-drag-region={overlay ? "deep" : undefined}>
      {!overlay && <div className="brand"><BatonMark /><strong>Baton</strong></div>}
      <UnreadBadge count={unreadTotal} />
      <IconButton label="Collapse sidebar" className="sidebar-toggle" onClick={toggle}><PanelLeftClose size={17} /></IconButton>
      <IconButton label="New thread" shortcut={shortcut("N")} onClick={() => newThread()}><Plus size={18} /></IconButton>
    </div>
    <div className="sidebar-filter">
      <Search size={14} aria-hidden="true" />
      <Input aria-label="Search threads" placeholder="Search threads…" value={filter} onChange={(event) => setFilter(event.target.value)} />
      {filter ? <IconButton label="Clear search" onClick={() => setFilter("")}><X size={13} /></IconButton>
        : <button type="button" className="palette-key" aria-label="Open command palette" onClick={openPalette}><kbd>{modifier}K</kbd></button>}
    </div>
    <div className="project-list">
      {workspace.threads.some((thread) => thread.projectId === null) && group()}
      <div className="sidebar-heading">Projects<IconButton label="Open project" shortcut={shortcut("O")} onClick={open}><Plus size={15} /></IconButton></div>
      {workspace.projects.map((project) => group(project))}
    </div>
    <div className="sidebar-footer">
      <Tooltip text={`${connected} of ${providerIds.length} providers connected`}>
        <span className="local-state"><i className="local-dot" aria-hidden="true" />Local workspace</span>
      </Tooltip>
      <IconButton label={updateReady ? "Open settings · Update available" : "Open settings"}
        className="sidebar-settings" tooltip={updateReady ? "Settings · Update available" : "Settings"}
        shortcut={shortcut(",")} onClick={openSettings}>
        <Settings2 size={16} />{updateReady && <i className="unread-dot settings-update-dot" aria-hidden="true" />}
      </IconButton>
    </div>
    <PanelResize panel="sidebar" width={width} update={resize} />
  </nav>;
});

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [selected, setSelected] = useState("");
  const recordVisits = useRef(new Map<string, true>());
  const [records, setRecords] = useState<Record<string, Turn[]>>({});
  const [threadNotifications, setThreadNotifications] = useState<Record<string, ThreadReadState>>({});
  const [foreground, setForeground] = useState(windowIsForeground);
  const foregroundRef = useRef(foreground);
  const [detachedRoots, setDetachedRoots] = useState<Record<string, TurnVariantSummary[]>>({});
  const [activeNativeProviders, setActiveNativeProviders] = useState<Record<string, Provider[]>>({});
  const [nativeSessionsByThread, setNativeSessionsByThread] = useState<Record<string, NativeSessionSummary[]>>({});
  const [sessionTargetDrafts, setSessionTargetDrafts] = useState<Partial<Record<string, Partial<Record<Provider, SessionTarget>>>>>({});
  const [drafts] = useState(createDrafts);
  const jumpRef = useRef<((id: string) => void) | null>(null);
  const [quoteDrafts, setQuoteDrafts] = useState<Record<string, DraftQuote[]>>({});
  const [fileDrafts, setFileDrafts] = useState<Record<string, File[]>>({});
  const fileDraftsRef = useRef(fileDrafts);
  const [model, setModel] = useState<ModelSelection>(() => storedSelection("baton.model") ?? { provider: "codex", model: "" });
  const disclosures = useRef(new Map<string, boolean>());
  const readingPositions = useRef(new Map<string, number>());
  const [sidebarWidth, setSidebarWidth] = useState(() => storedWidth("baton.sidebarWidth", 260, 180, 440));
  const [diffWidth, setDiffWidth] = useState(() => storedWidth("baton.diffWidth", 440, 320, 900));
  const [wideDiff, setWideDiff] = useState(false);
  const [manualDiff, setManualDiff] = useState(false);
  const [expandedDiff, setExpandedDiff] = useState(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode | null>(null);
  const [permissionSaving, setPermissionSaving] = useState(false);
  const [queueMode, setQueueMode] = useState<QueueMode | null>(null);
  const [conversationWidth, setConversationWidth] = useState<ConversationWidth>();
  const [models, setCatalog] = useState<Catalog>();
  const [loadedProviders, setLoadedProviders] = useState<Partial<Record<Provider, boolean>>>({});
  const [modelRevision, setModelRevision] = useState(0);
  const [quotas, setQuotas] = useState<Partial<Record<Provider, Quota>>>({});
  const quotaAt = useRef<Partial<Record<Provider, number>>>({});
  const quotaRequests = useRef<Partial<Record<Provider, symbol>>>({});
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 720 || localStorage.getItem("baton.sidebarCollapsed") === "1");
  const [drawer, setDrawer] = useState<string | null>(null);
  const [diffFile, setDiffFile] = useState<{ turnId: string; path: string }>();
  const [threadStats, setThreadStats] = useState<{ key: string; totals: ReturnType<typeof totals> }>();
  const [comparison, setComparison] = useState<TurnVariantSummary[]>();
  const [preview, setPreview] = useState<{ threadId: string; target: Turn; view: ThreadView }>();
  const [rerunTurn, setRerunTurn] = useState<Turn>();
  const [branchPending, setBranchPending] = useState(false);
  const [confirmBranch, setConfirmBranch] = useState<{ id: string; action: "rollback" | "delete-variant" }>();
  const branchBusy = useRef(false);
  const previewRequest = useRef(0);
  const notify = useNotify();
  const copy = useCopy();
  const [dialog, setDialog] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Thread>();
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [updateReady, setUpdateReady] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState<SettingsSection | false>(false);
  const [error, setError] = useState("");
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<string | null>(null);
  const [projectToDelete, setProjectToDelete] = useState<Project>();
  const [deleteProjectError, setDeleteProjectError] = useState("");
  const [moving, setMoving] = useState<string | null>(null);
  const [runs, setRuns] = useState<ThreadRuns>({});
  const [queues, setQueues] = useState<Queues>({});
  const queueRef = useRef<Queues>({});
  const [steeringIds, setSteeringIds] = useState<Partial<Record<string, string>>>({});
  const steering = useRef(new Map<string, Promise<void>>());
  const inFlight = useRef(new Set<string>());
  const stopRequested = useRef(new Set<string>());
  const creatingThread = useRef(false);
  const selectedThread = useRef(selected);
  const permissionRequest = useRef(0);
  const permissionWrite = useRef(false);
  const current = workspace.threads.find(({ id }) => id === selected) ?? emptyThread;
  const projectId = current.projectId;
  const project = workspace.projects.find(({ id }) => id === projectId);
  const workspacePath = project?.path ?? current.workspacePath;
  const noThread = !current.id;
  const sendState = runs[current.id];
  const sending = !!sendState;
  const run = sendState && "turnId" in sendState ? sendState : undefined;
  // A tool update can reach the WebView before the stream delivers the question.
  const waitingForForm = run?.awaitingQuestion && !run.requests.length;
  useEffect(() => {
    if (!waitingForForm || !run) return;
    const target = run;
    const threadId = current.id;
    let disposed = false;
    let attempts = 0;
    let timer = window.setTimeout(recover, 1500);
    async function recover() {
      const requests = await api<Interaction[]>(`/turns/${target.turnId}/pending`, {}).catch(() => []);
      if (disposed) return;
      if (!requests.length && ++attempts < 4) {
        timer = window.setTimeout(recover, 5000);
        return;
      }
      const activity = requests.length ? target.activity : "Question form unavailable. Stop and retry if this persists.";
      setRuns((state) => state[threadId] === target ? { ...state, [threadId]: { ...target, requests, activity, awaitingQuestion: false } } : state);
    }
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [current.id, waitingForForm, run]);
  const pending = sendState && "pending" in sendState ? sendState.pending : undefined;
  const queued = queues[current.id] ?? noJobs;
  const steeringId = steeringIds[current.id];
  const deletingCurrent = deleting === current.id || (projectId !== null && deleting === projectId);
  const branchLocked = sending || queued.length > 0 || deletingCurrent || moving === current.id || branchPending;
  const branchPreview = preview?.threadId === current.id ? preview : undefined;
  const composerLocked = deletingCurrent || moving === current.id || !records[current.id] || !!branchPreview || branchPending;
  const draftProvider = useSyncExternalStore(drafts.subscribe, () => routePrompt(drafts.get(current.id).trim()).provider);
  const hasDraftPrompt = useSyncExternalStore(drafts.subscribe, () => !!routePrompt(drafts.get(current.id).trim()).prompt);
  const quotaProvider = draftProvider ?? model.provider;
  const draftQuotes = quoteDrafts[current.id] ?? [];
  const hasQuoteReply = draftQuotes.some(({ reply }) => reply?.trim());
  const draftFiles = fileDrafts[current.id] ?? noFiles;
  const setSendError = (value: string) => setSendErrors((state) => ({ ...state, [current.id]: value }));
  const visibleError = error || sendErrors[current.id];
  const record = records[current.id];
  const hasRecord = !!record;
  const turns = record ?? noTurns;
  const displayedTurns = branchPreview?.view.turns ?? turns;
  const activeRunningTurn = pending ?? (run ? turns.find((turn) => turn.id === run.turnId) : undefined);
  const projectedSessions = useMemo(
    () => projectProviderSessions(
      nativeSessionsByThread[current.id] ?? noNativeSessions,
      quotaProvider,
      branchPreview ? undefined : activeRunningTurn,
      branchPreview ? [] : queued.map(({ input }) => input),
    ),
    [nativeSessionsByThread, current.id, quotaProvider, branchPreview, activeRunningTurn, queued],
  );
  const providerSessions = projectedSessions.sessions;
  const hasQueuedOrRunningProvider = run?.provider === quotaProvider
    || pending?.provider === quotaProvider
    || queued.some((job) => job.input.provider === quotaProvider);
  const canStartFreshSession = !branchPreview && ((activeNativeProviders[current.id]?.includes(quotaProvider) ?? false) || hasQueuedOrRunningProvider);
  const rawSessionTarget = !branchPreview ? sessionTargetDrafts[current.id]?.[quotaProvider] : undefined;
  const selectedNativeSession = rawSessionTarget?.mode === "session"
    ? providerSessions.find((session) => session.id === rawSessionTarget.id && !session.active)
    : undefined;
  const freshSessionArmed = canStartFreshSession && rawSessionTarget?.mode === "fresh";
  const effectiveSessionTarget: SessionTarget | undefined = freshSessionArmed
    ? { mode: "fresh" }
    : selectedNativeSession ? { mode: "session", id: selectedNativeSession.id } : undefined;
  const contextTurn = resolveContextTurn(displayedTurns, quotaProvider, projectedSessions, selectedNativeSession);
  const canSteerDraft = !!(run?.steerable && (hasDraftPrompt || hasQuoteReply) && !draftFiles.length && !effectiveSessionTarget
    && !queued.some((job) => job.input.provider === run.provider && (job.input.freshSession || job.input.nativeSessionId))
    && (!draftProvider || draftProvider === run.provider));
  const steerByDefault = queueMode === "steer" && canSteerDraft && (draftProvider ?? model.provider) === run?.provider
    && (model.provider !== run.provider || !model.model || model.model === turns.at(-1)?.model);
  const queueing = sending || queued.length > 0;
  const latest = turns.findLast(({ afterCheckpoint }) => !!afterCheckpoint) ?? turns.at(-1);
  const viewed = drawer === "thread" ? latest : displayedTurns.find(({ id }) => id === drawer);
  const checkpoint = latest?.afterCheckpoint;
  const statsKey = `${current.id}:${checkpoint ?? ""}`;
  const overlay = mac && isTauri();
  const refreshBranch = useLatestCallback((id: string) => {
    void api<{ branch: string }>(`/projects/${id}/branch`).then(({ branch }) => {
      setWorkspace((state) => state.projects.some((item) => item.id === id && item.branch !== branch)
        ? { ...state, projects: state.projects.map((item) => item.id === id ? { ...item, branch } : item) } : state);
    }).catch(() => {});
  });
  useEffect(() => {
    if (projectId && foreground) refreshBranch(projectId);
  }, [projectId, foreground, current.lastActivityAt, refreshBranch]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void import("./DesktopUpdates.tsx").then(({ checkUpdateAvailable }) => checkUpdateAvailable())
        .then((available) => { if (!cancelled) setUpdateReady(available); }).catch(() => {});
    }, 8_000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);
  const viewingThread = foreground && records[current.id] ? current.id : "";
  const unread = useMemo(() => Object.fromEntries(workspace.threads.filter(({ id }) => id !== viewingThread).map(({ id }) => {
    const state = threadNotifications[id];
    return [id, state ? state.completed - state.read : 0];
  })), [workspace.threads, viewingThread, threadNotifications]);
  const unreadTotal = Object.values(unread).reduce((total, count) => total + count, 0);

  const mergeNotifications = useCallback((updates: Record<string, ThreadReadState>) => {
    setThreadNotifications((previous) => {
      const next = { ...previous };
      for (const [id, state] of Object.entries(updates)) {
        const existing = previous[id];
        next[id] = existing ? {
          completed: Math.max(existing.completed, state.completed),
          read: Math.max(existing.read, state.read),
        } : state;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let active = document.hasFocus();
    let cancelled = false;
    const refresh = () => {
      void api<Record<string, ThreadReadState>>("/thread-notifications").then((updates) => {
        if (!cancelled) mergeNotifications(updates);
      }).catch(() => {});
    };
    const visibility = () => {
      const visible = active && document.visibilityState === "visible";
      document.documentElement.dataset.windowFocused = String(visible);
      if (foregroundRef.current === visible) return;
      foregroundRef.current = visible;
      setForeground(visible);
      if (visible) refresh();
    };
    const focus = () => { active = true; visibility(); };
    const blur = () => { active = false; visibility(); };
    visibility();
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    window.addEventListener("baton:focus", focus);
    window.addEventListener("baton:blur", blur);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      window.removeEventListener("baton:focus", focus);
      window.removeEventListener("baton:blur", blur);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [mergeNotifications]);

  const selectedNotifications = threadNotifications[viewingThread];
  const readThrough = selectedNotifications && selectedNotifications.completed > selectedNotifications.read
    ? selectedNotifications.completed : 0;
  useEffect(() => {
    if (!viewingThread || !readThrough) return;
    void api<ThreadReadState>(`/threads/${viewingThread}/read`, { through: readThrough })
      .then((state) => mergeNotifications({ [viewingThread]: state })).catch(() => {});
  }, [viewingThread, readThrough, mergeNotifications]);

  useEffect(() => {
    if (overlay) void getCurrentWindow().setBadgeCount(unreadTotal || undefined).catch((failure) => {
      console.warn("Could not update the Dock badge.", failure);
    });
  }, [overlay, unreadTotal]);

  const refreshModels = useCallback(() => {
    setLoadedProviders({});
    quotaRequests.current = {};
    quotaAt.current = {};
    setQuotas({});
    setModelRevision((value) => value + 1);
  }, []);

  const refreshQuota = useCallback(async (provider: Provider) => {
    if (quotaRequests.current[provider] || Date.now() - (quotaAt.current[provider] ?? 0) < 120_000) return;
    quotaAt.current[provider] = Date.now();
    const request = Symbol(provider);
    quotaRequests.current[provider] = request;
    const quota = await api<Quota>(`/providers/${provider}/quota`).catch(() => ({}));
    if (quotaRequests.current[provider] === request) {
      delete quotaRequests.current[provider];
      setQuotas((previous) => ({ ...previous, [provider]: quota }));
    }
  }, []);

  useEffect(() => {
    if (noThread || !foreground) return;
    function refresh() {
      if (document.visibilityState === "visible") void refreshQuota(quotaProvider);
    }
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [noThread, foreground, quotaProvider, modelRevision, refreshQuota]);

  async function changePermission(mode: PermissionMode) {
    if (permissionWrite.current || mode === permissionMode) return;
    permissionWrite.current = true;
    permissionRequest.current++;
    setPermissionSaving(true);
    try {
      const saved = await api<{ permissionMode: PermissionMode }>("/permissions", { permissionMode: mode });
      setPermissionMode(saved.permissionMode);
    } catch (failure) {
      notify({ title: "Could not change permission mode", description: message(failure), type: "error" });
    } finally {
      permissionWrite.current = false;
      setPermissionSaving(false);
    }
  }

  const refreshPermission = useCallback(async () => {
    if (permissionWrite.current) return;
    const request = ++permissionRequest.current;
    try {
      const data = await api<{ permissionMode: PermissionMode }>("/permissions");
      if (permissionRequest.current === request) setPermissionMode(data.permissionMode);
    } catch {
      // The server checks the mode before each turn, including after a failed refresh.
    }
  }, []);

  const hadForeground = useRef(foreground);
  useEffect(() => {
    if (foreground && !hadForeground.current) void refreshPermission();
    hadForeground.current = foreground;
  }, [foreground, refreshPermission]);

  useEffect(() => { localStorage.setItem("baton.sidebarWidth", String(sidebarWidth)); }, [sidebarWidth]);
  useEffect(() => { localStorage.setItem("baton.diffWidth", String(diffWidth)); }, [diffWidth]);
  useEffect(() => {
    if (window.innerWidth >= 720) localStorage.setItem("baton.sidebarCollapsed", collapsed ? "1" : "0");
  }, [collapsed]);

  function chooseModel(selection: ModelSelection) {
    setModel(selection);
    localStorage.setItem("baton.model", JSON.stringify(selection));
    if (current.id) localStorage.setItem(`baton.model.${current.id}`, JSON.stringify(selection));
  }

  function setThread(thread: Thread) {
    const visits = recordVisits.current;
    visits.delete(thread.id);
    visits.set(thread.id, true);
    previewRequest.current++;
    setPreview(undefined);
    setComparison(undefined);
    setFindOpen(false);
    selectedThread.current = thread.id;
    setSelected(thread.id);
    setModel(storedSelection(`baton.model.${thread.id}`) ?? storedSelection("baton.model")
      ?? { provider: "codex", model: "" });
    localStorage.setItem(lastThread, thread.id);
  }

  useEffect(() => {
    let cancelled = false;
    void api<{
      workspace: Workspace; notifications: Record<string, ThreadReadState>; permissionMode: PermissionMode;
      queueMode: QueueMode; conversationWidth: ConversationWidth;
    }>("/bootstrap").then(({ workspace: data, notifications, permissionMode, queueMode, conversationWidth }) => {
      if (cancelled) return;
      setWorkspace(data);
      mergeNotifications(notifications);
      setPermissionMode((previous) => previous ?? permissionMode);
      setQueueMode((previous) => previous ?? queueMode);
      setConversationWidth((previous) => previous ?? conversationWidth);
      const id = localStorage.getItem(lastThread);
      const thread = data.threads.find((thread) => thread.id === id) ?? data.threads[0];
      if (thread) setThread(thread);
    }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    return () => { cancelled = true; };
  }, []);

  function rememberRoots(threadId: string, view: ThreadView) {
    setDetachedRoots((state) => ({ ...state, [threadId]: view.detachedRoots ?? [] }));
    setActiveNativeProviders((state) => ({ ...state, [threadId]: view.activeNativeProviders ?? [] }));
    setNativeSessionsByThread((state) => ({ ...state, [threadId]: view.nativeSessions ?? [] }));
  }

  function setSessionTarget(threadId: string, provider: Provider, target: SessionTarget | undefined) {
    setSessionTargetDrafts((state) => {
      const threadState = state[threadId];
      const currentTarget = threadState?.[provider];
      const same = currentTarget?.mode === target?.mode
        && (currentTarget?.mode !== "session" || (target?.mode === "session" && currentTarget.id === target.id));
      if (same) return state;
      if (target) return { ...state, [threadId]: { ...threadState, [provider]: target } };
      if (!threadState) return state;
      const { [provider]: _, ...rest } = threadState;
      if (Object.keys(rest).length) return { ...state, [threadId]: rest };
      const { [threadId]: __, ...remaining } = state;
      return remaining;
    });
  }

  useEffect(() => {
    if (noThread || hasRecord) return;
    let cancelled = false;
    void api<ThreadView>(`/threads/${current.id}`).then((data) => {
      if (!cancelled) {
        rememberRoots(current.id, data);
        setRecords((state) => state[current.id] ? state : { ...state, [current.id]: data.turns });
      }
    }).catch((failure) => {
      if (!cancelled) setError(message(failure));
    });
    return () => { cancelled = true; };
  }, [current.id, noThread, hasRecord]);

  useEffect(() => {
    if (noThread || !hasRecord) return;
    let cancelled = false;
    void api<Change[]>(`/diff?threadId=${current.id}&statsOnly=1`).then((changes) => {
      if (!cancelled) setThreadStats(changes.length ? { key: statsKey, totals: totals(changes) } : undefined);
    }).catch(() => { if (!cancelled) setThreadStats(undefined); });
    return () => { cancelled = true; };
  }, [current.id, hasRecord, noThread, statsKey]);

  useEffect(() => {
    const keep = new Set([...Array.from(recordVisits.current.keys()).slice(-8), current.id, ...Object.keys(runs)]);
    recordVisits.current.forEach((_, id, visits) => { if (!keep.has(id)) visits.delete(id); });
    setRecords((previous) => {
      const ids = Object.keys(previous);
      return ids.every((id) => keep.has(id)) ? previous
        : Object.fromEntries(ids.filter((id) => keep.has(id)).map((id) => [id, previous[id]]));
    });
    setDetachedRoots((previous) => Object.keys(previous).every((id) => keep.has(id)) ? previous
      : Object.fromEntries(Object.entries(previous).filter(([id]) => keep.has(id))));
    setActiveNativeProviders((previous) => Object.keys(previous).every((id) => keep.has(id)) ? previous
      : Object.fromEntries(Object.entries(previous).filter(([id]) => keep.has(id))));
    setNativeSessionsByThread((previous) => Object.keys(previous).every((id) => keep.has(id)) ? previous
      : Object.fromEntries(Object.entries(previous).filter(([id]) => keep.has(id))));
  }, [current.id, runs]);

  const needsRunRefresh = !sending && turns.some(({ status }) => status === "running");
  useEffect(() => {
    if (noThread || !needsRunRefresh) return;
    let cancelled = false;
    let refresh: ReturnType<typeof setTimeout>;
    const poll = () => {
      void api<ThreadView>(`/threads/${current.id}`).then(({ turns: data }) => {
        if (cancelled) return;
        setRecords((state) => ({ ...state, [current.id]: data }));
        if (data.some(({ status }) => status === "running")) refresh = setTimeout(poll, 1_000);
      }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    };
    refresh = setTimeout(poll, 1_000);
    return () => { cancelled = true; clearTimeout(refresh); };
  }, [current.id, noThread, needsRunRefresh]);

  useEffect(() => {
    if (noThread) return;
    let cancelled = false;
    for (const provider of providerIds) {
      const endpoint = `/models/${provider}${projectId ? `?project=${projectId}` : ""}`;
      const stale = endpoint + (projectId ? "&stale=1" : "?stale=1");
      let fresh = false;
      function apply(status: Catalog[Provider]) {
        if (cancelled) return;
        setCatalog((previous) => {
          const fallback = { enabled: true, models: [], available: false, signedIn: false };
          return { ...(previous ?? { codex: fallback, antigravity: fallback, claude: fallback, deepseek: fallback, pi: fallback }), [provider]: status };
        });
        setLoadedProviders((previous) => ({ ...previous, [provider]: true }));
      }
      void api<Catalog[Provider]>(stale).then((status) => { if (!fresh) apply(status); }).catch(() => {});
      void api<Catalog[Provider]>(endpoint).then((status) => { fresh = true; apply(status); })
        .catch((failure) => { if (!cancelled) setError(message(failure)); });
    }
    return () => { cancelled = true; };
  }, [noThread, projectId, modelRevision]);

  useEffect(() => {
    if (models && !models[model.provider].enabled && loadedProviders[model.provider]) {
      const other = providerIds.find((provider) => loadedProviders[provider] && models[provider].enabled);
      if (other) setModel({ provider: other, model: "" });
    }
  }, [loadedProviders, model.provider, models]);

  function pick(thread: Thread) {
    setError("");
    setDrawer((value) => thread.id && value ? "thread" : null);
    if (window.innerWidth < 720) setCollapsed(true);
    setThread(thread);
  }

  function add(result: Opened) {
    setWorkspace((state) => ({
      projects: [...state.projects.filter((entry) => entry.id !== result.project.id), result.project],
      threads: [result.thread, ...state.threads.filter((entry) => entry.id !== result.thread.id)],
    }));
    setDrawer(null);
    setThread(result.thread);
    if (window.innerWidth < 720) setCollapsed(true);
  }

  async function openProject(folder?: string) {
    const result = await api<Opened>(folder ? "/projects" : "/scratch", folder ? { folder } : {});
    add(result);
    setError("");
    setDialog(false);
  }

  async function newThread(projectId = current.projectId) {
    if (creatingThread.current) return;
    creatingThread.current = true;
    try {
      const thread = await api<Thread>("/threads", { projectId });
      setRecords((state) => ({ ...state, [thread.id]: [] }));
      setWorkspace((state) => ({ ...state, threads: [thread, ...state.threads] }));
      setDrawer(null);
      setError("");
      setThread(thread);
      if (window.innerWidth < 720) setCollapsed(true);
    } catch (failure) { setError(message(failure)); }
    finally { creatingThread.current = false; }
  }

  function toggleSidebar() {
    setCollapsed(!collapsed);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(
      collapsed ? ".sidebar-toggle" : ".sidebar-restore",
    )?.focus());
  }

  const runShortcut = useEffectEvent((code: string, shift: boolean) => {
    if (dialog || settingsOpen || projectToDelete || paletteOpen || renameTarget || queueEdit || rerunTurn || confirmBranch) return false;
    switch (code) {
      case "KeyK": if (shift) return false; setPaletteOpen(true); break;
      case "KeyD": if (shift || noThread) return false; toggleDiff(); break;
      case "KeyF": if (shift || noThread) return false; setFindOpen(true); break;
      case "KeyL":
        if (shift || noThread) return false;
        document.querySelector<HTMLTextAreaElement>(".composer-message-input")?.focus();
        break;
      case "KeyM": if (!shift || noThread) return false; openModels(); break;
      case "BracketLeft":
      case "BracketRight": {
        if (shift || noThread) return false;
        const list = workspace.threads.toSorted((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
        const position = list.findIndex(({ id }) => id === current.id);
        const next = list[position + (code === "BracketLeft" ? -1 : 1)];
        if (next) pick(next);
        break;
      }
      case "KeyN": if (shift) return false; void newThread(); break;
      case "KeyO": if (shift) return false; setDialog(true); break;
      case "KeyS": if (!shift) return false; toggleSidebar(); break;
      case "Escape":
        if (!run || document.querySelector(".ui-dialog[data-open], .ui-positioner .ui-floating[data-open]")) return false;
        stopTurn();
        break;
      case "Period": if (!run || shift) return false; stopTurn(); break;
      case "Comma": if (shift) return false; setSettingsOpen("general"); break;
      case "updates": setSettingsOpen("updates"); break;
      default: return false;
    }
    return true;
  });

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.altKey) return;
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        if (runShortcut("Escape", false)) event.preventDefault();
        return;
      }
      if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      if (runShortcut(event.code, event.shiftKey)) event.preventDefault();
    }
    function menu(event: Event) {
      const action = (event as CustomEvent<string>).detail;
      if (typeof action === "string") runShortcut(action, action === "KeyS");
    }
    window.addEventListener("keydown", keydown);
    window.addEventListener("baton:menu", menu);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("baton:menu", menu);
    };
  }, []);

  function forgetThreadState(ids: Set<string>) {
    function keep<T>(state: Record<string, T>): Record<string, T> {
      return Object.fromEntries(Object.entries(state).filter(([id]) => !ids.has(id)));
    }
    setRecords(keep);
    setThreadNotifications(keep);
    setDetachedRoots(keep);
    setActiveNativeProviders(keep);
    setNativeSessionsByThread(keep);
    setSessionTargetDrafts(keep);
    for (const id of ids) {
      drafts.set(id, "");
      readingPositions.current.delete(id);
      for (const key of disclosures.current.keys()) if (key.startsWith(id + ":")) disclosures.current.delete(key);
      localStorage.removeItem(`baton.model.${id}`);
      recordVisits.current.delete(id);
    }
    updateFileDrafts(keep);
    setQuoteDrafts(keep);
    setSendErrors(keep);
    queueRef.current = keep(queueRef.current);
    setQueues(queueRef.current);
  }

  async function deleteProject(project: Project) {
    if (deleting) return;
    const threads = workspace.threads.filter(({ projectId }) => projectId === project.id);
    if (creatingThread.current || moving || threads.some(({ id }) => inFlight.current.has(id))) {
      setDeleteProjectError("Finish the current operation before deleting this project.");
      return;
    }
    setDeleting(project.id);
    setDeleteProjectError("");
    try {
      const result = await api<ProjectDeletion>(`/projects/${project.id}/delete`, {});
      const removed = new Set([...result.threadIds, ...threads.map(({ id }) => id)]);
      setWorkspace((state) => ({
        projects: state.projects.filter(({ id }) => id !== project.id),
        threads: state.threads.filter(({ id }) => !removed.has(id)),
      }));
      forgetThreadState(removed);
      if (removed.has(selectedThread.current)) {
        pick(workspace.threads.find(({ id }) => !removed.has(id)) ?? emptyThread);
        setDrawer(null);
      }
      showWorkspaceChange(result, project.path);
      setProjectToDelete(undefined);
    } catch (failure) { setDeleteProjectError(message(failure)); }
    finally { setDeleting(null); }
  }

  async function deleteThread(thread: Thread) {
    if (deleting || inFlight.current.has(thread.id)) return;
    setDeleting(thread.id);
    setError("");
    try {
      const result = await api<WorkspaceChange>(`/threads/${thread.id}/delete`, {});
      showWorkspaceChange(result, thread.workspacePath ?? workspace.projects.find(({ id }) => id === thread.projectId)?.path);
      setWorkspace((state) => ({ ...state, threads: state.threads.filter(({ id }) => id !== thread.id) }));
      forgetThreadState(new Set([thread.id]));
      if (selectedThread.current === thread.id) {
        const remaining = workspace.threads.filter(({ id }) => id !== thread.id);
        const next = remaining.find(({ projectId }) => projectId === thread.projectId) ?? remaining[0] ?? emptyThread;
        pick(next);
      }
    } catch (failure) { setError(message(failure)); }
    finally { setDeleting(null); }
  }

  async function moveThread(projectId: Thread["projectId"]) {
    if (moving || inFlight.current.has(current.id) || queueRef.current[current.id]?.length || deletingCurrent || projectId === current.projectId) return;
    setMoving(current.id);
    setError("");
    try {
      const thread = await api<Thread>(`/threads/${current.id}/project`, { projectId });
      setWorkspace((state) => ({ ...state, threads: state.threads.map((entry) => entry.id === thread.id ? thread : entry) }));
      if (selectedThread.current === thread.id) {
        setThread(thread);
          }
    } catch (failure) { setError(message(failure)); }
    finally { setMoving(null); }
  }

  function updateFileDrafts(update: (drafts: Record<string, File[]>) => Record<string, File[]>) {
    fileDraftsRef.current = update(fileDraftsRef.current);
    setFileDrafts(fileDraftsRef.current);
  }

  function addFiles(files: File[]) {
    if (!files.length || composerLocked) return;
    const attachments = [...(fileDraftsRef.current[current.id] ?? []), ...files];
    if (tooManyFiles(attachments)) {
      setSendError(attachmentLimit);
      return;
    }
    updateFileDrafts((state) => ({ ...state, [current.id]: attachments }));
    setSendError("");
  }

  function updateQueue(id: string, update: (items: OutgoingTurn[]) => OutgoingTurn[]) {
    const { [id]: previous, ...rest } = queueRef.current;
    const items = update(previous ?? []);
    queueRef.current = items.length ? { ...rest, [id]: items } : rest;
    setQueues(queueRef.current);
  }

  function startNext(threadId: string, confirmedPermission?: PermissionMode) {
    const next = queueRef.current[threadId]?.[0];
    if (!next || inFlight.current.has(threadId)) return;
    updateQueue(threadId, (items) => items.slice(1));
    const job = confirmedPermission ? { ...next, input: { ...next.input, permissionMode: confirmedPermission } } : next;
    void runMessage(job, true);
  }

  const addQuote = useLatestCallback((quote: DraftQuote) => {
    if (composerLocked) return;
    const text = quote.text.slice(0, quoteLength).replace(/[\uD800-\uDBFF]$/, "");
    const trimmed = { ...quote, text };
    const key = quoteKey(trimmed);
    const existing = draftQuotes.findIndex(item => quoteKey(item) === key);
    if (existing < 0) {
      if (draftQuotes.length >= quoteLimit) {
        notify({ title: `You can add up to ${quoteLimit} quotes per message.` });
        return;
      }
      if (text.length < quote.text.length) notify({ title: "Quote shortened to 4,000 characters." });
      setQuoteDrafts(state => ({ ...state, [current.id]: [...(state[current.id] ?? []), trimmed] }));
    }
    const index = existing < 0 ? draftQuotes.length : existing;
    requestAnimationFrame(() => {
      if (selectedThread.current === current.id) {
        document.querySelectorAll<HTMLTextAreaElement>(".quote-reply-input")[index]?.focus();
      }
    });
  });

  function validLength(prompt: string) {
    if (prompt.length <= 25_000) return true;
    setSendError("Shorten your message or remove quotes to stay within 25,000 characters.");
    return false;
  }

  function send(retry?: { turn: Turn; nativeSessionId: string }) {
    const text = retry?.turn.prompt ?? drafts.get(current.id).trim();
    const sentFiles = retry ? [] : fileDraftsRef.current[current.id] ?? [];
    const hasFiles = retry ? !!(retry.turn.images?.length || retry.turn.attachments?.length) : sentFiles.length > 0;
    const hasReply = !retry && hasQuoteReply;
    if (composerLocked || branchBusy.current || noThread || steering.current.has(current.id) || (!text && !hasReply && !hasFiles)) return;
    const waiting = queueRef.current[current.id] ?? [];
    const queueing = inFlight.current.has(current.id) || waiting.length > 0;
    if (retry && queueing) return;
    if (queueing && (queueMode === "off" || !queueMode)) {
      setSendError(queueMode === "off" ? "Queueing is off. Your message is still in the composer."
        : "Open Settings to choose a queue mode.");
      return;
    }
    // shortcut: queues live in the window and hold files in memory, persist them if they need to survive restarts.
    if (waiting.length >= 10) {
      setSendError("This thread already has 10 queued messages.");
      return;
    }
    if (!permissionMode) {
      setSendError("Open Settings to check the global permission mode before sending a message.");
      return;
    }
    if (tooManyFiles(sentFiles)) {
      setSendError(attachmentLimit);
      return;
    }
    const { prompt: body, provider: routed } = retry ? { prompt: text, provider: "codex" as const } : routePrompt(text);
    const provider = routed ?? model.provider;
    if (models?.[provider].enabled === false) {
      setSendError("Enable this provider in Settings before sending a message.");
      return;
    }
    const selection: ModelSelection = retry ? { provider, model: retry.turn.model } : routedSelection(model, routed);
    const chosen = retry ? undefined : selectedModel(models, selection);
    const modelId = chosen?.id ?? (!retry && models?.[provider].hiddenModelIds?.includes(selection.model) ? "" : selection.model);
    if (!body && !hasReply && !hasFiles) return;
    const quotes = retry ? [] : draftQuotes;
    const prompt = withQuotes(body, quotes);
    if (!validLength(prompt)) return;
    const modelLabel = retry?.turn.modelLabel ?? chosen?.label ?? "Default model";
    const target = !retry ? sessionTargetDrafts[current.id]?.[provider] : undefined;
    const projectedForSend = projectProviderSessions(
      nativeSessionsByThread[current.id] ?? noNativeSessions,
      provider,
      activeRunningTurn,
      waiting.map(({ input }) => input),
    );
    const freshSession = target?.mode === "fresh"
      && ((activeNativeProviders[current.id]?.includes(provider) ?? false)
        || run?.provider === provider || pending?.provider === provider
        || waiting.some((entry) => entry.input.provider === provider));
    const chosenSession = target?.mode === "session"
      ? projectedForSend.sessions.find((session) => session.id === target.id && !session.active)
      : undefined;
    const job: OutgoingTurn = {
      id: crypto.randomUUID(), text, quotes, files: sentFiles, originalAttachments: retry?.turn,
      ...(chosenSession ? { sessionIndex: chosenSession.index } : {}),
      input: {
        threadId: current.id, projectId, provider, prompt, model: modelId,
        modelLabel, permissionMode, reasoning: provider !== "antigravity" ? reasoningEffort(chosen, selection.reasoning) : undefined,
        resumeCodexThread: retry?.nativeSessionId, retryTurnId: retry?.turn.id,
        ...(freshSession ? { freshSession: true } : {}),
        ...(chosenSession ? { nativeSessionId: chosenSession.id } : {}),
      },
    };
    chooseModel(selection);
    setError("");
    setSendError("");
    if (!retry) {
      drafts.set(current.id, "");
      if (quotes.length) setQuoteDrafts(({ [current.id]: sent, ...state }) => state);
      if (sentFiles.length) updateFileDrafts(({ [current.id]: sent, ...state }) => state);
      if (freshSession || chosenSession) setSessionTarget(current.id, provider, undefined);
    }
    if (queueing) updateQueue(current.id, (items) => [...items, job]);
    else void runMessage(job);
  }

  function steer(job?: OutgoingTurn) {
    if (job?.input.freshSession || job?.input.nativeSessionId || (!job && effectiveSessionTarget)) return;
    const threadId = current.id;
    const draft = drafts.get(threadId);
    const { prompt: body, provider } = job?.input ?? routePrompt(draft.trim());
    if (!run?.steerable || (provider && provider !== run.provider) || (!body && (job || !hasQuoteReply))
      || (job?.files ?? fileDraftsRef.current[threadId])?.length
      || steering.current.has(threadId) || composerLocked) return;
    setSendError("");
    const prompt = job ? body : withQuotes(body, draftQuotes);
    if (!validLength(prompt)) return;
    setSteeringIds((state) => ({ ...state, [threadId]: job?.id ?? "draft" }));
    const task = api(`/turns/${run.turnId}/steer`, { prompt }).then(() => {
      if (job) updateQueue(threadId, (items) => items.filter(({ id }) => id !== job.id));
      else {
        if (drafts.get(threadId) === draft) drafts.set(threadId, "");
        if (draftQuotes.length) setQuoteDrafts(state => ({
          ...state, [threadId]: state[threadId]?.filter(item => !draftQuotes.includes(item)) ?? [],
        }));
      }
    }).catch((failure) => setSendError(message(failure))).finally(() => {
      steering.current.delete(threadId);
      setSteeringIds(({ [threadId]: sent, ...state }) => state);
    });
    steering.current.set(threadId, task);
  }

  function showWorkspaceChange({ backupRef: ref, retainedCodexHistory }: WorkspaceChange, path?: string) {
    if (retainedCodexHistory) {
      notify({ title: "Codex history kept", description: "The native conversation is still open in Codex or needed by another fork." });
    }
    if (!ref) return;
    notify({ title: "Workspace edits backed up", description: ref,
      actionProps: path ? { children: "Copy recovery command", onClick: () => {
        void copy(`(set -o pipefail && recovery_dir=$(mktemp -d) && git -C ${shellWord(path)} archive ${shellWord(ref)} | tar -x -C "$recovery_dir" && printf '%s\\n' "$recovery_dir")`,
          "Recovery command copied");
      } } : undefined,
    });
  }

  function closePreview() {
    previewRequest.current++;
    setPreview(undefined);
    setDrawer(null);
    setComparison(undefined);
  }

  async function previewVariant(id: string, applied: boolean) {
    if (branchBusy.current || inFlight.current.has(current.id)) return;
    if (applied) { closePreview(); return; }
    const request = ++previewRequest.current;
    try {
      const result = await api<ThreadView>(`/turns/${id}/branch`);
      if (request !== previewRequest.current || inFlight.current.has(current.id) || branchBusy.current) return;
      const target = result.turns.find((turn) => turn.id === id);
      if (!target) throw new Error("The selected variant is unavailable.");
      setPreview({ threadId: current.id, target, view: result });
      setDiffFile(undefined);
      setDrawer(id);
      setComparison(undefined);
    } catch (failure) { if (request === previewRequest.current) setSendError(message(failure)); }
  }

  async function changeBranch(id: string, action: "apply" | "rollback" | "delete-variant") {
    if (branchLocked || branchBusy.current || inFlight.current.has(current.id) || queueRef.current[current.id]?.length) return;
    branchBusy.current = true;
    setBranchPending(true);
    setSendError("");
    try {
      const result = await api<ThreadView>(`/turns/${id}/${action}`, {});
      setRecords((state) => ({ ...state, [current.id]: result.turns }));
      rememberRoots(current.id, result);
      if (selectedThread.current === current.id) closePreview();
      setConfirmBranch(undefined);
      showWorkspaceChange(result, workspacePath);
    } catch (failure) { setSendError(message(failure)); }
    finally { branchBusy.current = false; setBranchPending(false); }
  }

  function submitRerun(selection: ModelSelection, modelLabel: string, prompt: string, target = rerunTurn) {
    if (!target || !permissionMode || branchLocked || branchBusy.current
      || inFlight.current.has(current.id) || queueRef.current[current.id]?.length) return;
    closePreview();
    setRerunTurn(undefined);
    void runMessage({
      id: crypto.randomUUID(), text: prompt, files: [], originalAttachments: target,
      input: { threadId: current.id, projectId, provider: selection.provider, prompt,
        model: selection.model, modelLabel, reasoning: selection.reasoning, permissionMode, rerunOfTurnId: target.id },
    });
  }

  async function runMessage(job: OutgoingTurn, fromQueue = false) {
    const { input, files, originalAttachments } = job;
    const { threadId, provider, model, modelLabel, prompt, retryTurnId } = input;
    const root = workspace.threads.find((thread) => thread.id === threadId)?.workspacePath
      ?? workspace.projects.find((project) => project.id === input.projectId)?.path;
    const filePreviews = files.map((file) => ({
      name: file.name,
      src: fileDisplayImageType(file) && file.size > 0 && file.size <= maxPreviewImageBytes ? URL.createObjectURL(file) : undefined,
    }));
    const pending: PendingTurn = {
      id: `pending:${threadId}`, parentId: null, threadId, provider, model, modelLabel, prompt, filePreviews,
      ...(input.freshSession ? { freshSession: true as const } : {}),
      ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
      images: originalAttachments?.images, attachments: originalAttachments?.attachments,
      answer: "", activities: [], changes: [], status: "running", error: null, createdAt: Date.now(), completedAt: null,
    };
    inFlight.current.add(threadId);
    setRuns((state) => ({ ...state, [threadId]: { pending } }));
    setSendErrors((state) => ({ ...state, [threadId]: "" }));
    let turnId = "";
    let completed = false;
    const update = (produce: (turns: Turn[]) => Turn[]) =>
      setRecords((state) => ({ ...state, [threadId]: produce(state[threadId] ?? []) }));
    const updateTurn = (produce: (turn: Turn) => Turn) =>
      update((turns) => turns.map((turn) => turn.id === turnId ? produce(turn) : turn));
    const updateRun = (produce: (run: RunningTurn) => RunningTurn) =>
      setRuns((state) => {
        const active = state[threadId];
        if (!active || !("turnId" in active) || active.turnId !== turnId) return state;
        const next = produce(active);
        return next === active ? state : { ...state, [threadId]: next };
      });
    let frame: number | undefined;
    let answerDelta = "";
    let reasoningDelta = "";
    function flushText() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      const answer = answerDelta;
      const reasoning = reasoningDelta;
      answerDelta = reasoningDelta = "";
      if (answer || reasoning) updateTurn((turn) => ({
        ...turn,
        answer: turn.answer + answer,
        ...(reasoning && { reasoning: (turn.reasoning ?? "") + reasoning }),
      }));
    }
    try {
      await streamTurn({
        ...input, attachments: files.length ? await Promise.all(files.map(encodeAttachment)) : undefined,
      }, (event) => {
        if (event.type !== "text" && event.type !== "reasoning") flushText();
        if (provider === "antigravity" && turnId) {
          const now = Date.now();
          updateRun((active) => {
            if (!active.progress) return active;
            const progress = trackProgress(active.progress, event, now, root);
            return progress === active.progress ? active : { ...active, progress };
          });
        }
        switch (event.type) {
          case "preparing":
            setRuns((state) => ({ ...state, [threadId]: { pending: { ...pending, createdAt: event.startedAt, preparing: true } } }));
            break;
          case "history":
            update(() => event.turns);
            break;
          case "turn":
            turnId = event.turn.id;
            setRuns((state) => ({ ...state, [threadId]: {
              turnId: event.turn.id, provider, requests: [],
              progress: provider === "antigravity" ? { lastActivity: event.turn.createdAt, lastResult: event.turn.createdAt } : undefined,
            } }));
            update((value) => [...value, event.turn]);
            break;
          case "text":
            answerDelta += event.text;
            frame ??= requestAnimationFrame(flushText);
            break;
          case "assistant_image":
            updateTurn((turn) => ({ ...turn, assistantImages: [...(turn.assistantImages ?? []), event.image] }));
            break;
          case "reasoning":
            reasoningDelta += event.text;
            frame ??= requestAnimationFrame(flushText);
            break;
          case "context_usage":
            updateTurn((turn) => ({ ...turn, contextUsage: event.usage }));
            break;
          case "command":
            updateTurn((turn) => ({ ...turn, activities: updateActivity(turn.activities, event.activity) }));
            break;
          case "steerable":
            updateRun((active) => ({ ...active, steerable: event.enabled }));
            break;
          case "steer":
            updateTurn((turn) => ({ ...turn, steers: [...(turn.steers ?? []), event.message] }));
            break;
          case "activity": {
            const { activity } = event;
            if (activity) updateTurn((turn) => ({ ...turn, activities: updateActivity(turn.activities, activity) }));
            updateRun((active) => active.activity === event.label && active.awaitingQuestion === event.awaitingQuestion
              ? active : { ...active, activity: event.label, awaitingQuestion: event.awaitingQuestion });
            break;
          }
          case "interaction":
            updateRun((active) => active.requests.some((entry) => entry.requestId === event.interaction.requestId)
              ? active : { ...active, requests: [...active.requests, event.interaction] });
            break;
          case "resolved":
            updateRun((active) => ({ ...active, activity: undefined, awaitingQuestion: false,
              requests: active.requests.filter(({ requestId }) => requestId !== event.requestId) }));
            break;
          case "finished":
            if (event.thread) setWorkspace((state) => ({
              ...state, threads: state.threads.map((thread) => thread.id === threadId ? event.thread! : thread),
            }));
            if (event.view) {
              update(() => event.view!.turns);
              rememberRoots(threadId, event.view);
              showWorkspaceChange(event.view, workspace.threads.find(({ id }) => id === threadId)?.workspacePath
                ?? workspace.projects.find(({ id }) => id === input.projectId)?.path);
            } else updateTurn(() => event.turn);
            if (input.rerunOfTurnId && event.turn.status !== "completed") {
              setSendErrors((state) => ({ ...state, [threadId]: event.turn.error ?? "Rerun did not complete." }));
            }
            completed = event.turn.status === "completed";
            void refreshQuota(provider);
            if (event.notification) {
              const { title, ...state } = event.notification;
              mergeNotifications({ [threadId]: state });
              const DesktopNotification = window.Notification;
              if ((!foregroundRef.current || selectedThread.current !== threadId) &&
                isTauri() && DesktopNotification && DesktopNotification.permission !== "denied") {
                new DesktopNotification("Baton", { body: `Reply ready in “${title}”.` });
              }
            }
            break;
        }
      });
    } catch (failure) {
      flushText();
      setSendErrors((state) => ({ ...state, [threadId]: message(failure) }));
      if (failure instanceof ApiError && failure.code === "permission_mode_changed") void refreshPermission();
      if (turnId) {
        try { const latest = await api<ThreadView>(`/threads/${threadId}`); update(() => latest.turns); rememberRoots(threadId, latest); }
        catch { /* Preserve the output already streamed when the local service is gone. */ }
      } else if (fromQueue) {
        updateQueue(threadId, (items) => [job, ...items]);
      } else if (!retryTurnId && !input.rerunOfTurnId) {
        drafts.set(threadId, [job.text, drafts.get(threadId)].filter(Boolean).join("\n\n"));
        const sent = job.quotes;
        if (sent?.length) setQuoteDrafts(state => {
          const remaining = new Map((state[threadId] ?? []).map(quote => [quoteKey(quote), quote]));
          const restored = sent.map(quote => {
            const key = quoteKey(quote);
            const existing = remaining.get(key);
            remaining.delete(key);
            return existing?.reply ? { ...quote, reply: [quote.reply, existing.reply].filter(Boolean).join("\n\n") } : quote;
          });
          return { ...state, [threadId]: [...restored, ...remaining.values()] };
        });
        if (files.length) updateFileDrafts((state) => ({
          ...state, [threadId]: [...files, ...(state[threadId] ?? [])],
        }));
        if (input.freshSession) setSessionTarget(threadId, provider, { mode: "fresh" });
        else if (input.nativeSessionId) setSessionTarget(threadId, provider, { mode: "session", id: input.nativeSessionId });
      }
    } finally {
      flushText();
      await steering.current.get(threadId);
      const stopped = stopRequested.current.delete(threadId);
      inFlight.current.delete(threadId);
      setRuns(({ [threadId]: finished, ...state }) => state);
      for (const { src } of filePreviews) if (src) URL.revokeObjectURL(src);
      if (completed && !stopped) startNext(threadId);
    }
  }

  function toggleDiff() {
    setComparison(undefined);
    setDrawer((value) => value ? null : "thread");
  }

  function openModels() {
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".model-trigger")?.click());
  }

  function startRename(thread: Thread) {
    setRenameTarget(thread);
    setRenameValue(thread.title);
    setRenameError("");
  }

  async function renameThread() {
    if (!renameTarget || !renameValue.trim() || renaming) return;
    setRenaming(true);
    try {
      const updated = await api<Thread>(`/threads/${renameTarget.id}/rename`, { title: renameValue });
      setWorkspace((state) => ({
        ...state, threads: state.threads.map((thread) => thread.id === updated.id ? updated : thread),
      }));
      setRenameTarget(undefined);
    } catch (error) { setRenameError(message(error)); }
    finally { setRenaming(false); }
  }

  function stopTurn() {
    if (!run) return;
    stopRequested.current.add(current.id);
    void api(`/turns/${run.turnId}/stop`, {}).catch((failure) => setSendError(message(failure)));
  }
  const [queueEdit, setQueueEdit] = useState<{ threadId: string; job: OutgoingTurn; prompt: string }>();
  function saveQueueEdit() {
    if (!queueEdit || steeringIds[queueEdit.threadId] === queueEdit.job.id) return;
    const { threadId, job, prompt } = queueEdit;
    if (!prompt.trim() && !job.files.length) return;
    setQueueEdit(undefined);
    updateQueue(threadId, (items) => items.map((entry) => entry.id === job.id
      ? { ...entry, text: prompt, input: { ...entry.input, prompt: prompt.trim() } } : entry));
  }

  const retryTurn = useLatestCallback((turn: Turn) => submitRerun({ provider: turn.provider, model: turn.model },
    turn.modelLabel, turn.prompt, turn));
  const panelDiffWidth = !manualDiff && (wideDiff || comparison) ? Math.max(680, diffWidth) : diffWidth;
  const actualDiffWidth = expandedDiff ? "100%"
    : `min(${panelDiffWidth}px, 68vw)`;
  useEffect(() => {
    setWideDiff(false);
    setManualDiff(false);
    setExpandedDiff(false);
  }, [drawer, current.id]);
  const sidebarPick = useLatestCallback(pick);
  const sidebarOpen = useCallback(() => setDialog(true), []);
  const sidebarNewThread = useLatestCallback((id?: Thread["projectId"]) => void newThread(id));
  const sidebarToggle = useLatestCallback(toggleSidebar);
  const sidebarRename = useLatestCallback(startRename);
  const sidebarDelete = useLatestCallback((thread: Thread) => void deleteThread(thread));
  const sidebarDeleteProject = useCallback((project: Project) => {
    setDeleteProjectError("");
    setProjectToDelete(project);
  }, []);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const sidebarSettings = useCallback(() => setSettingsOpen("general"), []);

  const routeDraft = useLatestCallback((provider: Provider, mention: string) => {
    const draft = drafts.get(current.id);
    const next = routePrompt(draft).provider ? replaceProviderMention(draft, provider) : mention + " " + draft;
    if (!composerLocked && next.length <= 25_000) {
      drafts.set(current.id, next);
      if (model.provider !== provider) chooseModel({ provider, model: "" });
    }
    document.querySelector<HTMLTextAreaElement>(".composer-message-input")?.focus();
  });
  const closeFind = useCallback(() => setFindOpen(false), []);
  const retryCodex = useLatestCallback((turn: Turn, nativeSessionId: string) => send({ turn, nativeSessionId }));
  const openVariant = useLatestCallback((id: string, applied: boolean) => void previewVariant(id, applied));
  const openComparison = useLatestCallback((turn: Turn) => { setDrawer(turn.id); setComparison(turn.variants); });
  const confirmRollback = useLatestCallback((turn: Turn) => setConfirmBranch({ id: turn.id, action: "rollback" }));
  const showDiff = useLatestCallback((id: string, path?: string) => {
    setComparison(undefined);
    setDiffFile(path ? { turnId: id, path } : undefined);
    setDrawer(path || comparison || drawer !== id ? id : null);
  });
  const respond = useCallback(async (turnId: string, requestId: string, payload: object) => {
    await api(`/turns/${turnId}/respond`, { requestId, ...payload });
  }, []);

  return <div data-conversation-width={conversationWidth} data-diff-expanded={expandedDiff || undefined}
    style={{ "--sidebar-size": `${sidebarWidth}px`, "--diff-width": actualDiffWidth } as React.CSSProperties}
    className={`app ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "with-diff" : ""} ${overlay ? "mac-overlay" : ""}`}>
    {!collapsed && <button type="button" tabIndex={-1} className="sidebar-scrim" aria-label="Close sidebar" onClick={toggleSidebar} />}
    <Sidebar rename={sidebarRename} updateReady={updateReady} width={sidebarWidth} resize={setSidebarWidth} workspace={workspace} current={current} collapsed={collapsed} overlay={overlay} runs={runs} pick={sidebarPick}
      unread={unread} unreadTotal={unreadTotal}
      deleting={deleting} deleteThread={sidebarDelete} confirmDeleteProject={sidebarDeleteProject}
      open={sidebarOpen} newThread={sidebarNewThread} toggle={sidebarToggle} openSettings={sidebarSettings}
      openPalette={openPalette} connected={providerIds.filter((id) => models?.[id].enabled && models[id].signedIn).length} />
    <div className="workspace-shell">
      <main className="workspace" aria-label="Baton conversation">
        <header className="topbar" data-tauri-drag-region={overlay ? "deep" : undefined}>
          {collapsed && <div className="workspace-actions">
            <IconButton className="sidebar-restore" label="Expand sidebar" onClick={toggleSidebar}><PanelLeftOpen size={17} /></IconButton>
            <UnreadBadge count={unreadTotal} />
            <IconButton label="New thread" shortcut={shortcut("N")} onClick={() => void newThread()}><Plus size={18} /></IconButton>
          </div>}
          {!noThread && <div className="breadcrumbs">
            {project ? <FolderGit2 size={17} /> : <MessageSquare size={17} />}
            <Tooltip text={workspacePath ?? "No project"}><span className="repo-name">{project?.name ?? "No project"}</span></Tooltip>
            <span className="breadcrumb-divider" aria-hidden="true">/</span>
            <h1><button className="breadcrumb-rename" type="button" title="Double-click to rename" aria-label={`Rename ${current.title}`}
              onClick={(event) => { if (!event.detail) startRename(current); }}
              onDoubleClick={() => startRename(current)}
              onContextMenu={(event) => { event.preventDefault(); startRename(current); }}>{current.title}</button></h1>
          </div>}
          {!noThread && <div className="top-actions">
            {project && <Tooltip text={project.branch}><button type="button" className="branch" onClick={() => void copy(project.branch, "Branch copied")}><GitBranch size={13} /> <span>{project.branch}</span></button></Tooltip>}
            <button type="button" className="changes-button" aria-label="Toggle changes" aria-expanded={!!drawer}
              onClick={toggleDiff}>
              <GitCompareArrows size={16} /><span>Changes</span>{threadStats?.key === statsKey && <Stat {...threadStats.totals} />}
            </button>
          </div>}
        </header>
        {noThread ? <div className="conversation"><div className="empty-thread">
          <BatonMark />
          <h2>Start a conversation</h2>
          <Button onClick={() => void newThread()}>New thread</Button>
          <Button variant="ghost" onClick={sidebarOpen}>Open project</Button>
        </div></div> : <Conversation key={`conversation:${current.id}`} threadId={current.id} workspacePath={workspacePath} readingPositions={readingPositions.current} disclosures={disclosures.current} findOpen={findOpen} closeFind={closeFind} turns={displayedTurns} nativeSessions={branchPreview?.view.nativeSessions ?? nativeSessionsByThread[current.id]} pending={pending} opening={!records[current.id]}
          jumpRef={jumpRef} addQuote={composerLocked ? undefined : addQuote}
          projectLabel={project?.name} branch={project?.branch} onRoute={routeDraft}
          selectedDiff={drawer === "thread" ? null : viewed?.id ?? null} interactions={run ?? null}
          retryCodex={branchLocked || branchPreview ? undefined : retryCodex}
          retryTurn={permissionMode && !branchPreview ? retryTurn : undefined} rerun={setRerunTurn} branchLocked={branchLocked}
          previewVariant={openVariant}
          compareVariants={openComparison}
          rollback={branchPreview ? undefined : confirmRollback}
          showDiff={showDiff}
          respond={respond} />}
        {visibleError && <div role="alert" className="error-banner">{visibleError}<IconButton label="Dismiss error"
          onClick={() => error ? setError("") : setSendError("")}><X size={15} /></IconButton></div>}
        {!noThread && <div className="composer-dock">
          {!branchPreview && !!detachedRoots[current.id]?.length && <div className="variant-preview" aria-label="Saved branches">
            <span>Saved branches</span>
            {detachedRoots[current.id].map((root) => <Button key={root.id} disabled={branchLocked}
              onClick={() => void previewVariant(root.id, false)}><ProviderMark provider={root.provider} small labelled />{root.modelLabel}</Button>)}
          </div>}
          {branchPreview && <div className="variant-preview" role="status">
            <span>Previewing {branchPreview.target.modelLabel}. Apply to continue from this workspace checkpoint.</span>
            <Button onClick={closePreview}>Back to active branch</Button>
            <Button variant="primary" disabled={branchLocked || branchPreview.target.status !== "completed" || !branchPreview.target.afterCheckpoint}
              className="accent-action" onClick={() => void changeBranch(branchPreview.target.id, "apply")}>Apply to workspace</Button>
            <Button disabled={branchLocked} onClick={() => setConfirmBranch({ id: branchPreview.target.id, action: "delete-variant" })}>Delete variant</Button>
          </div>}
          <ThreadComposer key={current.id} drafts={drafts} threadId={current.id} projectId={projectId} selection={model} setSelection={chooseModel} catalog={models}
            quota={quotas[quotaProvider]} contextTurn={contextTurn}
            canStartFreshSession={canStartFreshSession} sessions={providerSessions}
            pendingNewSessionIndex={projectedSessions.pendingNewIndex} sessionTarget={effectiveSessionTarget}
            onSessionTargetChange={(target) => setSessionTarget(current.id, quotaProvider, target)}
            quotes={draftQuotes} jumpToQuote={id => jumpRef.current?.(id)}
            setQuoteReply={(key, reply) => setQuoteDrafts(state => ({
              ...state, [current.id]: (state[current.id] ?? []).map(quote => quoteKey(quote) === key ? { ...quote, reply } : quote),
            }))}
            removeQuote={quote => setQuoteDrafts(state => ({
              ...state, [current.id]: (state[current.id] ?? []).filter(item => item !== quote),
            }))}
            files={draftFiles} addFiles={addFiles}
            removeFile={(index) => updateFileDrafts((state) => ({
              ...state, [current.id]: (state[current.id] ?? []).filter((_, position) => position !== index),
            }))}
            permissionMode={permissionMode} permissionSaving={permissionSaving} onPermissionChanged={changePermission} routedProvider={draftProvider}
            projectPicker={records[current.id]?.length === 0 ? {
              projectId, projects: workspace.projects, disabled: !!moving || sending || deletingCurrent || queued.length > 0,
              onChange: (id) => void moveThread(id),
            } : undefined}
            loadingModels={!loadedProviders[quotaProvider]}
            queueing={queueing} queueBlocked={queueing && (queueMode === "off" || !queueMode)}
            locked={composerLocked} steering={!!steeringId} steerByDefault={steerByDefault}
            steerTurn={canSteerDraft ? () => steer() : undefined}
            queue={!!queued.length && <section className="message-queue" aria-label="Queued messages">
              <div className="queue-heading"><span>{queued.length} queued</span>
                {!sending && <Button variant="ghost" disabled={!permissionMode || composerLocked}
                  onClick={() => startNext(current.id, permissionMode ?? undefined)}>Resume queue</Button>}
              </div>
              <ol>
                {queued.map((job) => {
                  const summary = promptSummary(job.input.prompt) || job.files.map(({ name }) => name).join(", ");
                  return <li key={job.id}>
                    <div className="queued-message">
                      <span title={summary}>{summary}</span>
                      <small><ProviderMark provider={job.input.provider} small labelled /> {job.input.modelLabel}
                        {job.input.freshSession && " · New session"}
                        {job.sessionIndex && ` · Session #${job.sessionIndex}`}
                        {!!job.files.length && ` · ${job.files.length} ${job.files.length === 1 ? "file" : "files"}`}</small>
                    </div>
                    {run?.steerable && run.provider === job.input.provider && !job.files.length && !job.input.freshSession && !job.input.nativeSessionId &&
                      <Button variant="ghost" disabled={!!steeringId || composerLocked} onClick={() => steer(job)}>Steer now</Button>}
                    <IconButton label="Edit queued message" disabled={steeringId === job.id || composerLocked}
                      onClick={() => setQueueEdit({ threadId: current.id, job, prompt: job.input.prompt })}><Pencil size={14} /></IconButton>
                    <IconButton label="Remove queued message" disabled={steeringId === job.id || composerLocked}
                      onClick={() => updateQueue(current.id, (items) => items.filter(({ id }) => id !== job.id))}><X size={15} /></IconButton>
                  </li>;
                })}
              </ol>
            </section>}
            stopTurn={run ? stopTurn : undefined} submit={() => send()} onManageSkills={() => setSettingsOpen("skills")} />
        </div>}
      </main>
      <Suspense fallback={null}>
      {drawer && <Diff key={`${current.id}:${drawer}:${comparison ? "compare" : "changes"}`}
        changes={viewed?.changes ?? []} turnId={viewed?.id} threadId={current.id} variants={comparison}
        fileRequest={!comparison && diffFile?.turnId === drawer ? diffFile : undefined}
        width={panelDiffWidth} resize={(width) => { setManualDiff(true); setDiffWidth(width); }}
        displaySplit={(value) => { setWideDiff(value); setManualDiff(false); }}
        expanded={expandedDiff} toggleExpanded={() => setExpandedDiff((value) => !value)}
        initialScope={drawer === "thread" ? "thread" : "turn"} checkpoint={checkpoint}
        leafId={drawer === "thread" ? undefined : branchPreview?.view.turns.at(-1)?.id}
        initialLeft={viewed?.id} apply={branchLocked ? undefined : (id) => void changeBranch(id, "apply")}
        close={() => { setDrawer(null); setComparison(undefined); }} overlay={overlay} />}
      </Suspense>
    </div>
    <Suspense fallback={null}>
    {rerunTurn && <RerunDialog turn={rerunTurn} catalog={models} close={() => setRerunTurn(undefined)} submit={submitRerun} />}
    </Suspense>
    {paletteOpen && <CommandPalette close={closePalette} actions={[
      ...([
        { id: "new", label: "New thread", icon: Plus, keyHint: modifier + "N", run: () => void newThread() },
        { id: "open", label: "Open project", icon: FolderOpen, keyHint: modifier + "O", run: sidebarOpen },
        { id: "sidebar", label: "Toggle sidebar", icon: PanelLeftOpen, keyHint: modifier + (mac ? "⇧S" : "Shift+S"), run: toggleSidebar },
        { id: "settings", label: "Settings", icon: Settings2, keyHint: modifier + ",", run: sidebarSettings },
        ...(!noThread ? [
          { id: "model", label: "Choose model", icon: ChevronDown, keyHint: modifier + (mac ? "⇧M" : "Shift+M"), run: openModels },
          ...(canStartFreshSession ? [{
            id: "fresh-session",
            label: freshSessionArmed ? `Keep current ${providerName[quotaProvider]} session` : `New ${providerName[quotaProvider]} session`,
            detail: freshSessionArmed ? "Cancel fresh native session for next message" : "Start a fresh native session in this thread",
            icon: MessageSquarePlus,
            run: () => {
              setSessionTarget(current.id, quotaProvider, freshSessionArmed ? undefined : { mode: "fresh" });
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer-message-input")?.focus());
            },
          }] : []),
          ...(providerSessions.length > 1 ? providerSessions.filter((session) => !session.active).toReversed().map((session) => ({
            id: `session-${session.id}`,
            label: `Use ${providerName[quotaProvider]} session #${session.index}`,
            detail: session.label,
            icon: MessagesSquare,
            run: () => {
              setSessionTarget(current.id, quotaProvider, { mode: "session", id: session.id });
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer-message-input")?.focus());
            },
          })) : []),
          { id: "diff", label: drawer ? "Close changes" : "Show changes", icon: GitCompareArrows, keyHint: modifier + "D", run: toggleDiff },
          { id: "find", label: "Find in thread", icon: Search, keyHint: modifier + "F", run: () => setFindOpen(true) },
          { id: "rename", label: "Rename current thread", icon: Pencil, run: () => startRename(current) },
        ] : []),
      ] satisfies Omit<PaletteAction, "group">[]).map((item) => ({ ...item, group: "Commands" as const })),
      ...workspace.projects.map((entry) => ({ id: entry.id, group: "Projects" as const, icon: FolderGit2, label: entry.name, detail: entry.path, run: () => {
        const thread = workspace.threads.find(({ projectId }) => projectId === entry.id);
        if (thread) pick(thread);
        else void newThread(entry.id);
      } })),
      ...workspace.threads.toSorted((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)).map((thread) => ({
        id: thread.id, group: "Recent Threads" as const, icon: MessageSquare, label: thread.title,
        detail: workspace.projects.find(({ id }) => id === thread.projectId)?.name ?? "No project", run: () => pick(thread),
      })),
    ]} />}
    {renameTarget && <Dialog className="open-dialog" title="Rename thread" pending={renaming} close={() => setRenameTarget(undefined)}>
      <form onSubmit={(event) => { event.preventDefault(); void renameThread(); }}>
        <label htmlFor="thread-title">Thread name</label>
        <Input id="thread-title" value={renameValue} maxLength={120} autoFocus
          onChange={(event) => setRenameValue(event.target.value)} disabled={renaming} />
        {renameError && <p role="alert">{renameError}</p>}
        <div className="dialog-actions">
          <DialogClose disabled={renaming} render={<Button>Cancel</Button>} />
          <Button variant="primary" type="submit" loading={renaming} disabled={!renameValue.trim()}>Rename</Button>
        </div>
      </form>
    </Dialog>}
    {queueEdit && <Dialog className="open-dialog" title="Edit queued message" close={() => setQueueEdit(undefined)}>
      <form onSubmit={(event) => { event.preventDefault(); saveQueueEdit(); }}>
        <label htmlFor="queue-message">Queued message</label>
        <textarea id="queue-message" className="queued-edit" rows={5} maxLength={25_000} value={queueEdit.prompt}
          onChange={(event) => setQueueEdit({ ...queueEdit, prompt: event.target.value })} />
        <div className="dialog-actions"><DialogClose render={<Button>Cancel</Button>} />
          <Button type="submit" variant="primary" disabled={!queueEdit.prompt.trim() && !queueEdit.job.files.length}>Save</Button>
        </div>
      </form>
    </Dialog>}
    {confirmBranch && <Dialog className="open-dialog" title={confirmBranch.action === "rollback" ? "Roll back conversation" : "Delete variant"}
      close={() => setConfirmBranch(undefined)} pending={branchPending}>
      <h2>{confirmBranch.action === "rollback" ? "Roll back conversation" : "Delete variant"}</h2>
      <p>{confirmBranch.action === "rollback"
        ? "Restore the workspace to before this turn and delete this turn and its descendants."
        : "Permanently delete this variant and its descendants."}</p>
      <div className="dialog-actions">
        <Button disabled={branchPending} onClick={() => setConfirmBranch(undefined)}>Cancel</Button>
        <Button variant="primary" loading={branchPending} onClick={() => void changeBranch(confirmBranch.id, confirmBranch.action)}>
          {confirmBranch.action === "rollback" ? "Roll back and delete" : "Delete variant"}
        </Button>
      </div>
    </Dialog>}
    {projectToDelete && <Dialog className="open-dialog" title="Delete project"
      close={() => setProjectToDelete(undefined)} pending={deleting === projectToDelete.id}>
      <h2>Delete “{projectToDelete.name}”?</h2>
      <p>This permanently deletes the project and its threads from Baton. Your local repository and conversations saved by your coding assistants will be kept.</p>
      {deleteProjectError && <div className="dialog-error" role="alert">{deleteProjectError}</div>}
      <div className="dialog-actions">
        <DialogClose disabled={deleting !== null} render={<Button>Cancel</Button>} />
        <Button variant="danger" loading={deleting === projectToDelete.id} onClick={() => void deleteProject(projectToDelete)}>
          Delete project
        </Button>
      </div>
    </Dialog>}
    {dialog && <OpenProject close={() => setDialog(false)} onOpen={openProject} />}
    <Suspense fallback={null}>
    {settingsOpen && <Settings initialSection={settingsOpen} close={() => setSettingsOpen(false)} onChanged={refreshModels} modifier={modifier}
      projectId={projectId} onModelVisibilityChanged={(provider, hiddenModelIds) => {
        setModel((selection) => selection.provider === provider && hiddenModelIds.includes(selection.model)
          ? { provider, model: "" } : selection);
        refreshModels();
      }}
      permissionMode={permissionMode} permissionSaving={permissionSaving} onPermissionChanged={changePermission}
      queueMode={queueMode} onQueueModeChanged={setQueueMode}
      conversationWidth={conversationWidth ?? "standard"} onConversationWidthChanged={setConversationWidth}
      activeRuns={Object.keys(runs).length > 0} />}
    </Suspense>
  </div>;
}
