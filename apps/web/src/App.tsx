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
import { NativeSessions } from "./NativeSessions.tsx";
import { Settings } from "./Settings.tsx";
import { exampleModels, exampleProject, exampleThreads, exampleTurns } from "./example.ts";
import { encodeImage, fileImageType, maxImageBytes, maxImages } from "./images.ts";
import type { Catalog, Interaction, NativeSyncResult, Opened, Provider, Thread, Turn, Workspace } from "./types.ts";
import { providerIds } from "./types.ts";

const empty: Workspace = { projects: [], threads: [] };
const lastThread = "baton.lastThread";
const lastProject = "baton.lastProject";
const noTurns: Turn[] = [];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const mac = /Mac/.test(navigator.platform);
const modifier = mac ? "⌘" : "Ctrl+";
const shortcut = (key: string) => <span className="tooltip-keys"><kbd>{mac ? "⌘" : "Ctrl"}</kbd><kbd>{key}</kbd></span>;
type ThreadRuns = Partial<Record<string, { pending: PendingTurn } | { turnId: string; requests: Interaction[]; activity?: string }>>;
const tooManyImages = (files: File[]) => files.length > maxImages || files.reduce((total, file) => total + file.size, 0) > maxImageBytes;
const imageLimit = "Attach up to 4 images, 5 MB in total.";

