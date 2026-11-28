import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, FolderGit2, FolderOpen, GitBranch, GitCompareArrows, History, LoaderCircle, MessageSquare, PanelLeftClose, PanelLeftOpen, Plus, Settings2, X } from "lucide-react";
import { api, streamTurn } from "./client.ts";
import { Composer, selectedModel, type ModelSelection } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Diff } from "./Diff.tsx";
import { NativeSessions } from "./NativeSessions.tsx";
import { Settings } from "./Settings.tsx";
import { exampleModels, exampleProject, exampleThreads, exampleTurns } from "./example.ts";
import type { Catalog, Interaction, NativeSyncResult, Opened, Thread, Turn, Workspace } from "./types.ts";

const empty: Workspace = { projects: [], threads: [] };
const lastThread = "baton.lastThread";
const noTurns: Turn[] = [];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function OpenProject({ close, onOpen }: { close: () => void; onOpen: (folder?: string) => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const desktop = isTauri();
  const [folder, setFolder] = useState("");
  const [pending, setPending] = useState<"open" | "pick">();
  const [error, setError] = useState("");
  const path = desktop ? folder : folder.trim();
  useEffect(() => { dialog.current?.showModal(); }, []);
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

  return <dialog ref={dialog} className="open-dialog" aria-labelledby="open-title" onClose={close}
    onCancel={(event) => { if (pending) event.preventDefault(); }}>
    <div className="dialog-header"><div className="dialog-icon"><FolderOpen size={21} /></div>
      <button type="button" className="icon-button" aria-label="Close dialog" onClick={close} disabled={!!pending}><X size={18} /></button>
    </div>
    <h2 id="open-title">Open a project</h2>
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

function Sidebar({ workspace, current, collapsed, toggle, pick, open, newThread, sending, openSettings }: {
  workspace: Workspace;
  current: Thread;
  collapsed: boolean;
  toggle: () => void;
  pick: (id: string) => void;
  open: () => void;
  newThread: () => void;
  sending: string | null;
  openSettings: () => void;
}) {
  const [closedGroups, setClosedGroups] = useState<string[]>([]);
  return <nav className="sidebar" aria-label="Projects and threads">
    <div className="brand-row">
      <div className="brand"><div className="brand-mark" aria-hidden="true"><i></i><i></i></div><strong>Baton</strong></div>
      <button className="icon-button sidebar-toggle" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        title={collapsed ? "Expand sidebar" : "Collapse sidebar"} onClick={toggle}>
        {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
      </button>
    </div>
    <div className="sidebar-start">
      <button className="new-thread" onClick={newThread} title="New thread"><Plus size={18} /><span>New thread</span></button>
    </div>
    <div className="project-list">
      <div className="sidebar-heading"><span>Projects</span>
        <button className="icon-button" onClick={open} title="Add project" aria-label="Add project"><Plus size={16} /></button>
      </div>
      {[...workspace.projects, exampleProject].map((project) => {
        const threads = (project.id === "preview" ? exampleThreads : workspace.threads).filter((thread) => thread.projectId === project.id);
        const expanded = !closedGroups.includes(project.id);
        return <div className="project" key={project.id}>
          <button className="project-heading" type="button" aria-expanded={expanded} title={project.path || "Example project"} onClick={() =>
            setClosedGroups(expanded ? [...closedGroups, project.id] : closedGroups.filter((id) => id !== project.id))}>
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <FolderGit2 size={16} /><strong>{project.name}</strong>
            {project.id === "preview" && <span className="preview-label">Sample</span>}
          </button>
          {expanded && <div className="thread-list">
            {threads.map((thread) => <button className="thread-button" key={thread.id} onClick={() => pick(thread.id)}
              aria-current={current.id === thread.id ? "page" : undefined} title={thread.title}>
              {sending === thread.id ? <LoaderCircle className="spin" size={15} /> : <MessageSquare size={15} />}
              <span>{thread.title}</span>
            </button>)}
          </div>}
        </div>;
      })}
    </div>
    <div className="sidebar-footer">
      <button className="open-project-button" onClick={open} title="Open project"><FolderOpen size={17} /><span>Open project</span></button>
      <button className="open-project-button" onClick={openSettings} title="Settings"><Settings2 size={17} /><span>Settings</span></button>
      <div className="local-state"><span className="local-dot"></span> Local workspace</div>
    </div>
  </nav>;
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [selected, setSelected] = useState(exampleThreads[0].id);
  const [records, setRecords] = useState<Record<string, Turn[]>>({});
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState<ModelSelection>({ provider: "codex", model: "" });
  const [catalog, setCatalog] = useState<{ id: string; value: Catalog }>();
  const [modelRevision, setModelRevision] = useState(0);
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 660);
  const [drawer, setDrawer] = useState<string | null>(() => window.innerWidth >= 1100 ? "latest" : null);
  const [dialog, setDialog] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeThread, setNativeThread] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState<string | null>(null);
  const [run, setRun] = useState<{ threadId: string; turnId: string; requests: Interaction[] } | null>(null);
  const inFlight = useRef(false);
  const creatingThread = useRef(false);
  const current = [...workspace.threads, ...exampleThreads].find(({ id }) => id === selected) ?? exampleThreads[0];
  const project = workspace.projects.find(({ id }) => id === current.projectId) ?? exampleProject;
  const preview = project.id === "preview";
  const models = preview ? exampleModels : catalog?.id === project.id ? catalog.value : undefined;
  const turns = preview ? exampleTurns[current.id] : records[current.id] ?? noTurns;
  const latest = turns.findLast((turn) => turn.changes.length) ?? turns.at(-1);
  const viewed = drawer === "latest" ? latest : turns.find(({ id }) => id === drawer);
  const refreshModels = useCallback(() => {
    setCatalog(undefined);
    setModelRevision((value) => value + 1);
  }, []);

  function setThread(id: string) {
    setSelected(id);
    localStorage.setItem(lastThread, id);
  }

  useEffect(() => {
    let cancelled = false;
    void api<Workspace>("").then((data) => {
      if (cancelled) return;
      setWorkspace(data);
      const id = localStorage.getItem(lastThread);
      if (id && [...data.threads, ...exampleThreads].some((thread) => thread.id === id)) setThread(id);
      else if (data.threads[0]) setThread(data.threads[0].id);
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
    if (preview) return;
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
  }, [current.id, preview]);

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

  function pick(id: string) {
    setError("");
    setDrawer((value) => value ? "latest" : null);
    if (id !== current.id) setDraft("");
    if (window.innerWidth < 660) setCollapsed(true);
    setThread(id);
  }

  function add(result: Opened) {
    setWorkspace((state) => ({
      projects: [...state.projects.filter((entry) => entry.id !== result.project.id), result.project],
      threads: [result.thread, ...state.threads.filter((entry) => entry.id !== result.thread.id)],
    }));
    setDrawer(null);
    setModel((value) => ({ provider: value.provider, model: "" }));
    setThread(result.thread.id);
  }

  async function openProject(folder?: string) {
    const result = await api<Opened>(folder ? "/projects" : "/scratch", folder ? { folder } : {});
    add(result);
    setError("");
    setDialog(false);
  }

  async function newThread() {
    if (preview) { setDialog(true); return; }
    if (creatingThread.current) return;
    creatingThread.current = true;
    try {
      const thread = await api<Thread>("/threads", { projectId: project.id });
      setRecords((state) => ({ ...state, [thread.id]: [] }));
      setWorkspace((state) => ({ ...state, threads: [thread, ...state.threads] }));
      setDrawer(null);
      setDraft("");
      setError("");
      setThread(thread.id);
    } catch (failure) { setError(message(failure)); }
    finally { creatingThread.current = false; }
  }

  async function send() {
    if (inFlight.current || !draft.trim()) return;
    if (preview) { setDialog(true); return; }
    if (!records[current.id]) return;
    const prefix = /^@(codex|agy)\s+/i.exec(draft.trim());
    const provider = prefix ? prefix[1].toLowerCase() === "codex" ? "codex" : "antigravity" : model.provider;
    if (models?.[provider].enabled === false) {
      setError("Enable this provider in Settings before sending a message.");
      return;
    }
    const selection = provider === model.provider ? model : { provider, model: "" };
    const chosen = selectedModel(models, selection);
    const prompt = prefix ? draft.trim().slice(prefix[0].length).trim() : draft.trim();
    if (!prompt) return;
    inFlight.current = true;
    setModel(selection);
    setSending(current.id);
    setError("");
    setDraft("");
    let turnId = "";
    const update = (produce: (turns: Turn[]) => Turn[]) =>
      setRecords((state) => ({ ...state, [current.id]: produce(state[current.id] ?? []) }));
    try {
      await streamTurn({
        threadId: current.id, provider, prompt, model: chosen?.id ?? selection.model,
        modelLabel: chosen?.label ?? "Default model", reasoning: selection.reasoning,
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
          case "activity":
            update((value) => value.map((turn) => turn.id === turnId ? { ...turn, activities: [...turn.activities, event.activity] } : turn));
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
      setWorkspace(await api<Workspace>(""));
    } catch (failure) {
      setError(message(failure));
      if (!turnId) setDraft((value) => value || prompt);
      else {
        try { const latest = await api<Turn[]>(`/threads/${current.id}`); update(() => latest); }
        catch { /* Preserve the output already streamed when the local service is gone. */ }
      }
    } finally {
      inFlight.current = false;
      setSending(null);
      setRun(null);
    }
  }

  return <div className={`app ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "with-diff" : ""}`}>
    <Sidebar workspace={workspace} current={current} collapsed={collapsed} sending={sending} pick={pick}
      open={() => setDialog(true)} newThread={() => void newThread()} toggle={() => setCollapsed(!collapsed)}
      openSettings={() => setSettingsOpen(true)} />
    <main className="workspace" aria-label="Baton conversation">
      <header className="topbar">
        <div className="breadcrumbs">
          <FolderGit2 size={17} /><span className="repo-name" title={project.path || "Example project"}>{project.name}</span>
          <ChevronRight size={14} className="breadcrumb-divider" /><h1>{current.title}</h1>
        </div>
        <div className="top-actions">
          <span className="branch" title={project.branch}><GitBranch size={15} /> <span>{project.branch}</span></span>
          {!preview && <button type="button" className="icon-button" aria-label="Native sessions" title="Native sessions"
            disabled={sending === current.id} onClick={() => setNativeThread(current.id)}><History size={17} /></button>}
          <button type="button" className="changes-button" aria-label="Toggle changes" aria-expanded={!!drawer}
            onClick={() => setDrawer(drawer ? null : "latest")}>
            <GitCompareArrows size={16} /><span>Changes</span>{!!latest?.changes.length && <span className="top-count">{latest.changes.length}</span>}
          </button>
        </div>
      </header>
      <Conversation key={current.id} turns={turns} preview={preview} opening={!preview && !records[current.id]}
        selectedDiff={drawer ? viewed?.id ?? null : null} interactions={run?.threadId === current.id ? run : null}
        showDiff={(id) => setDrawer(viewed?.id === id ? null : id)}
        respond={async (turnId, requestId, payload) => { await api(`/turns/${turnId}/respond`, { requestId, ...payload }); }} />
      {error && <div role="alert" className="error-banner">{error}<button className="icon-button" aria-label="Dismiss error" onClick={() => setError("")}><X size={15} /></button></div>}
      <Composer draft={draft} setDraft={setDraft} selection={model} setSelection={setModel} catalog={models}
        loadingModels={!preview && !models} sending={!!sending || (!preview && !records[current.id])}
        stopTurn={run?.threadId === current.id ? () => {
          void api(`/turns/${run.turnId}/stop`, {}).catch((failure) => setError(message(failure)));
        } : undefined} preview={preview} submit={() => void send()} />
    </main>
    {drawer && <Diff key={viewed?.id ?? current.id} changes={viewed?.changes ?? []} close={() => setDrawer(null)} />}
    {dialog && <OpenProject close={() => setDialog(false)} onOpen={openProject} />}
    {nativeThread && <NativeSessions threadId={nativeThread} close={() => setNativeThread(null)} />}
    {settingsOpen && <Settings close={() => { setSettingsOpen(false); refreshModels(); }} onChanged={refreshModels} />}
  </div>;
}
