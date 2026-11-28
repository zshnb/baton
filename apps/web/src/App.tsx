import { useCallback, useEffect, useRef, useState } from "react";
import type { PermissionMode } from "@baton/harness";
import { isTauri } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, FolderGit2, FolderOpen, GitBranch, GitCompareArrows, History, LoaderCircle, PanelLeftClose, PanelLeftOpen, Plus, Settings2, Trash2, X } from "lucide-react";
import { api, streamTurn } from "./client.ts";
import { Composer, selectedModel, type ModelSelection } from "./Composer.tsx";
import { BatonMark, Conversation } from "./Conversation.tsx";
import { Diff, Stat, totals } from "./Diff.tsx";
import { useModal } from "./dialog.ts";
import { NativeSessions } from "./NativeSessions.tsx";
import { Settings } from "./Settings.tsx";
import { exampleModels, exampleProject, exampleThreads, exampleTurns } from "./example.ts";
import type { Catalog, Interaction, NativeSyncResult, Opened, Thread, Turn, Workspace } from "./types.ts";

const empty: Workspace = { projects: [], threads: [] };
const lastThread = "baton.lastThread";
const lastProject = "baton.lastProject";
const noTurns: Turn[] = [];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const mac = /Mac/.test(navigator.platform);
const modifier = mac ? "⌘" : "Ctrl+";

function OpenProject({ close, onOpen }: { close: () => void; onOpen: (folder?: string) => Promise<void> }) {
  const desktop = isTauri();
  const [folder, setFolder] = useState("");
  const [pending, setPending] = useState<"open" | "pick">();
  const dialog = useModal(close, !!pending);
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

  return <dialog className="open-dialog" aria-labelledby="open-title" {...dialog}>
    <div className="dialog-header">
      <h2 id="open-title">Open a project</h2>
      <button type="button" className="icon-button" aria-label="Close dialog" onClick={() => dialog.ref.current?.close()} disabled={!!pending}><X size={18} /></button>
    </div>
    <p>{desktop ? "Choose a local Git repository." : "Enter the path to a local Git repository."}</p>
    <form onSubmit={(event) => { event.preventDefault(); if (path && !pending) void open(path); }}>
      {desktop ? <>
        <label htmlFor="project-folder">Project folder</label>
        <button type="button" id="project-folder" className="folder-picker" autoFocus disabled={!!pending}
          title={folder || undefined} onClick={() => void chooseFolder()}>
          <FolderOpen size={17} /><span>{folder || "Choose a folder…"}</span>
          {folder ? <strong>Change</strong> : <ChevronRight size={15} />}
        </button>
      </> : <>
        <label htmlFor="project-folder">Repository path</label>
        <input id="project-folder" autoFocus placeholder="/Users/you/projects/my-app" value={folder}
          maxLength={4_000} onChange={(event) => setFolder(event.target.value)} disabled={!!pending} />
      </>}
      {error && <div className="dialog-error" role="alert">{error}</div>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => void open()} disabled={!!pending}>Create scratch repo</button>
        <button className="button primary" disabled={!path || !!pending}>{pending === "open" && <LoaderCircle className="spin" size={14} />} Open project</button>
      </div>
    </form>
  </dialog>;
}

