import { useCallback, useEffect, useRef, useState } from "react";
import type { PermissionMode } from "@baton/harness";
import { isTauri } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, FolderGit2, FolderOpen, GitBranch, GitCompareArrows, History, LoaderCircle, PanelLeftClose, PanelLeftOpen, Plus, Settings2, Trash2, X } from "lucide-react";
import { api, ApiError, streamTurn } from "./client.ts";
import { Composer, reasoningEffort, selectedModel, type ModelSelection } from "./Composer.tsx";
import { BatonMark, Conversation, type PendingTurn } from "./Conversation.tsx";
import { Diff, Stat, totals } from "./Diff.tsx";
import { Button, IconButton, Input, Tooltip } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { useCopy, useNotify } from "./components/ui/Feedback.tsx";
import { RerunDialog } from "./RerunDialog.tsx";
import { NativeSessions } from "./NativeSessions.tsx";
import { Settings } from "./Settings.tsx";
import { encodeImage, fileImageType, maxImageBytes, maxImages } from "./images.ts";
import { shellWord } from "./shell.ts";
import type { Catalog, Change, ConversationWidth, Interaction, NativeSyncResult, Opened, Project, Provider, QueueMode, Thread, ThreadView, Turn, TurnVariantSummary, Workspace, WorkspaceChange } from "./types.ts";
import { providerIds, providerName, updateCommand } from "./types.ts";

const empty: Workspace = { projects: [], threads: [] };
const lastThread = "baton.lastThread";
const lastProject = "baton.lastProject";
const noTurns: Turn[] = [];
const emptyThread: Thread = { id: "", projectId: "", title: "" };
const emptyProject: Project = { id: "", name: "", path: "", branch: "" };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const mac = /Mac/.test(navigator.platform);
const modifier = mac ? "⌘" : "Ctrl+";
const shortcut = (key: string) => <span className="tooltip-keys"><kbd>{mac ? "⌘" : "Ctrl"}</kbd><kbd>{key}</kbd></span>;
type RunningTurn = {
  turnId: string; provider: Provider; requests: Interaction[]; activity?: string; steerable?: boolean;
};
type ThreadRuns = Partial<Record<string, { pending: PendingTurn } | RunningTurn>>;
type OutgoingTurn = {
  id: string;
  text: string;
  files: File[];
  originalImages?: Turn["images"];
  input: {
    threadId: string;
    projectId: string;
    provider: Provider;
    prompt: string;
    model: string;
    modelLabel: string;
    permissionMode: PermissionMode;
    reasoning?: string;
    resumeCodexThread?: string;
    retryTurnId?: string;
    rerunOfTurnId?: string;
  };
};
type Queues = Partial<Record<string, OutgoingTurn[]>>;
const tooManyImages = (files: File[]) => files.length > maxImages || files.reduce((total, file) => total + file.size, 0) > maxImageBytes;
const imageLimit = "Attach up to 4 images, 5 MB in total.";

function routePrompt(text: string): { prompt: string; provider?: Provider } {
  const prefix = /^@(codex|agy|claude|deepseek)(?:\s+|$)/i.exec(text);
  if (!prefix) return { prompt: text };
  const name = prefix[1].toLowerCase() as "codex" | "agy" | "claude" | "deepseek";
  return { prompt: text.slice(prefix[0].length).trim(), provider: name === "agy" ? "antigravity" : name };
}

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