function routePrompt(text: string): { prompt: string; provider?: Provider } {
  const prefix = /^@(codex|agy|claude)(?:\s+|$)/i.exec(text);
  if (!prefix) return { prompt: text };
  const name = prefix[1].toLowerCase();
  return { prompt: text.slice(prefix[0].length).trim(), provider: name === "agy" ? "antigravity" : name === "claude" ? "claude" : "codex" };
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
      {[...workspace.projects, exampleProject].map((project) => {
        const threads = (project.id === "preview" ? exampleThreads : workspace.threads).filter((thread) => thread.projectId === project.id);
        const expanded = !closedGroups.includes(project.id);
        return <div className="project" key={project.id}>
          <div className="project-row">
            <Tooltip text={project.path || "Example project"}><button className="project-heading" type="button" aria-expanded={expanded} onClick={() =>
              setClosedGroups(expanded ? [...closedGroups, project.id] : closedGroups.filter((id) => id !== project.id))}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <FolderGit2 size={15} /><strong>{project.name}</strong>
              {project.id === "preview" && <span className="preview-label">Sample</span>}
            </button></Tooltip>
            {project.id !== "preview" && <IconButton className="project-new" label={`New thread in ${project.name}`}
              tooltip="New thread in this project" onClick={() => newThread(project.id)}><Plus size={15} /></IconButton>}
          </div>
          {expanded && <div className="thread-list">
            {threads.map((thread) => <div className="thread-row" key={thread.id}>
              <Tooltip text={thread.title}><button type="button" className="thread-button" onClick={() => pick(thread)}
                aria-current={current.id === thread.id ? "page" : undefined}>
                {thread.id in runs && <LoaderCircle className="spin" size={14} />}
                <span>{thread.title}</span>
              </button></Tooltip>
              {project.id !== "preview" && <IconButton className="thread-delete"
                label={`Permanently delete “${thread.title}”`}
                tooltip="Delete this thread and linked Codex or Antigravity conversations"
                disabled={deleting !== null || thread.id in runs} onClick={() => deleteThread(thread)}>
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
  const [selected, setSelected] = useState(exampleThreads[0].id);
  const [records, setRecords] = useState<Record<string, Turn[]>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [imageDrafts, setImageDrafts] = useState<Record<string, File[]>>({});
  const [model, setModel] = useState<ModelSelection>({ provider: "codex", model: "" });
  const [permissionMode, setPermissionMode] = useState<PermissionMode | null>(null);
  const [catalog, setCatalog] = useState<{ id: string; value: Catalog }>();
  const [modelRevision, setModelRevision] = useState(0);
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 720);
  const [drawer, setDrawer] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeThread, setNativeThread] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [runs, setRuns] = useState<ThreadRuns>({});
  const inFlight = useRef(new Set<string>());
  const creatingThread = useRef(false);
  const selectedThread = useRef(selected);
  const permissionRequest = useRef(0);
  const current = [...workspace.threads, ...exampleThreads].find(({ id }) => id === selected) ?? exampleThreads[0];
  const project = workspace.projects.find(({ id }) => id === current.projectId) ?? exampleProject;
  const preview = project.id === "preview";
  const sendState = runs[current.id];
  const sending = !!sendState;
  const run = sendState && "turnId" in sendState ? sendState : undefined;
  const pending = sendState && "pending" in sendState ? sendState.pending : undefined;
  const deletingCurrent = deleting === current.id;
  const composerLocked = deletingCurrent || moving === current.id || (!preview && !records[current.id]);
  const draft = drafts[current.id] ?? "";
  const draftImages = imageDrafts[current.id] ?? [];
  const setDraft = (value: string) => setDrafts((state) => ({ ...state, [current.id]: value }));
  const setSendError = (value: string) => setSendErrors((state) => ({ ...state, [current.id]: value }));
  const visibleError = error || sendErrors[current.id];
  const models = preview ? exampleModels : catalog?.id === project.id ? catalog.value : undefined;
  const turns = preview ? exampleTurns[current.id] : records[current.id] ?? noTurns;
  const latest = turns.findLast((turn) => turn.changes.length) ?? turns.at(-1);
  const viewed = drawer === "latest" ? latest : turns.find(({ id }) => id === drawer);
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

  function setThread(thread: Thread) {
    selectedThread.current = thread.id;
    setSelected(thread.id);
    localStorage.setItem(lastThread, thread.id);
    if (thread.projectId !== exampleProject.id) localStorage.setItem(lastProject, thread.projectId);
  }

  useEffect(() => {
    let cancelled = false;
    void api<Workspace>("").then((data) => {
      if (cancelled) return;
      setWorkspace(data);
      const id = localStorage.getItem(lastThread);
      const thread = [...data.threads, ...exampleThreads].find((thread) => thread.id === id) ?? data.threads[0];
      if (thread) setThread(thread);
    }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (preview || records[current.id]) return;
    let cancelled = false;
    void api<Turn[]>(`/threads/${current.id}`).then((data) => {
      if (!cancelled) setRecords((state) => state[current.id] ? state : { ...state, [current.id]: data });
    }).catch((failure) => {
      if (!cancelled) setError(message(failure));
    });
    return () => { cancelled = true; };
  }, [current.id, preview, records]);

  useEffect(() => {
    if (preview || deletingCurrent || sending) return;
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
  }, [current.id, preview, deletingCurrent, sending]);

  useEffect(() => {
    if (preview || sending || !records[current.id]?.some(({ status }) => status === "running")) return;
    let cancelled = false;
    const refresh = setTimeout(() => {
      void api<Turn[]>(`/threads/${current.id}`).then((data) => {
        if (!cancelled) setRecords((state) => ({ ...state, [current.id]: data }));
      }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    }, 1_000);
    return () => { cancelled = true; clearTimeout(refresh); };
  }, [current.id, preview, records, sending]);

  useEffect(() => {
    if (preview) return;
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
  }, [preview, project.id, modelRevision]);

  function pick(thread: Thread) {
    setError("");
    setDrawer((value) => value ? "latest" : null);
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
      : preview ? workspace.projects.find(({ id }) => id === preferred) ?? workspace.projects[0] : project;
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
      await api(`/threads/${thread.id}/delete`, {});
      setWorkspace((state) => ({ ...state, threads: state.threads.filter(({ id }) => id !== thread.id) }));
      setRecords(({ [thread.id]: removed, ...state }) => state);
      setDrafts(({ [thread.id]: removed, ...state }) => state);
      setImageDrafts(({ [thread.id]: removed, ...state }) => state);
      setSendErrors(({ [thread.id]: removed, ...state }) => state);
      if (selectedThread.current === thread.id) {
        const remaining = workspace.threads.filter(({ id }) => id !== thread.id);
        const next = remaining.find(({ projectId }) => projectId === thread.projectId) ?? remaining[0] ?? exampleThreads[0];
        pick(next);
      }
    } catch (failure) { setError(message(failure)); }
    finally { setDeleting(null); }
  }

  async function moveThread(projectId: string) {
    if (moving || inFlight.current.has(current.id) || deletingCurrent || projectId === project.id) return;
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

  async function send(retry?: { turn: Turn; nativeSessionId: string }) {
    const text = retry?.turn.prompt ?? draft.trim();
    const sentFiles = retry ? [] : draftImages;
    const hasImages = !!(retry ? retry.turn.images?.length : sentFiles.length);
    if (inFlight.current.has(current.id) || deletingCurrent || moving === current.id || (!text && !hasImages)) return;
    if (preview) { setDialog(true); return; }
    if (!records[current.id]) return;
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
    const imagePreviews = sentFiles.map((file) => ({ name: file.name, src: URL.createObjectURL(file) }));
    const modelLabel = retry?.turn.modelLabel ?? chosen?.label ?? "Default model";
    const pending: PendingTurn = {
      id: `pending:${current.id}`, parentId: turns.at(-1)?.id ?? null, threadId: current.id, provider,
      model: chosen?.id ?? selection.model, modelLabel, prompt, images: retry?.turn.images, imagePreviews,
      answer: "", activities: [], changes: [], status: "running", error: null, createdAt: Date.now(), completedAt: null,
    };
    inFlight.current.add(current.id);
    setModel(selection);
    setRuns((state) => ({ ...state, [current.id]: { pending } }));
    setError("");
    setSendError("");
    if (!retry) {
      setDraft("");
      if (sentFiles.length) setImageDrafts(({ [current.id]: sent, ...state }) => state);
    }
    let turnId = "";
    const update = (produce: (turns: Turn[]) => Turn[]) =>
      setRecords((state) => ({ ...state, [current.id]: produce(state[current.id] ?? []) }));
    try {
      await streamTurn({
        threadId: current.id, projectId: project.id, provider, prompt, model: pending.model,
        modelLabel, permissionMode,
        reasoning: provider !== "antigravity" ? reasoningEffort(chosen, selection.reasoning) : undefined,
        resumeCodexThread: retry?.nativeSessionId,
        retryTurnId: retry?.turn.id,
        images: sentFiles.length ? await Promise.all(sentFiles.map(encodeImage)) : undefined,
      }, (event) => {
        switch (event.type) {
          case "history":
            update(() => event.turns);
            break;
          case "turn":
            turnId = event.turn.id;
            setRuns((state) => ({ ...state, [current.id]: { turnId: event.turn.id, requests: [] } }));
            update((value) => [...value, event.turn]);
            break;
          case "text":
            update((value) => value.map((turn) => turn.id === turnId ? { ...turn, answer: turn.answer + event.text } : turn));
            break;
          case "activity":
            setRuns((state) => {
              const active = state[current.id];
              return active && "turnId" in active && active.turnId === turnId && active.activity !== event.label
                ? { ...state, [current.id]: { ...active, activity: event.label } } : state;
            });
            break;
          case "interaction":
          case "resolved":
            setRuns((state) => {
              const active = state[current.id];
              if (!active || !("turnId" in active)) return state;
              const requests = event.type === "interaction" ? [...active.requests, event.interaction]
                : active.requests.filter(({ requestId }) => requestId !== event.requestId);
              return { ...state, [current.id]: { ...active, requests } };
            });
            break;
          case "finished":
            update((value) => value.map((turn) => turn.id === turnId ? event.turn : turn));
            if (event.turn.status === "completed" && isTauri() && window.Notification.permission !== "denied") {
              new window.Notification("Baton", { body: "Your reply is ready." });
            }
            break;
        }
      });
      const updated = (await api<Workspace>("")).threads.find(({ id }) => id === current.id);
      if (updated) setWorkspace((state) => ({
        ...state, threads: state.threads.map((thread) => thread.id === updated.id ? updated : thread),
      }));
    } catch (failure) {
      setSendError(message(failure));
      if (failure instanceof ApiError && failure.code === "permission_mode_changed") void refreshPermission();
      if (turnId) {
        try { const latest = await api<Turn[]>(`/threads/${current.id}`); update(() => latest); }
        catch { /* Preserve the output already streamed when the local service is gone. */ }
      } else if (!retry) {
        setDrafts((state) => ({ ...state, [current.id]: [text, state[current.id]].filter(Boolean).join("\n\n") }));
        if (sentFiles.length) setImageDrafts((state) => ({
          ...state, [current.id]: [...sentFiles, ...(state[current.id] ?? [])],
        }));
      }
    } finally {
      inFlight.current.delete(current.id);
      setRuns(({ [current.id]: finished, ...state }) => state);
      for (const { src } of imagePreviews) URL.revokeObjectURL(src);
    }
  }

  return <div className={`app ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "with-diff" : ""} ${overlay ? "mac-overlay" : ""}`}>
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
        <div className="breadcrumbs">
          <FolderGit2 size={17} /><Tooltip text={project.path || "Example project"}><span className="repo-name">{project.name}</span></Tooltip>
          <ChevronRight size={14} className="breadcrumb-divider" /><h1>{current.title}</h1>
        </div>
        <div className="top-actions">
          <Tooltip text={project.branch}><span className="branch"><GitBranch size={15} /> <span>{project.branch}</span></span></Tooltip>
          {!preview && <IconButton label="Native sessions" disabled={sending || deletingCurrent}
            onClick={() => setNativeThread(current.id)}><History size={17} /></IconButton>}
          <button type="button" className="changes-button" aria-label="Toggle changes" aria-expanded={!!drawer}
            onClick={() => setDrawer(drawer ? null : "latest")}>
            <GitCompareArrows size={16} /><span>Changes</span>{!!latest?.changes.length && <Stat {...totals(latest.changes)} />}
          </button>
        </div>
      </header>
      <Conversation key={current.id} turns={turns} pending={pending} preview={preview} opening={!preview && !records[current.id]}
        selectedDiff={drawer ? viewed?.id ?? null : null} interactions={run ?? null}
        retryCodex={sending || deletingCurrent ? undefined : (turn, nativeSessionId) => void send({ turn, nativeSessionId })}
        showDiff={(id) => setDrawer(viewed?.id === id ? null : id)}
        respond={async (turnId, requestId, payload) => { await api(`/turns/${turnId}/respond`, { requestId, ...payload }); }} />
      {visibleError && <div role="alert" className="error-banner">{visibleError}<IconButton label="Dismiss error"
        onClick={() => error ? setError("") : setSendError("")}><X size={15} /></IconButton></div>}
      <Composer draft={draft} setDraft={setDraft} selection={model} setSelection={setModel} catalog={models}
        images={draftImages} addImages={addImages}
        removeImage={(index) => setImageDrafts((state) => ({
          ...state, [current.id]: (state[current.id] ?? []).filter((_, position) => position !== index),
        }))}
        permissionMode={permissionMode} routedProvider={routePrompt(draft.trimStart()).provider}
        projectPicker={!preview && records[current.id]?.length === 0 ? {
          project, projects: workspace.projects, disabled: !!moving || sending || deletingCurrent,
          onChange: (id) => void moveThread(id),
        } : undefined}
        loadingModels={!preview && !models}
        sending={sending} locked={composerLocked}
        stopTurn={run ? () => {
          void api(`/turns/${run.turnId}/stop`, {}).catch((failure) => setSendError(message(failure)));
        } : undefined} preview={preview} submit={() => void send()} />
    </main>
    {drawer && <Diff key={viewed?.id ?? current.id} changes={viewed?.changes ?? []} close={() => setDrawer(null)} overlay={overlay} />}
    {dialog && <OpenProject close={() => setDialog(false)} onOpen={openProject} />}
    {nativeThread && <NativeSessions threadId={nativeThread} close={() => setNativeThread(null)} />}
    {settingsOpen && <Settings close={() => { setSettingsOpen(false); refreshModels(); }} onChanged={refreshModels} modifier={modifier}
      permissionMode={permissionMode} onPermissionChanged={(mode) => { permissionRequest.current++; setPermissionMode(mode); }} />}
  </div>;
}