function Sidebar({ workspace, current, collapsed, overlay, toggle, pick, open, newThread, sending, deleting, deleteThread, openSettings }: {
  workspace: Workspace;
  current: Thread;
  collapsed: boolean;
  overlay: boolean;
  toggle: () => void;
  pick: (thread: Thread) => void;
  open: () => void;
  newThread: (projectId?: string) => void;
  sending: string | null;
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
      <button className="icon-button sidebar-toggle" aria-label="Collapse sidebar"
        title="Collapse sidebar" onClick={toggle}><PanelLeftClose size={17} /></button>
      <button className="icon-button" aria-label="New thread"
        title="New thread" onClick={() => newThread()}><Plus size={18} /></button>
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
            <button className="project-heading" type="button" aria-expanded={expanded} title={project.path || "Example project"} onClick={() =>
              setClosedGroups(expanded ? [...closedGroups, project.id] : closedGroups.filter((id) => id !== project.id))}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <FolderGit2 size={15} /><strong>{project.name}</strong>
              {project.id === "preview" && <span className="preview-label">Sample</span>}
            </button>
            {project.id !== "preview" && <button type="button" className="icon-button project-new"
              aria-label={`New thread in ${project.name}`} title="New thread in this project"
              onClick={() => newThread(project.id)}><Plus size={15} /></button>}
          </div>
          {expanded && <div className="thread-list">
            {threads.map((thread) => <div className="thread-row" key={thread.id}>
              <button type="button" className="thread-button" onClick={() => pick(thread)}
                aria-current={current.id === thread.id ? "page" : undefined} title={thread.title}>
                {sending === thread.id && <LoaderCircle className="spin" size={14} />}
                <span>{thread.title}</span>
              </button>
              {project.id !== "preview" && <button type="button" className="icon-button thread-delete"
                aria-label={`Permanently delete “${thread.title}” and its linked native conversations`}
                title="Permanently delete this thread and its linked native conversations"
                disabled={deleting !== null || sending === thread.id} onClick={() => deleteThread(thread)}>
                <Trash2 size={15} aria-hidden="true" />
              </button>}
            </div>)}
          </div>}
        </div>;
      })}
    </div>
    <div className="sidebar-footer">
      <button className="sidebar-action local-state" onClick={openSettings} title="Settings" aria-label="Open settings">
        <span className="local-dot" aria-hidden="true"></span><span>Local workspace</span><Settings2 size={16} />
      </button>
    </div>
  </nav>;
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [selected, setSelected] = useState(exampleThreads[0].id);
  const [records, setRecords] = useState<Record<string, Turn[]>>({});
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState<ModelSelection>({ provider: "codex", model: "" });
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto");
  const [catalog, setCatalog] = useState<{ id: string; value: Catalog }>();
  const [modelRevision, setModelRevision] = useState(0);
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 720);
  const [drawer, setDrawer] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeThread, setNativeThread] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [run, setRun] = useState<{ threadId: string; turnId: string; requests: Interaction[] } | null>(null);
  const inFlight = useRef(false);
  const creatingThread = useRef(false);
  const selectedThread = useRef(selected);
  const current = [...workspace.threads, ...exampleThreads].find(({ id }) => id === selected) ?? exampleThreads[0];
  const project = workspace.projects.find(({ id }) => id === current.projectId) ?? exampleProject;
  const preview = project.id === "preview";
  const models = preview ? exampleModels : catalog?.id === project.id ? catalog.value : undefined;
  const turns = preview ? exampleTurns[current.id] : records[current.id] ?? noTurns;
  const latest = turns.findLast((turn) => turn.changes.length) ?? turns.at(-1);
  const viewed = drawer === "latest" ? latest : turns.find(({ id }) => id === drawer);
  const overlay = mac && isTauri();
  const refreshModels = useCallback(() => {
    setCatalog(undefined);
    setModelRevision((value) => value + 1);
  }, []);

  function setThread(thread: Thread) {
    if (selectedThread.current !== thread.id) setPermissionMode("auto");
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
    if (preview || deleting === current.id) return;
    let cancelled = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function check() {
      if (document.visibilityState !== "visible" || inFlight.current || pending) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (inFlight.current || cancelled) return;
        pending = true;
        try {
          const result = await api<NativeSyncResult>(`/threads/${current.id}/sync-native`, {});
          if (!cancelled && !inFlight.current && result.changed) {
            setRecords((state) => ({ ...state, [current.id]: result.turns }));
          }
        } catch (failure) {
          if (!cancelled && !inFlight.current) setError(message(failure));
        } finally { pending = false; }
      }, 250);
    }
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
  }, [current.id, preview, deleting]);

  useEffect(() => {
    if (preview || sending === current.id || !records[current.id]?.some(({ status }) => status === "running")) return;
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
        const other = selection.provider === "codex" ? "antigravity" : "codex";
        return !value[selection.provider].enabled && value[other].enabled ? { provider: other, model: "" } : selection;
      });
    }).catch((failure) => { if (!cancelled) setError(message(failure)); });
    return () => { cancelled = true; };
  }, [preview, project.id, modelRevision]);

  function pick(thread: Thread) {
    setError("");
    setDrawer((value) => value ? "latest" : null);
    if (thread.id !== selectedThread.current) setDraft("");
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
      setDraft("");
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
    if (deleting || sending === thread.id) return;
    setDeleting(thread.id);
    setError("");
    try {
      await api(`/threads/${thread.id}/delete`, {});
      setWorkspace((state) => ({ ...state, threads: state.threads.filter(({ id }) => id !== thread.id) }));
      setRecords(({ [thread.id]: removed, ...state }) => state);
      if (selectedThread.current === thread.id) {
        const remaining = workspace.threads.filter(({ id }) => id !== thread.id);
        const next = remaining.find(({ projectId }) => projectId === thread.projectId) ?? remaining[0] ?? exampleThreads[0];
        pick(next);
      }
    } catch (failure) { setError(message(failure)); }
    finally { setDeleting(null); }
  }

  async function moveThread(projectId: string) {
    if (moving || sending === current.id || deleting === current.id || projectId === project.id) return;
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

  async function send(retry?: { turn: Turn; nativeSessionId: string }) {
    const text = retry?.turn.prompt ?? draft.trim();
    if (inFlight.current || deleting === current.id || moving === current.id || !text) return;
    if (preview) { setDialog(true); return; }
    if (!records[current.id]) return;
    const prefix = retry ? null : /^@(codex|agy)\s+/i.exec(text);
    const provider = retry ? "codex" : prefix ? prefix[1].toLowerCase() === "codex" ? "codex" : "antigravity" : model.provider;
    if (models?.[provider].enabled === false) {
      setError("Enable this provider in Settings before sending a message.");
      return;
    }
    const selection: ModelSelection = retry ? { provider, model: retry.turn.model }
      : provider === model.provider ? model : { provider, model: "" };
    const chosen = retry ? undefined : selectedModel(models, selection);
    const prompt = prefix ? text.slice(prefix[0].length).trim() : text;
    if (!prompt) return;
    inFlight.current = true;
    setModel(selection);
    setSending(current.id);
    setError("");
    if (!retry) setDraft("");
    let turnId = "";
    const update = (produce: (turns: Turn[]) => Turn[]) =>
      setRecords((state) => ({ ...state, [current.id]: produce(state[current.id] ?? []) }));
    try {
      await streamTurn({
        threadId: current.id, projectId: project.id, provider, prompt, model: chosen?.id ?? selection.model,
        modelLabel: retry?.turn.modelLabel ?? chosen?.label ?? "Default model", reasoning: selection.reasoning, permissionMode,
        resumeCodexThread: retry?.nativeSessionId,
      }, (event) => {
        switch (event.type) {
          case "history":
            update(() => event.turns);
            break;
          case "turn":
            turnId = event.turn.id;
            setRun({ threadId: current.id, turnId, requests: [] });
            update((value) => [...value, event.turn]);
            break;
          case "text":
            update((value) => value.map((turn) => turn.id === turnId ? { ...turn, answer: turn.answer + event.text } : turn));
            break;
          case "interaction":
            setRun((value) => value && { ...value, requests: [...value.requests, event.interaction] });
            break;
          case "resolved":
            setRun((value) => value && { ...value, requests: value.requests.filter(({ requestId }) => requestId !== event.requestId) });
            break;
          case "finished":
            update((value) => value.map((turn) => turn.id === turnId ? event.turn : turn));
            break;
        }
      });
      const updated = (await api<Workspace>("")).threads.find(({ id }) => id === current.id);
      if (updated) setWorkspace((state) => ({
        ...state, threads: state.threads.map((thread) => thread.id === updated.id ? updated : thread),
      }));
    } catch (failure) {
      setError(message(failure));
      if (turnId) {
        try { const latest = await api<Turn[]>(`/threads/${current.id}`); update(() => latest); }
        catch { /* Preserve the output already streamed when the local service is gone. */ }
      } else if (!retry) setDraft((value) => value || prompt);
    } finally {
      inFlight.current = false;
      setSending(null);
      setRun(null);
    }
  }

  return <div className={`app ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "with-diff" : ""} ${overlay ? "mac-overlay" : ""}`}>
    {!collapsed && <button type="button" tabIndex={-1} className="sidebar-scrim" aria-label="Close sidebar" onClick={toggleSidebar} />}
    <Sidebar workspace={workspace} current={current} collapsed={collapsed} overlay={overlay} sending={sending} pick={pick}
      deleting={deleting} deleteThread={(thread) => void deleteThread(thread)}
      open={() => setDialog(true)} newThread={(id) => void newThread(id)} toggle={toggleSidebar}
      openSettings={() => setSettingsOpen(true)} />
    <main className="workspace" aria-label="Baton conversation">
      <header className="topbar" data-tauri-drag-region={overlay ? "deep" : undefined}>
        {collapsed && <div className="workspace-actions">
          <button type="button" className="icon-button sidebar-restore" aria-label="Expand sidebar" title="Expand sidebar" onClick={toggleSidebar}><PanelLeftOpen size={17} /></button>
          <button type="button" className="icon-button" aria-label="New thread" title="New thread" onClick={() => void newThread()}><Plus size={18} /></button>
        </div>}
        <div className="breadcrumbs">
          <FolderGit2 size={17} /><span className="repo-name" title={project.path || "Example project"}>{project.name}</span>
          <ChevronRight size={14} className="breadcrumb-divider" /><h1>{current.title}</h1>
        </div>
        <div className="top-actions">
          <span className="branch" title={project.branch}><GitBranch size={15} /> <span>{project.branch}</span></span>
          {!preview && <button type="button" className="icon-button" aria-label="Native sessions" title="Native sessions"
            disabled={sending === current.id || deleting === current.id} onClick={() => setNativeThread(current.id)}><History size={17} /></button>}
          <button type="button" className="changes-button" aria-label="Toggle changes" aria-expanded={!!drawer}
            onClick={() => setDrawer(drawer ? null : "latest")}>
            <GitCompareArrows size={16} /><span>Changes</span>{!!latest?.changes.length && <Stat {...totals(latest.changes)} />}
          </button>
        </div>
      </header>
      <Conversation key={current.id} turns={turns} preview={preview} opening={!preview && !records[current.id]}
        selectedDiff={drawer ? viewed?.id ?? null : null} interactions={run?.threadId === current.id ? run : null}
        retryCodex={sending || deleting === current.id ? undefined : (turn, nativeSessionId) => void send({ turn, nativeSessionId })}
        showDiff={(id) => setDrawer(viewed?.id === id ? null : id)}
        respond={async (turnId, requestId, payload) => { await api(`/turns/${turnId}/respond`, { requestId, ...payload }); }} />
      {error && <div role="alert" className="error-banner">{error}<button className="icon-button" aria-label="Dismiss error" onClick={() => setError("")}><X size={15} /></button></div>}
      <Composer draft={draft} setDraft={setDraft} selection={model} setSelection={setModel} catalog={models}
        permissionMode={permissionMode} setPermissionMode={setPermissionMode}
        projectPicker={!preview && records[current.id]?.length === 0 ? {
          project, projects: workspace.projects, disabled: !!moving || sending === current.id || deleting === current.id,
          onChange: (id) => void moveThread(id),
        } : undefined}
        loadingModels={!preview && !models}
        sending={!!sending || deleting === current.id || moving === current.id || (!preview && !records[current.id])}
        stopTurn={run?.threadId === current.id ? () => {
          void api(`/turns/${run.turnId}/stop`, {}).catch((failure) => setError(message(failure)));
        } : undefined} preview={preview} submit={() => void send()} />
    </main>
    {drawer && <Diff key={viewed?.id ?? current.id} changes={viewed?.changes ?? []} close={() => setDrawer(null)} overlay={overlay} />}
    {dialog && <OpenProject close={() => setDialog(false)} onOpen={openProject} />}
    {nativeThread && <NativeSessions threadId={nativeThread} close={() => setNativeThread(null)} />}
    {settingsOpen && <Settings close={() => { setSettingsOpen(false); refreshModels(); }} onChanged={refreshModels} modifier={modifier} />}
  </div>;
}