function Sidebar({ workspace, current, collapsed, overlay, toggle, pick, open, newThread, runs, deleting, deleteThread, openSettings }: {
  workspace: Workspace;
  current: Thread;
  collapsed: boolean;
  overlay: boolean;
  toggle: () => void;
  pick: (thread: Thread) => void;
  open: () => void;
  newThread: (projectId?: string) => void;
  runs: ThreadRuns;
  deleting: string | null;
  deleteThread: (thread: Thread) => void;
  openSettings: () => void;
}) {
  const [closedGroups, setClosedGroups] = useState<string[]>([]);
  useEffect(() => {
    setClosedGroups((groups) => groups.includes(current.projectId) ? groups.filter((id) => id !== current.projectId) : groups);
  }, [current.id, current.projectId]);
  return <nav className="sidebar" aria-label="Projects and threads" inert={collapsed}>
    <div className="brand-row" data-tauri-drag-region={overlay ? "deep" : undefined}>
      {!overlay && <div className="brand"><BatonMark /><strong>Baton</strong></div>}
      <IconButton label="Collapse sidebar" className="sidebar-toggle" onClick={toggle}><PanelLeftClose size={17} /></IconButton>
      <IconButton label="New thread" shortcut={shortcut("N")} onClick={() => newThread()}><Plus size={18} /></IconButton>
    </div>
    <div className="sidebar-start">
      <button className="sidebar-action" onClick={() => newThread()}><Plus size={17} /><span>New thread</span><kbd>{modifier}N</kbd></button>
      <button className="sidebar-action" onClick={open}><FolderOpen size={17} /><span>Open project</span><kbd>{modifier}O</kbd></button>
    </div>
    <div className="project-list">
      <div className="sidebar-heading">Projects</div>
      {workspace.projects.map((project) => {
        const threads = workspace.threads.filter((thread) => thread.projectId === project.id);
        const expanded = !closedGroups.includes(project.id);
        return <div className="project" key={project.id}>
          <div className="project-row">
            <Tooltip text={project.path}><button className="project-heading" type="button" aria-expanded={expanded} onClick={() =>
              setClosedGroups(expanded ? [...closedGroups, project.id] : closedGroups.filter((id) => id !== project.id))}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <FolderGit2 size={15} /><strong>{project.name}</strong>
            </button></Tooltip>
            <IconButton className="project-new" label={`New thread in ${project.name}`}
              tooltip="New thread in this project" onClick={() => newThread(project.id)}><Plus size={15} /></IconButton>
          </div>
          {expanded && <div className="thread-list">
            {threads.map((thread) => <div className="thread-row" key={thread.id}>
              <Tooltip text={thread.title}><button type="button" className="thread-button" onClick={() => pick(thread)}
                aria-current={current.id === thread.id ? "page" : undefined}>
                {thread.id in runs && <LoaderCircle className="spin" size={14} />}
                <span>{thread.title}</span>
              </button></Tooltip>
              {!(thread.id in runs) && <IconButton className="thread-delete"
                label={`Permanently delete “${thread.title}”`}
                tooltip="Delete this thread and linked Codex or Antigravity conversations"
                disabled={deleting !== null} onClick={() => deleteThread(thread)}>
                <Trash2 size={15} aria-hidden="true" />
              </IconButton>}
            </div>)}
          </div>}
        </div>;
      })}
    </div>
    <div className="sidebar-footer">
      <Tooltip text="Settings" shortcut={shortcut(",")}><button className="sidebar-action local-state" onClick={openSettings} aria-label="Open settings">
        <span className="local-dot" aria-hidden="true"></span><span>Local workspace</span><Settings2 size={16} />
      </button></Tooltip>
    </div>
  </nav>;
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [selected, setSelected] = useState("");
  const [records, setRecords] = useState<Record<string, Turn[]>>({});
  const [detachedRoots, setDetachedRoots] = useState<Record<string, TurnVariantSummary[]>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [imageDrafts, setImageDrafts] = useState<Record<string, File[]>>({});
  const [model, setModel] = useState<ModelSelection>({ provider: "codex", model: "" });
  const [permissionMode, setPermissionMode] = useState<PermissionMode | null>(null);
  const [queueMode, setQueueMode] = useState<QueueMode | null>(null);
  const [conversationWidth, setConversationWidth] = useState<ConversationWidth>();
  const [catalog, setCatalog] = useState<{ id: string; value: Catalog }>();
  const [modelRevision, setModelRevision] = useState(0);
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 720);
  const [drawer, setDrawer] = useState<string | null>(null);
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeThread, setNativeThread] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<string | null>(null);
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
  const current = workspace.threads.find(({ id }) => id === selected) ?? emptyThread;
  const project = workspace.projects.find(({ id }) => id === current.projectId) ?? emptyProject;
  const noThread = !project.id;
  const sendState = runs[current.id];
  const sending = !!sendState;
  const run = sendState && "turnId" in sendState ? sendState : undefined;
  const pending = sendState && "pending" in sendState ? sendState.pending : undefined;
  const queued = queues[current.id] ?? [];
  const steeringId = steeringIds[current.id];
  const deletingCurrent = deleting === current.id;
  const branchLocked = sending || queued.length > 0 || deletingCurrent || moving === current.id || branchPending;
  const branchPreview = preview?.threadId === current.id ? preview : undefined;
  const composerLocked = deletingCurrent || moving === current.id || !records[current.id] || !!branchPreview || branchPending;
  const draft = drafts[current.id] ?? "";
  const routedDraft = routePrompt(draft.trim());
  const draftImages = imageDrafts[current.id] ?? [];
  const setDraft = (value: string) => setDrafts((state) => ({ ...state, [current.id]: value }));
  const setSendError = (value: string) => setSendErrors((state) => ({ ...state, [current.id]: value }));
  const visibleError = error || sendErrors[current.id];
  const models = catalog?.id === project.id ? catalog.value : undefined;
  const turns = records[current.id] ?? noTurns;
  const displayedTurns = branchPreview?.view.turns ?? turns;
  const canSteerDraft = !!(run?.steerable && routedDraft.prompt && !draftImages.length
    && (!routedDraft.provider || routedDraft.provider === run.provider));
  const steerByDefault = queueMode === "steer" && canSteerDraft && (routedDraft.provider ?? model.provider) === run?.provider
    && (model.provider !== run.provider || !model.model || model.model === turns.at(-1)?.model);
  const queueing = sending || queued.length > 0;
  const latest = turns.findLast((turn) => turn.changes.length) ?? turns.at(-1);
  const viewed = drawer === "thread" ? latest : displayedTurns.find(({ id }) => id === drawer);
  const checkpoint = turns.findLast(({ afterCheckpoint }) => !!afterCheckpoint)?.afterCheckpoint;
  const statsKey = `${current.id}:${checkpoint ?? ""}`;
  const overlay = mac && isTauri();
  const refreshModels = useCallback(() => {
    setCatalog(undefined);
    setModelRevision((value) => value + 1);
  }, []);

  const refreshPermission = useCallback(async () => {
    const request = ++permissionRequest.current;
    try {
      const data = await api<{ permissionMode: PermissionMode }>("/permissions");
      if (permissionRequest.current === request) setPermissionMode(data.permissionMode);
    } catch {
      // The server checks the mode before each turn, including after a failed refresh.
    }
  }, []);

  useEffect(() => {
    void refreshPermission();
    window.addEventListener("focus", refreshPermission);
    window.addEventListener("baton:focus", refreshPermission);
    return () => {
      permissionRequest.current++;
      window.removeEventListener("focus", refreshPermission);
      window.removeEventListener("baton:focus", refreshPermission);
    };
  }, [refreshPermission]);

  useEffect(() => {
    let cancelled = false;
    void api<{ queueMode: QueueMode }>("/queue-mode").then(({ queueMode }) => {
      if (!cancelled) setQueueMode((previous) => previous ?? queueMode);
    }).catch(() => {});
    void api<{ conversationWidth: ConversationWidth }>("/conversation-width").then(({ conversationWidth }) => {
      if (!cancelled) setConversationWidth((previous) => previous ?? conversationWidth);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  function setThread(thread: Thread) {
    previewRequest.current++;
    setPreview(undefined);
    setComparison(undefined);
    selectedThread.current = thread.id;
    setSelected(thread.id);
    localStorage.setItem(lastThread, thread.id);
    if (thread.projectId) localStorage.setItem(lastProject, thread.projectId);
  }

  useEffect(() => {
    let cancelled = false;
    void api<Workspace>("").then((data) => {
      if (cancelled) return;
      setWorkspace(data);
      const id = localStorage.getItem(lastThread);
      const thread = data.threads.find((thread) => thread.id === id) ?? data.threads[0];
      if (thread) setThread(thread);
    }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    return () => { cancelled = true; };
  }, []);

  function rememberRoots(threadId: string, view: ThreadView) {
    setDetachedRoots((state) => ({ ...state, [threadId]: view.detachedRoots ?? [] }));
  }

  useEffect(() => {
    if (noThread || records[current.id]) return;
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
  }, [current.id, noThread, records]);

  useEffect(() => {
    if (noThread) return;
    let cancelled = false;
    void api<Change[]>(`/diff?threadId=${current.id}&statsOnly=1`).then((changes) => {
      if (!cancelled) setThreadStats(changes.length ? { key: statsKey, totals: totals(changes) } : undefined);
    }).catch(() => { if (!cancelled) setThreadStats(undefined); });
    return () => { cancelled = true; };
  }, [current.id, noThread, statsKey]);

  useEffect(() => {
    if (noThread || deletingCurrent || sending || branchPending) return;
    let cancelled = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function schedule(delay: number) {
      if (cancelled || document.visibilityState !== "visible" || pending) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (cancelled || document.visibilityState !== "visible" || inFlight.current.has(current.id)) return;
        pending = true;
        let retry = false;
        try {
          const result = await api<NativeSyncResult>(`/threads/${current.id}/sync-native`, {});
          if (!cancelled && !inFlight.current.has(current.id) && result.changed) {
            setRecords((state) => ({ ...state, [current.id]: result.turns }));
          }
        } catch (failure) {
          retry = failure instanceof ApiError && failure.code === "repository_busy";
          if (!retry && !cancelled && !inFlight.current.has(current.id)) setError(message(failure));
        } finally {
          pending = false;
          if (retry) schedule(1_000);
        }
      }, delay);
    }
    const check = () => schedule(250);
    window.addEventListener("focus", check);
    window.addEventListener("baton:focus", check);
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      window.removeEventListener("baton:focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [current.id, noThread, deletingCurrent, sending, branchPending]);

  useEffect(() => {
    if (noThread || sending || !records[current.id]?.some(({ status }) => status === "running")) return;
    let cancelled = false;
    const refresh = setTimeout(() => {
      void api<ThreadView>(`/threads/${current.id}`).then(({ turns: data }) => {
        if (!cancelled) setRecords((state) => ({ ...state, [current.id]: data }));
      }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    }, 1_000);
    return () => { cancelled = true; clearTimeout(refresh); };
  }, [current.id, noThread, records, sending]);

  useEffect(() => {
    if (noThread) return;
    let cancelled = false;
    void api<Catalog>(`/models?project=${project.id}`).then((value) => {
      if (cancelled) return;
      setCatalog({ id: project.id, value });
      setModel((selection) => {
        const other = providerIds.find((provider) => value[provider].enabled);
        return !value[selection.provider].enabled && other ? { provider: other, model: "" } : selection;
      });
    }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    return () => { cancelled = true; };
  }, [noThread, project.id, modelRevision]);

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
    setModel((value) => ({ provider: value.provider, model: "" }));
    setThread(result.thread);
    if (window.innerWidth < 720) setCollapsed(true);
  }

  async function openProject(folder?: string) {
    const result = await api<Opened>(folder ? "/projects" : "/scratch", folder ? { folder } : {});
    add(result);
    setError("");
    setDialog(false);
  }

  async function newThread(projectId?: string) {
    if (creatingThread.current) return;
    const preferred = localStorage.getItem(lastProject);
    const target = projectId ? workspace.projects.find(({ id }) => id === projectId)
      : noThread ? workspace.projects.find(({ id }) => id === preferred) ?? workspace.projects[0] : project;
    if (!target) { setDialog(true); return; }
    creatingThread.current = true;
    try {
      const thread = await api<Thread>("/threads", { projectId: target.id });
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

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey ||
        !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
        dialog || settingsOpen || nativeThread) return;
      switch (event.code) {
        case "KeyN": if (event.shiftKey) return; void newThread(); break;
        case "KeyO": if (event.shiftKey) return; setDialog(true); break;
        case "KeyS": if (!event.shiftKey) return; toggleSidebar(); break;
        case "Comma": if (event.shiftKey) return; setSettingsOpen(true); break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });

  async function deleteThread(thread: Thread) {
    if (deleting || inFlight.current.has(thread.id)) return;
    setDeleting(thread.id);
    setError("");
    try {
      const result = await api<WorkspaceChange>(`/threads/${thread.id}/delete`, {});
      showWorkspaceChange(result, workspace.projects.find(({ id }) => id === thread.projectId)?.path);
      setWorkspace((state) => ({ ...state, threads: state.threads.filter(({ id }) => id !== thread.id) }));
      setRecords(({ [thread.id]: removed, ...state }) => state);
      setDrafts(({ [thread.id]: removed, ...state }) => state);
      setImageDrafts(({ [thread.id]: removed, ...state }) => state);
      setSendErrors(({ [thread.id]: removed, ...state }) => state);
      updateQueue(thread.id, () => []);
      if (selectedThread.current === thread.id) {
        const remaining = workspace.threads.filter(({ id }) => id !== thread.id);
        const next = remaining.find(({ projectId }) => projectId === thread.projectId) ?? remaining[0] ?? emptyThread;
        pick(next);
      }
    } catch (failure) { setError(message(failure)); }
    finally { setDeleting(null); }
  }

  async function moveThread(projectId: string) {
    if (moving || inFlight.current.has(current.id) || queueRef.current[current.id]?.length || deletingCurrent || projectId === project.id) return;
    setMoving(current.id);
    setError("");
    try {
      const thread = await api<Thread>(`/threads/${current.id}/project`, { projectId });
      setWorkspace((state) => ({ ...state, threads: state.threads.map((entry) => entry.id === thread.id ? thread : entry) }));
      if (selectedThread.current === thread.id) {
        setThread(thread);
        setModel((value) => ({ provider: value.provider, model: "" }));
      }
    } catch (failure) { setError(message(failure)); }
    finally { setMoving(null); }
  }

  function addImages(files: File[]) {
    if (!files.length || composerLocked) return;
    const images = [...draftImages, ...files];
    if (files.some((file) => !fileImageType(file) || !file.size)) {
      setSendError("Choose non-empty PNG, JPEG, or WebP images.");
      return;
    }
    if (tooManyImages(images)) {
      setSendError(imageLimit);
      return;
    }
    setImageDrafts((state) => ({ ...state, [current.id]: images }));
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

  function send(retry?: { turn: Turn; nativeSessionId: string }) {
    const text = retry?.turn.prompt ?? draft.trim();
    const sentFiles = retry ? [] : draftImages;
    const hasImages = !!(retry ? retry.turn.images?.length : sentFiles.length);
    if (composerLocked || branchBusy.current || noThread || steering.current.has(current.id) || (!text && !hasImages)) return;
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
    if (tooManyImages(sentFiles)) {
      setSendError(imageLimit);
      return;
    }
    const { prompt, provider: routed } = retry ? { prompt: text, provider: "codex" as const } : routePrompt(text);
    const provider = routed ?? model.provider;
    if (models?.[provider].enabled === false) {
      setSendError("Enable this provider in Settings before sending a message.");
      return;
    }
    const selection: ModelSelection = retry ? { provider, model: retry.turn.model }
      : provider === model.provider ? model : { provider, model: "" };
    const chosen = retry ? undefined : selectedModel(models, selection);
    if (!prompt && !hasImages) return;
    const modelLabel = retry?.turn.modelLabel ?? chosen?.label ?? "Default model";
    const job: OutgoingTurn = {
      id: crypto.randomUUID(), text, files: sentFiles, originalImages: retry?.turn.images,
      input: {
        threadId: current.id, projectId: project.id, provider, prompt, model: chosen?.id ?? selection.model,
        modelLabel, permissionMode, reasoning: provider !== "antigravity" ? reasoningEffort(chosen, selection.reasoning) : undefined,
        resumeCodexThread: retry?.nativeSessionId, retryTurnId: retry?.turn.id,
      },
    };
    setModel(selection);
    setError("");
    setSendError("");
    if (!retry) {
      setDraft("");
      if (sentFiles.length) setImageDrafts(({ [current.id]: sent, ...state }) => state);
    }
    if (queueing) updateQueue(current.id, (items) => [...items, job]);
    else void runMessage(job);
  }

  function steer(job?: OutgoingTurn) {
    const threadId = current.id;
    const { prompt, provider } = job?.input ?? routedDraft;
    if (!run?.steerable || (provider && provider !== run.provider) || !prompt || (job?.files ?? draftImages).length
      || steering.current.has(threadId) || composerLocked) return;
    setSendError("");
    setSteeringIds((state) => ({ ...state, [threadId]: job?.id ?? "draft" }));
    const task = api(`/turns/${run.turnId}/steer`, { prompt }).then(() => {
      if (job) updateQueue(threadId, (items) => items.filter(({ id }) => id !== job.id));
      else setDrafts((state) => state[threadId] === draft ? { ...state, [threadId]: "" } : state);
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
      showWorkspaceChange(result, project.path);
    } catch (failure) { setSendError(message(failure)); }
    finally { branchBusy.current = false; setBranchPending(false); }
  }

  function submitRerun(selection: ModelSelection, modelLabel: string, prompt: string) {
    if (!rerunTurn || !permissionMode || branchLocked || branchBusy.current
      || inFlight.current.has(current.id) || queueRef.current[current.id]?.length) return;
    closePreview();
    setRerunTurn(undefined);
    void runMessage({
      id: crypto.randomUUID(), text: prompt, files: [], originalImages: rerunTurn.images,
      input: { threadId: current.id, projectId: project.id, provider: selection.provider, prompt,
        model: selection.model, modelLabel, reasoning: selection.reasoning, permissionMode, rerunOfTurnId: rerunTurn.id },
    });
  }

  async function runMessage(job: OutgoingTurn, fromQueue = false) {
    const { input, files, originalImages } = job;
    const { threadId, provider, model, modelLabel, prompt, retryTurnId } = input;
    const imagePreviews = files.map((file) => ({ name: file.name, src: URL.createObjectURL(file) }));
    const pending: PendingTurn = {
      id: `pending:${threadId}`, parentId: null, threadId, provider, model, modelLabel, prompt, images: originalImages, imagePreviews,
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
    try {
      await streamTurn({
        ...input, images: files.length ? await Promise.all(files.map(encodeImage)) : undefined,
      }, (event) => {
        switch (event.type) {
          case "history":
            update(() => event.turns);
            break;
          case "turn":
            turnId = event.turn.id;
            setRuns((state) => ({ ...state, [threadId]: { turnId: event.turn.id, provider, requests: [] } }));
            update((value) => [...value, event.turn]);
            break;
          case "text":
            updateTurn((turn) => ({ ...turn, answer: turn.answer + event.text }));
            break;
          case "reasoning":
            updateTurn((turn) => ({ ...turn, reasoning: (turn.reasoning ?? "") + event.text }));
            break;
          case "command":
            updateTurn((turn) => ({ ...turn, activities: updateCommand(turn.activities, event.activity) }));
            break;
          case "steerable":
            updateRun((active) => ({ ...active, steerable: event.enabled }));
            break;
          case "steer":
            updateTurn((turn) => ({ ...turn, steers: [...(turn.steers ?? []), event.message] }));
            break;
          case "activity":
            updateRun((active) => active.activity === event.label ? active : { ...active, activity: event.label });
            break;
          case "interaction":
          case "resolved":
            updateRun((active) => ({ ...active, requests: event.type === "interaction"
              ? [...active.requests, event.interaction] : active.requests.filter(({ requestId }) => requestId !== event.requestId) }));
            break;
          case "finished":
            if (event.view) {
              update(() => event.view!.turns);
              rememberRoots(threadId, event.view);
              showWorkspaceChange(event.view, workspace.projects.find(({ id }) => id === input.projectId)?.path);
            } else updateTurn(() => event.turn);
            if (input.rerunOfTurnId && event.turn.status !== "completed") {
              setSendErrors((state) => ({ ...state, [threadId]: event.turn.error ?? "Rerun did not complete." }));
            }
            completed = event.turn.status === "completed";
            if (completed && isTauri() && window.Notification.permission !== "denied") {
              new window.Notification("Baton", { body: "Your reply is ready." });
            }
            break;
        }
      });
      void api<Workspace>("").then(({ threads }) => {
        const updated = threads.find(({ id }) => id === threadId);
        if (updated) setWorkspace((state) => ({
          ...state, threads: state.threads.map((thread) => thread.id === updated.id ? updated : thread),
        }));
      }).catch(() => {});
    } catch (failure) {
      setSendErrors((state) => ({ ...state, [threadId]: message(failure) }));
      if (failure instanceof ApiError && failure.code === "permission_mode_changed") void refreshPermission();
      if (turnId) {
        try { const latest = await api<ThreadView>(`/threads/${threadId}`); update(() => latest.turns); rememberRoots(threadId, latest); }
        catch { /* Preserve the output already streamed when the local service is gone. */ }
      } else if (fromQueue) {
        updateQueue(threadId, (items) => [job, ...items]);
      } else if (!retryTurnId && !input.rerunOfTurnId) {
        setDrafts((state) => ({ ...state, [threadId]: [job.text, state[threadId]].filter(Boolean).join("\n\n") }));
        if (files.length) setImageDrafts((state) => ({
          ...state, [threadId]: [...files, ...(state[threadId] ?? [])],
        }));
      }
    } finally {
      await steering.current.get(threadId);
      const stopped = stopRequested.current.delete(threadId);
      inFlight.current.delete(threadId);
      setRuns(({ [threadId]: finished, ...state }) => state);
      for (const { src } of imagePreviews) URL.revokeObjectURL(src);
      if (completed && !stopped) startNext(threadId);
    }
  }

  return <div data-conversation-width={conversationWidth}
    className={`app ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "with-diff" : ""} ${overlay ? "mac-overlay" : ""}`}>
    {!collapsed && <button type="button" tabIndex={-1} className="sidebar-scrim" aria-label="Close sidebar" onClick={toggleSidebar} />}
    <Sidebar workspace={workspace} current={current} collapsed={collapsed} overlay={overlay} runs={runs} pick={pick}
      deleting={deleting} deleteThread={(thread) => void deleteThread(thread)}
      open={() => setDialog(true)} newThread={(id) => void newThread(id)} toggle={toggleSidebar}
      openSettings={() => setSettingsOpen(true)} />
    <main className="workspace" aria-label="Baton conversation">
      <header className="topbar" data-tauri-drag-region={overlay ? "deep" : undefined}>
        {collapsed && <div className="workspace-actions">
          <IconButton className="sidebar-restore" label="Expand sidebar" onClick={toggleSidebar}><PanelLeftOpen size={17} /></IconButton>
          <IconButton label="New thread" shortcut={shortcut("N")} onClick={() => void newThread()}><Plus size={18} /></IconButton>
        </div>}
        {!noThread && <div className="breadcrumbs">
          <FolderGit2 size={17} /><Tooltip text={project.path}><span className="repo-name">{project.name}</span></Tooltip>
          <ChevronRight size={14} className="breadcrumb-divider" /><h1>{current.title}</h1>
        </div>}
        {!noThread && <div className="top-actions">
          <Tooltip text={project.branch}><span className="branch"><GitBranch size={15} /> <span>{project.branch}</span></span></Tooltip>
          <IconButton label="Native sessions" disabled={sending || deletingCurrent}
            onClick={() => setNativeThread(current.id)}><History size={17} /></IconButton>
          <button type="button" className="changes-button" aria-label="Toggle changes" aria-expanded={!!drawer}
            onClick={() => { setComparison(undefined); setDrawer(drawer ? null : "thread"); }}>
            <GitCompareArrows size={16} /><span>Changes</span>{threadStats?.key === statsKey && <Stat {...threadStats.totals} />}
          </button>
        </div>}
      </header>
      {noThread ? <div className="conversation"><div className="empty-thread">
        <BatonMark />
        <h2>{workspace.projects.length ? "Start a conversation" : "Open a project to get started"}</h2>
        <Button onClick={() => workspace.projects.length ? void newThread() : setDialog(true)}>{workspace.projects.length ? "New thread" : "Open project"}</Button>
      </div></div> : <Conversation key={current.id} projectId={project.id} turns={displayedTurns} pending={pending} opening={!records[current.id]}
        selectedDiff={drawer === "thread" ? null : viewed?.id ?? null} interactions={run ?? null}
        retryCodex={branchLocked || branchPreview ? undefined : (turn, nativeSessionId) => send({ turn, nativeSessionId })}
        rerun={setRerunTurn} branchLocked={branchLocked}
        previewVariant={(id, applied) => void previewVariant(id, applied)}
        compareVariants={(turn) => { setDrawer(turn.id); setComparison(turn.variants); }}
        rollback={branchPreview ? undefined : (turn) => setConfirmBranch({ id: turn.id, action: "rollback" })}
        showDiff={(id) => { setComparison(undefined); setDrawer(viewed?.id === id ? null : id); }}
        respond={async (turnId, requestId, payload) => { await api(`/turns/${turnId}/respond`, { requestId, ...payload }); }} />}
      {visibleError && <div role="alert" className="error-banner">{visibleError}<IconButton label="Dismiss error"
        onClick={() => error ? setError("") : setSendError("")}><X size={15} /></IconButton></div>}
      {!branchPreview && !!detachedRoots[current.id]?.length && <div className="variant-preview" aria-label="Saved branches">
        <span>Saved branches</span>
        {detachedRoots[current.id].map((root) => <Button key={root.id} disabled={branchLocked}
          onClick={() => void previewVariant(root.id, false)}>{providerName[root.provider]} · {root.modelLabel}</Button>)}
      </div>}
      {branchPreview && <div className="variant-preview" role="status">
        <span>Previewing {branchPreview.target.modelLabel}. Apply to continue from this workspace checkpoint.</span>
        <Button onClick={closePreview}>Back to active branch</Button>
        <Button variant="primary" disabled={branchLocked || branchPreview.target.status !== "completed" || !branchPreview.target.afterCheckpoint}
          onClick={() => void changeBranch(branchPreview.target.id, "apply")}>Apply to workspace</Button>
        <Button disabled={branchLocked} onClick={() => setConfirmBranch({ id: branchPreview.target.id, action: "delete-variant" })}>Delete variant</Button>
      </div>}
      {!noThread && <Composer draft={draft} setDraft={setDraft} selection={model} setSelection={setModel} catalog={models}
        images={draftImages} addImages={addImages}
        removeImage={(index) => setImageDrafts((state) => ({
          ...state, [current.id]: (state[current.id] ?? []).filter((_, position) => position !== index),
        }))}
        permissionMode={permissionMode} routedProvider={routedDraft.provider}
        projectPicker={records[current.id]?.length === 0 ? {
          project, projects: workspace.projects, disabled: !!moving || sending || deletingCurrent || queued.length > 0,
          onChange: (id) => void moveThread(id),
        } : undefined}
        loadingModels={!models}
        queueing={queueing} queueBlocked={queueing && (queueMode === "off" || !queueMode)}
        locked={composerLocked} steering={!!steeringId} steerByDefault={steerByDefault}
        steerTurn={canSteerDraft ? () => steer() : undefined}
        queue={!!queued.length && <section className="message-queue" aria-label="Queued messages">
          <div className="queue-heading"><span>{queued.length} queued</span>
            {!sending && <Button variant="ghost" disabled={!permissionMode || composerLocked}
              onClick={() => startNext(current.id, permissionMode ?? undefined)}>Resume queue</Button>}
          </div>
          <ol>
            {queued.map((job) => <li key={job.id}>
              <div className="queued-message">
                <span title={job.input.prompt}>{job.input.prompt || job.files.map(({ name }) => name).join(", ")}</span>
                <small>{providerName[job.input.provider]} · {job.input.modelLabel}
                  {!!job.files.length && ` · ${job.files.length} ${job.files.length === 1 ? "image" : "images"}`}</small>
              </div>
              {run?.steerable && run.provider === job.input.provider && !job.files.length &&
                <Button variant="ghost" disabled={!!steeringId || composerLocked} onClick={() => steer(job)}>Steer now</Button>}
              <IconButton label="Remove queued message" disabled={steeringId === job.id || composerLocked}
                onClick={() => updateQueue(current.id, (items) => items.filter(({ id }) => id !== job.id))}><X size={15} /></IconButton>
            </li>)}
          </ol>
        </section>}
        stopTurn={run ? () => {
          stopRequested.current.add(current.id);
          void api(`/turns/${run.turnId}/stop`, {}).catch((failure) => setSendError(message(failure)));
        } : undefined} submit={() => send()} />}
    </main>
    {drawer && <Diff key={`${current.id}:${drawer}:${comparison ? "compare" : "changes"}`}
      changes={viewed?.changes ?? []} turnId={viewed?.id} threadId={current.id} variants={comparison}
      initialScope={drawer === "thread" ? "thread" : "turn"} checkpoint={checkpoint}
      leafId={drawer === "thread" ? undefined : branchPreview?.view.turns.at(-1)?.id}
      initialLeft={viewed?.id} apply={branchLocked ? undefined : (id) => void changeBranch(id, "apply")}
      close={() => { setDrawer(null); setComparison(undefined); }} overlay={overlay} />}
    {rerunTurn && <RerunDialog turn={rerunTurn} catalog={models} close={() => setRerunTurn(undefined)} submit={submitRerun} />}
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
    {dialog && <OpenProject close={() => setDialog(false)} onOpen={openProject} />}
    {nativeThread && <NativeSessions threadId={nativeThread} close={() => setNativeThread(null)} />}
    {settingsOpen && <Settings close={() => { setSettingsOpen(false); refreshModels(); }} onChanged={refreshModels} modifier={modifier}
      permissionMode={permissionMode} onPermissionChanged={(mode) => { permissionRequest.current++; setPermissionMode(mode); }}
      queueMode={queueMode} onQueueModeChanged={setQueueMode}
      conversationWidth={conversationWidth ?? "standard"} onConversationWidthChanged={setConversationWidth}
      activeRuns={Object.keys(runs).length > 0} />}
  </div>;
}
