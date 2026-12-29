import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { PermissionMode } from "@baton/harness";
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { ArrowUpRight, BookOpen, Check, Download, Keyboard, Monitor, Plug, RefreshCw, Server, X } from "lucide-react";
import { api } from "./client.ts";
import { BatonMark, ProviderMark } from "./Conversation.tsx";
const DesktopUpdates = lazy(() => import("./DesktopUpdates.tsx").then(({ DesktopUpdates }) => ({ default: DesktopUpdates })));
const McpSettings = lazy(() => import("./McpSettings.tsx").then(({ McpSettings }) => ({ default: McpSettings })));
const SkillsSettings = lazy(() => import("./SkillsSettings.tsx").then(({ SkillsSettings }) => ({ default: SkillsSettings })));
import { Button, IconButton, Input, RadioChoices, Select, Switch } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { Collapsible, Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { useNotify } from "./components/ui/Feedback.tsx";
import { PermissionSelect } from "./components/ui/PermissionSelect.tsx";
import { PathInput } from "./components/ui/PathInput.tsx";
import { currentTheme, setTheme, themes, type Theme } from "./theme.ts";
import type { ConversationWidth, LoginState, Provider, ProviderSettings, ProviderStatus, ProvidersResponse, QueueMode, Thread } from "./types.ts";
import { providerExecutable, providerIds as providers, providerName } from "./types.ts";

const queueOptions = [
  { value: "queue", label: "Queue", detail: "Send follow-ups in order after the current turn succeeds." },
  { value: "steer", label: "Prefer Steer", detail: "Steer the running turn when supported. Queue other follow-ups." },
  { value: "off", label: "Off", detail: "Keep new follow-ups in the composer while a turn is running." },
] as const;
const widthOptions = [
  { value: "standard", label: "Standard" },
  { value: "wide", label: "Wide" },
  { value: "full", label: "Full width" },
] as const;
const authNames: Record<string, string> = { chatgpt: "ChatGPT account", "claude.ai": "Claude account", apiKey: "API key",
  deepseekAccount: "DeepSeek account", deepseekLocal: "DeepSeek Harness configuration",
  piLocal: "Pi local configuration",
  amazonBedrock: "Amazon Bedrock", gcp: "Google Cloud", local: "Local Antigravity account" };
const accountTypes = [
  { value: "oauth-personal", label: "Personal Google Account" },
  { value: "oauth-business", label: "Gemini Enterprise" },
] as const;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const themeLabels = { system: "System", light: "Light", dark: "Dark" } as const;
const sections = [
  { id: "general", label: "General", Icon: Monitor },
  { id: "shortcuts", label: "Shortcuts", Icon: Keyboard },
  { id: "providers", label: "Providers", Icon: Plug },
  { id: "skills", label: "Skills", Icon: BookOpen },
  { id: "mcp", label: "MCP", Icon: Server },
  { id: "updates", label: "Updates", Icon: Download },
] as const;
export type SettingsSection = typeof sections[number]["id"];
type Section = SettingsSection;
const providerCli: Record<Provider, string> = { codex: "Codex app-server", antigravity: "Antigravity ACP", claude: "Claude Code CLI", deepseek: "DeepSeek Harness ACP", pi: "Pi Coding Agent RPC" };

function connection(provider: Provider, settings?: ProviderSettings, status?: ProviderStatus, checking?: boolean, failure?: string) {
  if (!settings) return { label: "Loading settings", tone: "checking" };
  if (!settings.enabled) return { label: "Disabled", tone: "disabled" };
  if (checking) return { label: "Checking…", tone: "checking" };
  if (failure || status?.error) return { label: "Connection failed", tone: "error" };
  if (!status) return { label: "Not checked", tone: "checking" };
  if (!status.available) return { label: "CLI not found", tone: "error" };
  if (status.signedIn) return { label: "Connected", tone: "connected" };
  return { label: provider === "deepseek" ? "API key not detected" : provider === "pi" ? "No configured models" : "Not signed in", tone: "warning" };
}

function Shortcuts({ modifier }: { modifier: string }) {
  const mod = modifier === "⌘" ? "⌘" : "Ctrl";
  const shift = mod === "⌘" ? "⇧" : "Shift";
  const groups = [
    { title: "Workspace & Navigation", entries: [["New thread", mod, "N"], ["Open project", mod, "O"], ["Command palette", mod, "K"],
      ["Toggle sidebar", mod, shift, "S"], ["Open settings", mod, ","], ["Close dialog or menu", "Esc"]] },
    { title: "Conversation", entries: [["Previous thread", mod, "["], ["Next thread", mod, "]"], ["Find in thread", mod, "F"], ["Stop turn", "Esc"], ["Stop turn (alternate)", mod, "."],
      ["Deny approval (card focused)", "Esc"], ["Allow once (card focused)", mod, "Enter"]] },
    { title: "Diff Inspector", entries: [["Toggle changes", mod, "D"], ["Previous file (inspector focused)", "K"], ["Next file (inspector focused)", "J"]] },
    { title: "Composer", entries: [["Focus composer", mod, "L"], ["Choose model", mod, shift, "M"],
      ["Submit message", "Enter"], ["Insert line break", shift, "Enter"]] },
  ];
  return <>{groups.map(({ title, entries }) => <section className="settings-card" key={title}>
    <h3>{title}</h3>
    <dl className="settings-shortcuts">
      {entries.map(([label, ...keys]) => <div key={label}><dt>{label}</dt>
        <dd>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</dd></div>)}
    </dl>
  </section>)}</>;
}

export function Settings({ initialSection, close, onChanged, projectId, onModelVisibilityChanged, modifier, permissionMode, permissionSaving, onPermissionChanged, queueMode, onQueueModeChanged,
  conversationWidth, onConversationWidthChanged, activeRuns }: {
  initialSection: SettingsSection;
  close: () => void;
  onChanged: () => void;
  projectId: Thread["projectId"];
  onModelVisibilityChanged: (provider: Provider, hiddenModelIds: string[]) => void;
  modifier: string;
  permissionMode: PermissionMode | null;
  permissionSaving: boolean;
  onPermissionChanged: (mode: PermissionMode) => void;
  queueMode: QueueMode | null;
  onQueueModeChanged: (mode: QueueMode) => void;
  conversationWidth: ConversationWidth;
  onConversationWidthChanged: (width: ConversationWidth) => void;
  activeRuns: boolean;
}) {
  const notify = useNotify();
  const probeIds = useRef<Record<Provider, number>>({ codex: 0, antigravity: 0, claude: 0, deepseek: 0, pi: 0 });
  const operation = useRef(false);
  const [section, setSection] = useState<Section>(initialSection);
  const [version, setVersion] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<Provider>("codex");
  const [modelFilter, setModelFilter] = useState("");
  const [data, setData] = useState<ProvidersResponse>();
  const [loadError, setLoadError] = useState("");
  const [drafts, setDrafts] = useState<Partial<Record<Provider, string>>>({});
  const [statuses, setStatuses] = useState<Partial<Record<Provider, ProviderStatus>>>({});
  const [checking, setChecking] = useState<Partial<Record<Provider, boolean>>>({});
  const [probeErrors, setProbeErrors] = useState<Partial<Record<Provider, string>>>({});
  const [pending, setPending] = useState<"instant" | "paths" | "login" | "queue" | "width" | "models">();
  const [appearance, setAppearance] = useState(currentTheme);
  const [appearancePending, setAppearancePending] = useState(false);
  const [updatePending, setUpdatePending] = useState(false);
  const [subPending, setSubPending] = useState(false);
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  const provider = section === "providers" ? selectedProvider : undefined;
  const saved = provider && data?.[provider].settings;
  const draft = provider ? drafts[provider] ?? saved?.executable : undefined;
  const profileDirectory = provider && data?.[provider].profileDirectory;
  const login = provider && data?.[provider].login;
  const status = provider && statuses[provider];
  const hiddenModelIds = saved?.hiddenModelIds ?? [];
  const dirty = !!saved && draft !== undefined && draft !== saved.executable;
  const connected = !!status?.signedIn;
  const loginPending = login?.status === "waiting";

  const refresh = useCallback(async (kind: Provider) => {
    const id = ++probeIds.current[kind];
    setChecking((previous) => ({ ...previous, [kind]: true }));
    setProbeErrors((previous) => ({ ...previous, [kind]: undefined }));
    try {
      const result = await api<ProviderStatus>(`/providers/${kind}/status${projectId ? `?project=${projectId}` : ""}`);
      if (probeIds.current[kind] === id) setStatuses((previous) => ({ ...previous, [kind]: result }));
    } catch (failure) {
      if (probeIds.current[kind] === id) setProbeErrors((previous) => ({ ...previous, [kind]: errorText(failure) }));
    } finally {
      if (probeIds.current[kind] === id) setChecking((previous) => ({ ...previous, [kind]: false }));
    }
  }, [projectId]);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const result = await api<ProvidersResponse>("/providers");
      setData(result);
      for (const kind of providers) if (result[kind].settings.enabled) void refresh(kind);
    } catch (failure) { setLoadError(errorText(failure)); }
  }, [refresh]);

  useEffect(() => {
    if (isTauri()) void getVersion().then(setVersion).catch(() => {});
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const system = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(system.matches);
    system.addEventListener("change", update);
    return () => system.removeEventListener("change", update);
  }, []);

  async function changeAppearance(theme: Theme) {
    setAppearancePending(true);
    try { await setTheme(theme); }
    catch (failure) {
      notify({ title: "Could not change appearance", description: errorText(failure), type: "error" });
    } finally { setAppearance(currentTheme()); setAppearancePending(false); }
  }

  async function changeQueueMode(mode: QueueMode) {
    if (operation.current) return;
    operation.current = true;
    setPending("queue");
    try {
      const saved = await api<{ queueMode: QueueMode }>("/queue-mode", { queueMode: mode });
      onQueueModeChanged(saved.queueMode);
    } catch (failure) {
      notify({ title: "Could not change queue mode", description: errorText(failure), type: "error" });
    } finally { operation.current = false; setPending(undefined); }
  }

  async function changeConversationWidth(width: ConversationWidth) {
    if (operation.current || width === conversationWidth) return;
    operation.current = true;
    setPending("width");
    try {
      const saved = await api<{ conversationWidth: ConversationWidth }>("/conversation-width", { conversationWidth: width });
      onConversationWidthChanged(saved.conversationWidth);
    } catch (failure) {
      notify({ title: "Could not change conversation width", description: errorText(failure), type: "error" });
    } finally { operation.current = false; setPending(undefined); }
  }

  function setLogin(kind: Provider, result: LoginState, fromPoll = false) {
    setData((previous) => previous && (!fromPoll || previous[kind].login.status === "waiting")
      ? { ...previous, [kind]: { ...previous[kind], login: result } } : previous);
  }

  const codexWaiting = data?.codex.login.status === "waiting";
  const agyWaiting = data?.antigravity.login.status === "waiting";
  const claudeWaiting = data?.claude.login.status === "waiting";
  useEffect(() => {
    if (!codexWaiting && !agyWaiting && !claudeWaiting) return;
    let stopped = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    function schedule(kind: Provider) {
      const timer = setTimeout(() => { timers.delete(timer); void poll(kind); }, 900);
      timers.add(timer);
    }
    async function poll(kind: Provider) {
      try {
        const result = await api<LoginState>(`/providers/${kind}/login`);
        if (stopped) return;
        setLogin(kind, result, true);
        if (result.status === "waiting") schedule(kind);
        else { onChanged(); void refresh(kind); }
      } catch (failure) {
        if (!stopped) {
          setProbeErrors((previous) => ({ ...previous, [kind]: errorText(failure) }));
          schedule(kind);
        }
      }
    }
    if (codexWaiting) schedule("codex");
    if (agyWaiting) schedule("antigravity");
    if (claudeWaiting) schedule("claude");
    return () => { stopped = true; timers.forEach(clearTimeout); };
  }, [codexWaiting, agyWaiting, claudeWaiting, onChanged, refresh]);

  async function persist(fields: Partial<ProviderSettings>, mode: "instant" | "paths") {
    if (!provider || !saved || operation.current || loginPending) return;
    const kind = provider;
    const next = { ...saved, ...fields };
    operation.current = true;
    setPending(mode);
    function update(settings: ProviderSettings, nextLogin?: LoginState) {
      setData((previous) => previous && { ...previous, [kind]: {
        ...previous[kind], settings, ...(nextLogin ? { login: nextLogin } : {}),
      } });
    }
    if (mode === "instant") update(next);
    try {
      const result = await api<ProviderSettings>(`/providers/${provider}/settings`, next);
      update(result, { status: "idle" });
      if (mode === "paths") setDrafts((previous) => ({ ...previous, [provider]: undefined }));
      setStatuses((previous) => ({ ...previous, [provider]: undefined }));
      setProbeErrors((previous) => ({ ...previous, [provider]: undefined }));
      onChanged();
      if (result.enabled) void refresh(provider);
      else {
        ++probeIds.current[provider];
        setChecking((previous) => ({ ...previous, [provider]: false }));
      }
      notify({ title: mode === "paths" ? "Paths saved" : "Settings saved" });
    } catch (failure) {
      if (mode === "instant") update(saved);
      notify({ title: "Could not save settings", description: errorText(failure), type: "error" });
    } finally { operation.current = false; setPending(undefined); }
  }

  async function changeModelVisibility(ids: string[]) {
    if (!provider || operation.current) return;
    operation.current = true;
    setPending("models");
    try {
      const visibility = await api<{ hiddenModelIds: string[] }>(`/providers/${provider}/model-visibility`, { hiddenModelIds: ids });
      setData((previous) => previous && { ...previous, [provider]: {
        ...previous[provider], settings: { ...previous[provider].settings, ...visibility },
      } });
      onModelVisibilityChanged(provider, visibility.hiddenModelIds);
    } catch (failure) {
      notify({ title: "Could not save model visibility", description: errorText(failure), type: "error" });
    } finally { operation.current = false; setPending(undefined); }
  }

  async function signIn(cancel = false) {
    if (!provider || operation.current) return;
    operation.current = true;
    setPending("login");
    try {
      const result = await api<LoginState>(`/providers/${provider}/${cancel ? "cancel-login" : "login"}`, {});
      setLogin(provider, result);
      if (result.status !== "waiting") { onChanged(); void refresh(provider); }
    } catch (failure) {
      notify({ title: cancel ? "Could not cancel sign-in" : "Could not start sign-in", description: errorText(failure), type: "error" });
    } finally { operation.current = false; setPending(undefined); }
  }

  const title = sections.find(({ id }) => id === section)?.label ?? "General";
  const subtitle = section === "providers" ? "Manage local CLIs, account connections, and model visibility."
    : section === "skills" ? "Manage your shared skills directory and provider symlinks."
    : section === "mcp" ? "Centrally manage MCP servers, sync across providers, and check connection health."
    : section === "shortcuts" ? "Move through your workspace with the keyboard."
    : section === "updates" ? "Check for and install new versions of Baton."
    : "Manage appearance, permissions, and your local workspace.";
  const blocked = !!pending || loginPending;
  const closeBlocked = permissionSaving || !!pending || appearancePending || updatePending || subPending;
  const visibleSections = isTauri() ? sections : sections.filter(({ id }) => id !== "updates");

  return <Dialog className="settings-dialog" title="Settings" close={close} pending={closeBlocked}>
    <nav className="settings-nav" aria-label="Settings sections">
      <h2>Settings</h2>
      <div className="settings-nav-items">
        {visibleSections.map(({ id, label, Icon }) => <button key={id} type="button" aria-current={section === id ? "page" : undefined}
          disabled={!!pending || updatePending} onClick={() => setSection(id)}>
          <Icon size={17} aria-hidden="true" /><span>{label}</span>
        </button>)}
      </div>
      <span className="settings-nav-foot"><BatonMark />Baton{version && ` ${version}`}</span>
    </nav>
    <section className="settings-main" aria-label={title}>
      <header className="settings-header">
        <div><h2>{title}</h2><p>{subtitle}</p></div>
        <DialogClose disabled={closeBlocked} render={<IconButton label="Close settings"><X size={18} /></IconButton>} />
      </header>
      <div className="settings-detail" key={section}>
        {section === "general" && <>
          <h3 className="settings-group-heading">Display</h3>
          <div className="settings-group">
            <section className="settings-card">
              <h3>Appearance</h3>
              {appearance === "system" && <p className="settings-help" role="status">Following system · {systemDark ? "Dark" : "Light"}</p>}
              <div className="theme-choices" role="group" aria-label="Appearance">
                {themes.map((theme) => <button key={theme} type="button" aria-pressed={appearance === theme}
                  disabled={appearancePending} onClick={() => void changeAppearance(theme)}>
                  <span className="theme-preview" data-preview={theme} aria-hidden="true"><i /><b /><em /></span>
                  <span>{themeLabels[theme]}</span>
                  {appearance === theme && <Check size={13} className="theme-check" aria-hidden="true" />}
                </button>)}
              </div>
            </section>
            <section className="settings-card">
              <div className="settings-card-head">
                <h3 id="conversation-width-heading">Conversation width</h3>
                <Select label="Conversation width" labelledBy="conversation-width-heading" value={conversationWidth}
                  options={widthOptions} disabled={!!pending} onChange={(width) => void changeConversationWidth(width)} />
            </div>
            <p className="settings-help">Adjusts the width of messages in the conversation.</p>
          </section>
          </div>
          <h3 className="settings-group-heading">Behavior</h3>
          <div className="settings-group">
            <section className="settings-card">
              <div className="settings-card-head">
                <h3 id="permission-heading">Permission mode</h3>
                <PermissionSelect labelledBy="permission-heading" value={permissionMode}
                  disabled={!!pending || permissionSaving} onChange={onPermissionChanged} />
              </div>
              <p className="settings-help">Applies the next time you send a message in any conversation.</p>
            </section>
            <section className="settings-card">
              <div className="settings-card-head">
                <h3 id="queue-heading">Queue mode</h3>
                <Select label="Queue mode" labelledBy="queue-heading" value={queueMode} options={queueOptions}
                  placeholder="Choose a mode" disabled={!!pending} onChange={(mode) => void changeQueueMode(mode)} />
            </div>
            <p className="settings-help">{queueOptions.find(({ value }) => value === queueMode)?.detail
              ?? "Controls what Enter and the send button do during a turn."}</p>
          </section>
          </div>
          <h3 className="settings-group-heading">Workspace</h3>
          <div className="settings-group">
            <section className="settings-card">
              <div className="settings-card-head"><h3>Storage</h3><span className="provider-status" data-tone="connected"><i className="provider-dot" data-tone="connected" /> Local</span></div>
              <p className="settings-help">Projects and conversations are saved on this device. Agents connect through their local CLIs.</p>
            </section>
          </div>
        </>}
        {section === "shortcuts" && <Shortcuts modifier={modifier} />}
        {section === "skills" && <Suspense fallback={<p role="status" className="settings-help">Loading skills…</p>}><SkillsSettings projectId={projectId} onPendingChange={setSubPending} /></Suspense>}
        {section === "mcp" && <Suspense fallback={<p role="status" className="settings-help">Loading MCP servers…</p>}>{data && <McpSettings providers={data} onPendingChange={setSubPending} />}</Suspense>}
        {section === "updates" && <Suspense fallback={null}><DesktopUpdates checkOnMount={initialSection === "updates"} activeRuns={activeRuns} onInstalling={setUpdatePending} /></Suspense>}
        {provider && <div className="provider-cards" role="group" aria-label="Providers">
          {providers.map((kind) => {
            const state = connection(kind, data?.[kind].settings, statuses[kind], checking[kind], probeErrors[kind]);
            return <button type="button" key={kind} data-provider={kind} aria-pressed={provider === kind}
              aria-label={`${providerName[kind]}, ${state.label}`} disabled={!!pending} onClick={() => { setSelectedProvider(kind); setModelFilter(""); }}>
              <ProviderMark provider={kind} />{providerName[kind]}<i className="provider-dot" data-tone={state.tone} aria-hidden="true" />
              <small>{state.label}</small>
            </button>;
          })}
        </div>}
        {provider && saved && draft !== undefined && <form key={provider} className="settings-provider-form" id="settings-provider-paths"
          onSubmit={(event) => { event.preventDefault(); if (dirty) void persist({ executable: draft }, "paths"); }}>
          <section className="settings-card">
            <div className="settings-card-head">
              <h3>Enabled</h3>
              <Switch label={`Enable ${providerName[provider]}`} checked={saved.enabled} disabled={blocked}
                onCheckedChange={(enabled) => void persist({ enabled }, "instant")} />
            </div>
            <p className="settings-help">{providerCli[provider]}</p>
          </section>
          <section className="settings-card provider-auth" aria-label="Subscription and connection">
            <div className="settings-card-head">
              <h3>Subscription &amp; Connection</h3>
              <IconButton label="Check connection" disabled={!!pending || !saved.enabled || checking[provider]}
                onClick={() => void refresh(provider)}><RefreshCw size={16} className={checking[provider] ? "spin" : undefined} /></IconButton>
            </div>
            {(() => {
              const info = connection(provider, saved, status, checking[provider], probeErrors[provider]);
              return <span className="provider-status" data-tone={info.tone}><i className="provider-dot" data-tone={info.tone} />{info.label}</span>;
            })()}
            <p className="settings-help">{connected && status?.authentication
              ? `${authNames[status.authentication.type] ?? status.authentication.type}${status.authentication.plan ? " · " + status.authentication.plan : ""}`
              : provider === "deepseek" ? "Set DEEPSEEK_API_KEY in the .env file in the session directory shown below."
              : provider === "pi" ? "Run pi auth login, configure ~/.pi/agent/models.json, or add API keys to the .env file in the session directory shown below."
              : "Sign in to the separate profile Baton uses for this provider."}</p>
            {(probeErrors[provider] || status?.error) && <p className="provider-error" role="alert">{probeErrors[provider] || status?.error}</p>}
            {provider === "antigravity" && <div className="settings-account">
              <h4 id="settings-account-type">Account type</h4>
              <RadioChoices label="Account type" labelledBy="settings-account-type" className="radio-cards"
                value={saved.googleMethod} options={accountTypes} disabled={blocked}
                onChange={(googleMethod) => void persist({ googleMethod }, "instant")} />
            </div>}
            {provider !== "deepseek" && provider !== "pi" && (login?.status === "waiting" ? <div className="provider-waiting">
              <p role="status"><span className="working-dot" /> Finish sign-in in your browser.</p>
              <div className="provider-actions">
                {login.url && <DesktopLink className="button primary" href={login.url}>Continue in browser <ArrowUpRight size={14} /></DesktopLink>}
                <Button disabled={!!pending} onClick={() => void signIn(true)}>Cancel sign-in</Button>
              </div>
            </div> : <div className="provider-actions">
              <Button variant={connected ? "secondary" : "primary"} loading={pending === "login"}
                disabled={!!pending || !saved.enabled} onClick={() => void signIn()}>
                {connected ? "Sign in again" : provider === "codex" ? "Sign in with ChatGPT" : provider === "claude" ? "Sign in with Claude"
                  : saved.googleMethod === "oauth-business" ? "Sign in with Gemini Enterprise" : "Sign in with Google"}
              </Button>
            </div>)}
            {login?.status === "failed" && <p className="provider-error" role="alert">{login.error}</p>}
          </section>
          <section className="settings-card" aria-labelledby="conversation-models-heading">
            <div className="settings-card-head">
              <h3 id="conversation-models-heading">Conversation models</h3>
              <div className="settings-model-actions">
                {!!status?.models.length && hiddenModelIds.length < status.models.length && status.models.length > 8 && (
                  <Button variant="ghost" disabled={!!pending} onClick={() => void changeModelVisibility(status.models.map(({ id }) => id))}>Hide all</Button>
                )}
                {!!hiddenModelIds.length && <Button variant="ghost" disabled={!!pending} onClick={() => void changeModelVisibility([])}>Show all</Button>}
              </div>
            </div>
            <p className="settings-help">Choose which models appear in the conversation. If none are shown, Baton uses the CLI’s default model.</p>
            {checking[provider] ? <p className="settings-help" role="status">Loading models…</p>
              : status?.models.length ? (() => {
                const query = modelFilter.trim().toLowerCase();
                const filtered = query
                  ? status.models.filter(({ id, label }) => label.toLowerCase().includes(query) || id.toLowerCase().includes(query))
                  : status.models;
                return <>
                  {status.models.length > 8 && (
                    <Input className="settings-model-filter" type="search" value={modelFilter} placeholder="Filter models…"
                      aria-label="Filter models" onChange={(event) => setModelFilter(event.currentTarget.value)} />
                  )}
                  <div className="settings-models" role="group" aria-labelledby="conversation-models-heading">
                    {filtered.length ? filtered.map(({ id, label }) => <label key={id} className="settings-model">
                      <input type="checkbox" checked={!hiddenModelIds.includes(id)} disabled={!!pending}
                        onChange={(event) => void changeModelVisibility(event.currentTarget.checked
                          ? hiddenModelIds.filter((hidden) => hidden !== id) : [...hiddenModelIds, id])} />
                      <span>{label}</span>
                    </label>) : <p className="settings-help">No models match “{modelFilter.trim()}”.</p>}
                  </div>
                </>;
              })() : <p className="settings-help">{saved.enabled ? "No models reported by the CLI." : "Enable this provider to load models."}</p>}
          </section>
          <Collapsible className="settings-card settings-advanced" defaultOpen={!!saved.executable || dirty || ((provider === "deepseek" || provider === "pi") && !connected)}
            label={<><strong>CLI &amp; Directories</strong><span>{draft ? "Custom executable" : "Using defaults"}</span></>}>
            <div className="settings-fields">
              <PathInput label="CLI executable" value={draft} placeholder={`Use ${providerExecutable[provider]} from PATH`}
                disabled={blocked} browse="file" onChange={(value) => setDrafts((previous) => ({ ...previous, [provider]: value }))} />
              {profileDirectory && <p className="settings-help settings-session-directory">Session directory <code>{profileDirectory}</code></p>}
            </div>
          </Collapsible>
        </form>}
        {provider && !saved && (loadError ? <section className="settings-card">
          <p className="provider-error" role="alert">{loadError}</p><Button onClick={() => void load()}>Retry</Button>
        </section> : <p role="status" className="settings-help">Loading providers…</p>)}
      </div>
      {provider && dirty && <div className="settings-savebar">
        <span>Unsaved path changes</span>
        <Button variant="ghost" disabled={!!pending} onClick={() => setDrafts((previous) => ({ ...previous, [provider]: undefined }))}>Discard</Button>
        <Button form="settings-provider-paths" type="submit" variant="primary" loading={pending === "paths"} disabled={blocked}>Save changes</Button>
      </div>}
    </section>
  </Dialog>;
}
