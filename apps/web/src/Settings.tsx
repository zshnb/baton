import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, LoaderCircle, Monitor, RefreshCw, X } from "lucide-react";
import { api } from "./client.ts";
import { ProviderMark, providerName } from "./Conversation.tsx";
import { useModal } from "./dialog.ts";
import { currentTheme, setTheme, themes, type Theme } from "./theme.ts";
import type { LoginState, Provider, ProviderSettings, ProviderStatus, ProvidersResponse } from "./types.ts";

const providers = ["codex", "antigravity"] as const;
const switchFallback = "switch" in HTMLInputElement.prototype ? undefined : "switch-fallback";
const authNames: Record<string, string> = { chatgpt: "ChatGPT account", apiKey: "API key", amazonBedrock: "Amazon Bedrock", gcp: "Google Cloud", local: "Local Antigravity account" };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function Settings({ close, onChanged, modifier }: { close: () => void; onChanged: () => void; modifier: string }) {
  const probeIds = useRef({ codex: 0, antigravity: 0 });
  const [provider, select] = useState<Provider>("codex");
  const [general, setGeneral] = useState(true);
  const [appearance, setAppearance] = useState(currentTheme);
  const [appearancePending, setAppearancePending] = useState(false);
  const [appearanceError, setAppearanceError] = useState("");
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const [data, setData] = useState<ProvidersResponse>();
  const [drafts, setDrafts] = useState<Partial<Record<Provider, ProviderSettings>>>({});
  const [statuses, setStatuses] = useState<Partial<Record<Provider, ProviderStatus>>>({});
  const [checking, setChecking] = useState<Provider | null>(null);
  const [pending, setPending] = useState(false);
  const dialog = useModal(close, pending || appearancePending);
  const [error, setError] = useState("");
  const saved = data?.[provider].settings;
  const draft = drafts[provider] ?? saved;
  const login = data?.[provider].login;
  const status = statuses[provider];
  const dirty = !!saved && !!draft && JSON.stringify(saved) !== JSON.stringify(draft);
  const connected = !!status?.signedIn;

  useEffect(() => {
    void api<ProvidersResponse>("/providers").then(setData).catch((failure) => setError(errorText(failure)));
  }, []);

  useEffect(() => {
    const system = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(system.matches);
    system.addEventListener("change", update);
    return () => system.removeEventListener("change", update);
  }, []);

  async function changeAppearance(theme: Theme) {
    setAppearancePending(true);
    setAppearanceError("");
    try { await setTheme(theme); }
    catch (failure) { setAppearanceError(errorText(failure)); }
    finally {
      setAppearance(currentTheme());
      setAppearancePending(false);
    }
  }

  async function refresh(kind: Provider) {
    const id = ++probeIds.current[kind];
    setChecking(kind);
    try {
      const result = await api<ProviderStatus>(`/providers/${kind}/status`);
      if (probeIds.current[kind] === id) setStatuses((previous) => ({ ...previous, [kind]: result }));
    } catch (failure) {
      if (probeIds.current[kind] === id) setError(errorText(failure));
    } finally {
      if (probeIds.current[kind] === id) setChecking((previous) => previous === kind ? null : previous);
    }
  }

  const loaded = !!data;
  useEffect(() => {
    if (loaded && !general) void refresh(provider);
  }, [loaded, provider, general]);

  function setLogin(kind: Provider, result: LoginState) {
    setData((previous) => previous && { ...previous, [kind]: { ...previous[kind], login: result } });
  }

  const loginPending = login?.status === "waiting";
  useEffect(() => {
    if (!loginPending) return;
    let stopped = false;
    let timer = setTimeout(poll, 900);
    async function poll() {
      try {
        const result = await api<LoginState>(`/providers/${provider}/login`);
        if (stopped) return;
        setLogin(provider, result);
        if (result.status === "waiting") timer = setTimeout(poll, 900);
        else {
          onChanged();
          void refresh(provider);
        }
      } catch (failure) { if (!stopped) setError(errorText(failure)); }
    }
    return () => { stopped = true; clearTimeout(timer); };
  }, [provider, loginPending, onChanged]);

  function change(fields: Partial<ProviderSettings>) {
    if (!draft) return;
    setError("");
    setDrafts((previous) => ({ ...previous, [provider]: { ...draft, ...fields } }));
  }

  async function save() {
    if (!draft || !dirty) return;
    setPending(true);
    setError("");
    try {
      const result = await api<ProviderSettings>(`/providers/${provider}/settings`, draft);
      setData((previous) => previous && { ...previous, [provider]: { settings: result, login: { status: "idle" } } });
      setDrafts((previous) => ({ ...previous, [provider]: undefined }));
      onChanged();
      void refresh(provider);
    } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }

  async function signIn(cancel = false) {
    setPending(true);
    setError("");
    try {
      const result = await api<LoginState>(`/providers/${provider}/${cancel ? "cancel-login" : "login"}`, {});
      setLogin(provider, result);
      if (result.status !== "waiting") {
        onChanged();
        void refresh(provider);
      }
    } catch (failure) { setError(errorText(failure)); }
    finally { setPending(false); }
  }

  const providerStatus = !saved?.enabled ? "Disabled"
    : checking === provider || !status ? "Checking…"
    : status.error ? "Connection failed"
    : !status.available ? "CLI not found"
    : connected ? "Connected" : "Not signed in";

  return <dialog className="settings-dialog" aria-labelledby="settings-title" {...dialog}>
    <header className="settings-header">
      <h2 id="settings-title">Settings</h2>
      <button type="button" className="icon-button" aria-label="Close settings" disabled={pending || appearancePending}
        onClick={() => dialog.ref.current?.close()}><X size={18} /></button>
    </header>
    <div className="settings-body">
      <nav className="settings-nav" aria-label="Settings sections">
        <button type="button" aria-current={general ? "page" : undefined} disabled={pending} onClick={() => setGeneral(true)}>
          <Monitor size={17} /><span>General</span>
        </button>
        <h3>Providers</h3>
        {providers.map((kind) => <button type="button" key={kind} aria-current={!general && provider === kind ? "page" : undefined}
          disabled={pending} onClick={() => { setGeneral(false); select(kind); }}>
          <ProviderMark provider={kind} small /><span>{providerName[kind]}</span>
        </button>)}
      </nav>
      <div className="settings-detail">
        {general ? <section className="general-settings">
          <h3>General</h3>
          <div className="settings-row">
            <strong>Appearance</strong>
            <div className="segments" role="group" aria-label="Appearance">
              {themes.map((theme) => <button type="button" key={theme} aria-pressed={appearance === theme}
                disabled={appearancePending} onClick={() => void changeAppearance(theme)}>
                {theme === "system" ? `System${appearance === "system" ? systemDark ? " (Dark)" : " (Light)" : ""}` : theme === "light" ? "Light" : "Dark"}
              </button>)}
            </div>
          </div>
          {appearanceError && <p className="provider-error" role="alert">{appearanceError}</p>}
          <h4>Keyboard shortcuts</h4>
          <dl className="settings-shortcuts">
            <div><dt>New thread</dt><dd><kbd>{modifier}N</kbd></dd></div>
            <div><dt>Open project</dt><dd><kbd>{modifier}O</kbd></dd></div>
            <div><dt>Toggle sidebar</dt><dd><kbd>{modifier === "⌘" ? "⌘⇧" : "Ctrl+Shift+"}S</kbd></dd></div>
            <div><dt>Open settings</dt><dd><kbd>{modifier},</kbd></dd></div>
          </dl>
        </section> : draft ? <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <div className="settings-provider">
            <ProviderMark provider={provider} />
            <div><h3>{providerName[provider]}</h3><p>{provider === "codex" ? "Codex app-server" : "Antigravity ACP"}</p></div>
            <label className="provider-toggle"><input type="checkbox" role="switch" className={switchFallback} {...{ switch: "" }} checked={draft.enabled}
              onChange={(event) => change({ enabled: event.target.checked })} disabled={pending || loginPending} /> Enabled</label>
          </div>
          <section className="provider-auth" aria-label="Subscription authentication">
            <div className="provider-auth-head"><h4>Subscription authentication</h4>
              <span className={`provider-status${providerStatus === "Connected" ? " connected" : ""}`}>{providerStatus}</span></div>
            <p>{connected && status?.authentication
              ? `${authNames[status.authentication.type] ?? status.authentication.type}${status.authentication.plan ? " · " + status.authentication.plan : ""}`
              : "Uses the sign-in stored by the local CLI."}</p>
            {status?.error && <p className="provider-error" role="alert">{status.error}</p>}
            {provider === "antigravity" && <label className="auth-method">
              Account type <select value={draft.googleMethod} disabled={pending || loginPending}
                onChange={(event) => change({ googleMethod: event.target.value as ProviderSettings["googleMethod"] })}>
                <option value="oauth-personal">Personal Google Account</option>
                <option value="oauth-business">Gemini Enterprise</option>
              </select>
            </label>}
            {login?.status === "waiting" ? <>
              <p role="status">Finish sign-in in your browser, then return to Baton.</p>
              <div className="provider-actions">
                {!!login.url && <a className="button primary" href={login.url} target="_blank" rel="noreferrer">Continue in browser <ArrowUpRight size={14} /></a>}
                <button type="button" className="button" disabled={pending} onClick={() => void signIn(true)}>Cancel sign-in</button>
              </div>
            </> : <div className="provider-actions">
              <button type="button" className="button" disabled={pending || dirty || !saved?.enabled} onClick={() => void signIn()}>
                {provider === "codex" ? (status?.authentication?.type === "chatgpt" ? "Sign in again" : "Sign in with ChatGPT")
                  : draft.googleMethod === "oauth-business" ? "Sign in with Gemini Enterprise" : "Sign in with Google"}
              </button>
              <button type="button" className="button" disabled={pending || dirty || checking === provider || !saved?.enabled}
                onClick={() => { setError(""); void refresh(provider); }}>
                {checking === provider ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />} Check connection
              </button>
            </div>}
            {dirty && <p className="settings-hint">Save changes before signing in or checking the connection.</p>}
            {login?.status === "failed" && <p className="provider-error" role="alert">{login.error}</p>}
          </section>
          <div className="settings-fields">
            <label>CLI executable <input autoComplete="off" value={draft.executable} title="Optional absolute path to the CLI"
              placeholder={provider === "codex" ? "Use codex from PATH" : "Use agy from PATH"} disabled={pending || loginPending}
              onChange={(event) => change({ executable: event.target.value })} /></label>
            <label>{provider === "codex" ? "Codex home" : "Gemini directory"} <input autoComplete="off" value={draft.home} title="Optional absolute path to the configuration directory"
              placeholder={provider === "codex" ? "~/.codex" : "~/.gemini"} disabled={pending || loginPending}
              onChange={(event) => change({ home: event.target.value })} /></label>
            {provider === "antigravity" && <label>Application data directory <input autoComplete="off" value={draft.appDataDir}
              placeholder="antigravity-cli" disabled={pending || loginPending}
              onChange={(event) => change({ appDataDir: event.target.value })} /></label>}
          </div>
          {error && <p className="provider-error" role="alert">{error}</p>}
          <div className="settings-footer"><button className="button primary" disabled={pending || loginPending || !dirty}>Save changes</button></div>
        </form> : error ? <p className="provider-error" role="alert">{error}</p> : <p className="settings-loading"><LoaderCircle className="spin" size={17} /> Loading providers…</p>}
      </div>
    </div>
  </dialog>;
}
