import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, ArrowUpRight, ChevronDown, ChevronRight, Code2, Copy, Download, Eye, KeyRound, Pencil, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { api } from "./client.ts";
import { ProviderMark } from "./Conversation.tsx";
import { Button, IconButton, Input, RadioChoices, Switch } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { useCopy, useNotify } from "./components/ui/Feedback.tsx";
import { providerIds, providerName, type ManagedMcpServer, type McpOAuthState, type McpProbeResponse, type McpProbeServerResult, type ProvidersResponse, type McpServerConfig, type McpServersResponse, type McpTransport, type Provider } from "./types.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const shortProvider: Record<Provider, string> = {
  codex: "Codex", antigravity: "Agy", claude: "Claude", deepseek: "DSH", pi: "Pi",
};
const transportOptions = [
  { value: "stdio", label: "Local command (stdio)", detail: "Launch a local executable via stdin/stdout." },
  { value: "http", label: "Remote URL (Streamable HTTP)", detail: "Connect to an HTTPS or local HTTP MCP endpoint." },
] as const;

type FormState = {
  editingId?: string;
  name: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  bearerTokenEnvVar: string;
  timeoutSeconds: string;
  kvText: string;
  enabledProviders: Provider[];
};

const emptyForm = (): FormState => ({
  name: "",
  transport: "stdio",
  command: "",
  argsText: "",
  cwd: "",
  url: "",
  bearerTokenEnvVar: "",
  timeoutSeconds: "",
  kvText: "",
  enabledProviders: [...providerIds],
});

function recordToLines(record?: Record<string, string>): string {
  if (!record) return "";
  return Object.entries(record).map(([k, v]) => `${k}=${v}`).join("\n");
}

function linesToRecord(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function configToForm(server: ManagedMcpServer, rawConfig: McpServerConfig): FormState {
  const enabledProviders = providerIds.filter((p) => server.bindings[p].enabled);
  if (rawConfig.transport === "stdio") {
    return {
      editingId: server.id,
      name: server.name,
      transport: "stdio",
      command: rawConfig.command,
      argsText: (rawConfig.args ?? []).join("\n"),
      cwd: rawConfig.cwd ?? "",
      url: "",
      bearerTokenEnvVar: "",
      timeoutSeconds: rawConfig.timeoutSeconds ? String(rawConfig.timeoutSeconds) : "",
      kvText: recordToLines(rawConfig.env),
      enabledProviders,
    };
  }
  return {
    editingId: server.id,
    name: server.name,
    transport: "http",
    command: "",
    argsText: "",
    cwd: "",
    url: rawConfig.url,
    bearerTokenEnvVar: rawConfig.bearerTokenEnvVar ?? "",
    timeoutSeconds: rawConfig.timeoutSeconds ? String(rawConfig.timeoutSeconds) : "",
    kvText: recordToLines(rawConfig.headers),
    enabledProviders,
  };
}

function formToConfig(form: FormState): McpServerConfig {
  const timeout = form.timeoutSeconds.trim() ? Number(form.timeoutSeconds.trim()) : undefined;
  const timeoutSeconds = timeout && Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : undefined;
  if (form.transport === "stdio") {
    const args = form.argsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return {
      transport: "stdio",
      command: form.command.trim(),
      ...(args.length ? { args } : {}),
      ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
      ...(linesToRecord(form.kvText) ? { env: linesToRecord(form.kvText) } : {}),
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
    };
  }
  return {
    transport: "http",
    url: form.url.trim(),
    ...(linesToRecord(form.kvText) ? { headers: linesToRecord(form.kvText) } : {}),
    ...(form.bearerTokenEnvVar.trim() ? { bearerTokenEnvVar: form.bearerTokenEnvVar.trim() } : {}),
    ...(timeoutSeconds ? { timeoutSeconds } : {}),
  };
}

function configSummary(config: McpServerConfig): string {
  if (config.transport === "http") return config.url;
  return [config.command, ...(config.args ?? [])].join(" ");
}

function connectionTone(live?: McpProbeServerResult) {
  if (!live) return undefined;
  if (live.status === "connected") return "connected";
  return live.status === "needs-auth" ? "warning" : "error";
}

export function McpSettings({ onPendingChange, providers }: {
  providers: ProvidersResponse;
  onPendingChange?: (pending: boolean) => void;
}) {
  const notify = useNotify();
  const copy = useCopy();
  const [data, setData] = useState<McpServersResponse>();
  const [probes, setProbes] = useState<McpProbeResponse>({});
  const [checking, setChecking] = useState<Partial<Record<Provider, boolean>>>({});
  const probing = Object.values(checking).some(Boolean);
  const requests = useRef(new Map<Provider, symbol>());
  const [oauthStates, setOauthStates] = useState<Record<string, McpOAuthState>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedTab, setTab] = useState<"managed" | "unmanaged">();
  const tab = selectedTab ?? (data?.unmanaged.length && !data.servers.length ? "unmanaged" : "managed");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonProviders, setJsonProviders] = useState<Provider[]>([...providerIds]);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    onPendingChange?.(busyKey !== null);
    return () => onPendingChange?.(false);
  }, [busyKey, onPendingChange]);

  const runProbe = useCallback(async (targets: Provider[], force = true) => {
    await Promise.all(targets.map(async (provider) => {
      const request = Symbol();
      requests.current.set(provider, request);
      setChecking(prev => ({ ...prev, [provider]: true }));
      let result;
      try {
        const response = await api<McpProbeResponse>("/mcp/probe", { providers: [provider], force });
        result = response[provider];
      } catch (failure) {
        result = { provider, checkedAt: Date.now(), servers: {}, error: errorText(failure) };
      }
      if (!mounted.current || requests.current.get(provider) !== request) return;
      setProbes(prev => ({ ...prev, [provider]: result }));
      setChecking(prev => ({ ...prev, [provider]: false }));
    }));
  }, []);

  const load = useCallback(async (force = true) => {
    setLoading(true);
    setLoadError("");
    try {
      const next = await api<McpServersResponse>("/mcp/servers");
      if (!mounted.current) return;
      setData(next);
      const targets = providerIds.filter(provider => providers[provider].settings.enabled && (
        next.servers.some(server => server.bindings[provider].nativePresent)
        || next.unmanaged.some(entry => entry.providers.some(item => item.provider === provider))
      ));
      void runProbe(targets, force);
    } catch (failure) {
      if (mounted.current) setLoadError(errorText(failure));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [providers, runProbe]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let cancelled = false;
    void api<Record<string, McpOAuthState>>("/mcp/oauth/pending").then(pending => {
      if (!cancelled) setOauthStates(prev => ({ ...pending, ...prev }));
    }).catch(failure => notify({ title: "Could not restore sign-ins", description: errorText(failure), type: "error" }));
    return () => { cancelled = true; };
  }, [notify]);

  const waitingKeys = useMemo(() => (
    Object.entries(oauthStates)
      .filter(([, state]) => state.status === "waiting")
      .map(([key]) => key)
  ), [oauthStates]);

  useEffect(() => {
    if (!waitingKeys.length) return;
    let cancelled = false;
    const timer = setInterval(() => {
      for (const key of waitingKeys) {
        const colon = key.indexOf(":");
        const provider = key.slice(0, colon) as Provider;
        const serverName = key.slice(colon + 1);
        const qs = new URLSearchParams({ provider, serverName });
        void api<McpOAuthState>(`/mcp/oauth/status?${qs}`).then((next) => {
          if (cancelled || !mounted.current) return;
          setOauthStates((prev) => ({ ...prev, [key]: next }));
          if (next.status === "succeeded") {
            notify({ title: `Signed in to ${serverName} (${providerName[provider]})` });
            void runProbe([provider], true);
          } else if (next.status === "failed") {
            notify({ title: `OAuth failed for ${serverName}`, description: next.error, type: "error" });
          }
        }).catch(failure => {
          if (!cancelled) setOauthStates(prev => ({ ...prev, [key]: { status: "failed", error: errorText(failure) } }));
        });
      }
    }, 1_200);
    return () => { cancelled = true; clearInterval(timer); };
  }, [notify, runProbe, waitingKeys]);

  const startOAuth = useCallback(async (provider: Provider, serverName: string) => {
    const key = `${provider}:${serverName}`;
    try {
      const state = await api<McpOAuthState>("/mcp/oauth/login", { provider, serverName });
      setOauthStates((prev) => ({ ...prev, [key]: state }));
      if (state.status === "failed") {
        notify({ title: `Could not start OAuth for ${serverName}`, description: state.error, type: "error" });
      }
    } catch (failure) {
      notify({ title: "Could not start OAuth", description: errorText(failure), type: "error" });
    }
  }, [notify]);

  const cancelOAuth = useCallback(async (provider: Provider, serverName: string) => {
    const key = `${provider}:${serverName}`;
    try {
      const state = await api<McpOAuthState>("/mcp/oauth/cancel", { provider, serverName });
      setOauthStates((prev) => ({ ...prev, [key]: state }));
    } catch (failure) {
      notify({ title: "Could not cancel OAuth", description: errorText(failure), type: "error" });
    }
  }, [notify]);

  const runAction = useCallback(async (key: string, fn: () => Promise<void>, successTitle?: string) => {
    setBusyKey(key);
    try {
      await fn();
      await load(false);
      if (successTitle) notify({ title: successTitle });
    } catch (failure) {
      await load();
      notify({ title: "MCP action failed", description: errorText(failure), type: "error" });
    } finally {
      setBusyKey(null);
    }
  }, [load, notify]);

  const filteredManaged = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.servers ?? [];
    if (!q) return list;
    return list.filter((s) => s.name.toLowerCase().includes(q) || configSummary(s.config).toLowerCase().includes(q));
  }, [data, query]);

  const filteredUnmanaged = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.unmanaged ?? [];
    if (!q) return list;
    return list.filter((s) => s.name.toLowerCase().includes(q) || s.providers.some((p) => configSummary(p.config).toLowerCase().includes(q)));
  }, [data, query]);

  const driftedCount = useMemo(() => {
    let count = 0;
    for (const s of data?.servers ?? []) {
      for (const p of providerIds) if (s.bindings[p].status === "drifted") count++;
    }
    return count;
  }, [data]);

  const adoptableUnmanagedCount = useMemo(() => (
    (data?.unmanaged ?? []).filter((u) => u.providers.some((p) => !p.readonly)).length
  ), [data]);

  async function submitForm() {
    if (!form) return;
    const config = formToConfig(form);
    if (form.editingId) {
      const id = form.editingId;
      await runAction(`save:${id}`, async () => {
        const res = await api<{ drifted: Provider[]; unsupported: Provider[] }>(`/mcp/servers/${id}/update`, {
          name: form.name.trim(),
          config,
        });
        setForm(null);
        const notes: string[] = [];
        if (res.drifted.length) notes.push(`drifted on ${res.drifted.map((p) => providerName[p]).join(", ")}`);
        if (res.unsupported.length) notes.push(`unsupported on ${res.unsupported.map((p) => providerName[p]).join(", ")}`);
        notify({ title: `Updated ${form.name.trim()}`, ...(notes.length ? { description: notes.join("; ") } : {}) });
      });
    } else {
      await runAction("create", async () => {
        const res = await api<{ id: string; drifted: Provider[]; unsupported: Provider[] }>("/mcp/servers", {
          name: form.name.trim(),
          config,
          enabledProviders: form.enabledProviders,
        });
        setForm(null);
        setTab("managed");
        setExpandedId(res.id);
        notify({
          title: `Added ${form.name.trim()}`,
          ...(res.drifted.length ? { description: `Skipped existing manual config on ${res.drifted.map((p) => providerName[p]).join(", ")}.` } : {}),
        });
      });
    }
  }

  async function openEdit(server: ManagedMcpServer, revealSecrets = false) {
    if (!revealSecrets) {
      setForm(configToForm(server, server.config));
      return;
    }
    setBusyKey(`reveal:${server.id}`);
    try {
      const revealed = await api<{ config: McpServerConfig }>(`/mcp/servers/${server.id}/reveal`, {});
      setForm(configToForm(server, revealed.config));
    } catch (failure) {
      notify({ title: "Could not reveal secrets", description: errorText(failure), type: "error" });
    } finally {
      setBusyKey(null);
    }
  }

  function renderOAuthControl(provider: Provider, serverName: string, live?: McpProbeServerResult) {

    const key = `${provider}:${serverName}`;
    const state = oauthStates[key];
    if (provider === "codex" || provider === "pi" || provider === "claude") {
      if (state?.status === "waiting") {
        return <>
          <span role="status">Waiting for authorization…</span>
          {state.url && <DesktopLink className="button ghost manage-mini-btn" href={state.url}>Open browser <ArrowUpRight size={12} /></DesktopLink>}
          <Button variant="ghost" className="manage-mini-btn" onClick={() => void cancelOAuth(provider, serverName)}>Cancel</Button>
        </>;
      }
      return <>
        <Button variant={live?.status === "needs-auth" ? "primary" : "ghost"} className="manage-mini-btn"
          onClick={() => void startOAuth(provider, serverName)}>
          <KeyRound size={12} aria-hidden="true" /> Reauthorize
        </Button>
        {state?.status === "failed" && <span role="alert" className="provider-error">{state.error}</span>}
      </>;
    }
    if (provider === "antigravity" && live?.status !== "connected") {
      const { profileDirectory, settings } = providers.antigravity;
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const command = quote(settings.executable || "agy") + " --gemini-dir " + quote(profileDirectory) + " --app-data-dir antigravity-cli";
      return <>
        <span>In Terminal, run the command, then select {serverName} → Authenticate in /mcp.</span>
        <Button variant="ghost" className="manage-mini-btn" onClick={() => void copy(command, "Copied Antigravity command")}>
          <Copy size={12} /> Copy command
        </Button>
      </>;
    }
    return null;
  }

  function connection(provider: Provider, name: string) {
    const probe = probes[provider];
    if (!providers[provider].settings.enabled) return { label: "Provider off" };
    if (checking[provider]) return { label: "Checking…" };
    if (!probe) return { label: "Unchecked" };
    const live = probe.servers[name];
    if (!live) return { label: probe.error ? "Check failed" : "Not detected", error: probe.error || "The provider did not report this server." };
    const label = live.status === "connected" ? `Connected · ${live.tools} tools`
      : live.status === "needs-auth" ? "Authorization required" : "Connection failed";
    return { label, live, error: live.error };
  }

  if (loading && !data) return <p role="status" className="settings-help">Loading MCP servers…</p>;
  if (loadError && !data) {
    return <section className="settings-card">
      <p className="provider-error" role="alert">{loadError}</p>
      <div className="provider-actions"><Button onClick={() => void load()}>Retry</Button></div>
    </section>;
  }
  if (!data) return null;

  const signIns = providerIds.flatMap(provider => {
    if (!providers[provider].settings.enabled || provider === "deepseek" || provider === "antigravity") return [];
    const names = new Set([
      ...data.servers.filter(server => server.bindings[provider].nativePresent).map(server => server.name),
      ...data.unmanaged.filter(entry => entry.providers.some(item => item.provider === provider)).map(entry => entry.name),
    ]);
    return [...names].filter(name => connection(provider, name).live?.status === "needs-auth"
      || oauthStates[provider + ":" + name]?.status === "waiting").map(name => ({ provider, name }));
  });

  return <div className="manage-stack">
    {loadError && <p role="alert" className="provider-error">{loadError}</p>}
    <section className="settings-card">
      <div className="settings-card-head">
        <h3>Central MCP Registry</h3>
        <div className="manage-inline-actions">
          <Button variant="primary" className="manage-mini-btn" disabled={busyKey !== null}
            onClick={() => { setJsonOpen(false); setForm(emptyForm()); }}>
            <Plus size={13} aria-hidden="true" /> Add
          </Button>
          <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
            onClick={() => { setForm(null); setJsonOpen((v) => !v); }}>
            <Code2 size={13} aria-hidden="true" /> Import JSON
          </Button>
          {adoptableUnmanagedCount > 0 && (
            <Button variant="ghost" className="manage-mini-btn" loading={busyKey === "discover"} disabled={busyKey !== null}
              onClick={() => void runAction("discover", async () => {
                const res = await api<{ imported: string[] }>("/mcp/discover-import", {});
                notify({ title: `Imported ${res.imported.length} existing MCP servers` });
                setTab("managed");
              })}>
              <Download size={13} aria-hidden="true" /> Adopt existing ({adoptableUnmanagedCount})
            </Button>
          )}
          <Button variant="ghost" className="manage-mini-btn" loading={probing} disabled={loading || probing || busyKey !== null}
            onClick={() => void load()}>
            <Activity size={13} aria-hidden="true" /> Check health
          </Button>
        </div>
      </div>
      {signIns.length > 0 && <div className="mcp-provider-grid">
        <strong>Authorization required</strong>
        {signIns.map(({ provider, name }) => <div key={provider + ":" + name} className="mcp-provider-row">
          <div className="mcp-provider-left"><ProviderMark provider={provider} small />{providerName[provider]} · {name}</div>
          <div className="mcp-provider-right">{renderOAuthControl(provider, name, probes[provider]?.servers[name])}</div>
        </div>)}
      </div>}
      {driftedCount > 0 && <p className="settings-help">{driftedCount} provider configurations have external edits.</p>}
    </section>

    {form && (
      <section className="settings-card">
        <div className="settings-card-head">
          <h3>{form.editingId ? `Edit ${form.name}` : "Add MCP server"}</h3>
          <div className="manage-inline-actions">
            {form.editingId && (
              <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                onClick={() => {
                  const target = data.servers.find((s) => s.id === form.editingId);
                  if (target) void openEdit(target, true);
                }}>
                <Eye size={13} aria-hidden="true" /> Reveal secrets
              </Button>
            )}
            <Button variant="ghost" disabled={busyKey !== null} onClick={() => setForm(null)}>Cancel</Button>
          </div>
        </div>
        <form className="manage-form-grid" onSubmit={(event) => { event.preventDefault(); void submitForm(); }}>
          <div className="manage-form-two">
            <div className="manage-field">
              <label htmlFor="mcp-name">Server name</label>
              <Input id="mcp-name" value={form.name} placeholder="e.g. context7" disabled={busyKey !== null}
                onChange={(e) => setForm({ ...form, name: e.currentTarget.value })} />
            </div>
            <div className="manage-field">
              <label htmlFor="mcp-timeout">Timeout (seconds, optional)</label>
              <Input id="mcp-timeout" type="number" min={1} max={3600} value={form.timeoutSeconds} placeholder="30" disabled={busyKey !== null}
                onChange={(e) => setForm({ ...form, timeoutSeconds: e.currentTarget.value })} />
            </div>
          </div>
          <RadioChoices label="Transport" className="radio-cards" value={form.transport} options={transportOptions}
            disabled={busyKey !== null} onChange={(transport) => setForm({ ...form, transport })} />
          {form.transport === "stdio" ? <>
            <div className="manage-form-two">
              <div className="manage-field">
                <label htmlFor="mcp-cmd">Command</label>
                <Input id="mcp-cmd" value={form.command} placeholder="/usr/local/bin/my-mcp" disabled={busyKey !== null}
                  onChange={(e) => setForm({ ...form, command: e.currentTarget.value })} />
              </div>
              <div className="manage-field">
                <label htmlFor="mcp-cwd">Working directory (optional)</label>
                <Input id="mcp-cwd" value={form.cwd} placeholder="/path/to/dir" disabled={busyKey !== null}
                  onChange={(e) => setForm({ ...form, cwd: e.currentTarget.value })} />
              </div>
            </div>
            <div className="manage-field">
              <label htmlFor="mcp-args">Arguments (one per line)</label>
              <textarea id="mcp-args" className="manage-textarea" rows={3} value={form.argsText} disabled={busyKey !== null}
                placeholder={"serve\n--mcp"} onChange={(e) => setForm({ ...form, argsText: e.currentTarget.value })} />
            </div>
            <div className="manage-field">
              <label htmlFor="mcp-kv">Environment variables (KEY=VALUE, one per line)</label>
              <textarea id="mcp-kv" className="manage-textarea" rows={3} value={form.kvText} disabled={busyKey !== null}
                placeholder={"API_KEY=${MY_API_KEY}"} onChange={(e) => setForm({ ...form, kvText: e.currentTarget.value })} />
            </div>
          </> : <>
            <div className="manage-form-two">
              <div className="manage-field">
                <label htmlFor="mcp-url">Server URL</label>
                <Input id="mcp-url" value={form.url} placeholder="https://example.com/mcp" disabled={busyKey !== null}
                  onChange={(e) => setForm({ ...form, url: e.currentTarget.value })} />
              </div>
              <div className="manage-field">
                <label htmlFor="mcp-bearer">Bearer token env var (optional)</label>
                <Input id="mcp-bearer" value={form.bearerTokenEnvVar} placeholder="MY_MCP_TOKEN" disabled={busyKey !== null}
                  onChange={(e) => setForm({ ...form, bearerTokenEnvVar: e.currentTarget.value })} />
              </div>
            </div>
            <div className="manage-field">
              <label htmlFor="mcp-kv">HTTP headers (Key=Value, one per line)</label>
              <textarea id="mcp-kv" className="manage-textarea" rows={3} value={form.kvText} disabled={busyKey !== null}
                placeholder={"x-api-key=${EXA_API_KEY}"} onChange={(e) => setForm({ ...form, kvText: e.currentTarget.value })} />
            </div>
          </>}
          {!form.editingId && (
            <div className="manage-checkbox-row">
              <span className="settings-help">Sync to providers:</span>
              {providerIds.map((provider) => (
                <label key={provider} className="manage-check-chip">
                  <input type="checkbox" checked={form.enabledProviders.includes(provider)} disabled={busyKey !== null}
                    onChange={(e) => setForm({
                      ...form,
                      enabledProviders: e.target.checked
                        ? [...new Set([...form.enabledProviders, provider])]
                        : form.enabledProviders.filter((p) => p !== provider),
                    })} />
                  <span>{providerName[provider]}</span>
                </label>
              ))}
            </div>
          )}
          <div className="provider-actions">
            <Button type="submit" variant="primary" loading={busyKey === "create" || busyKey?.startsWith("save:")}
              disabled={!form.name.trim() || (form.transport === "stdio" ? !form.command.trim() : !form.url.trim()) || busyKey !== null}>
              {form.editingId ? "Save & sync" : "Add & sync"}
            </Button>
          </div>
        </form>
      </section>
    )}

    {jsonOpen && (
      <section className="settings-card">
        <div className="settings-card-head">
          <h3>Import mcpServers JSON</h3>
          <Button variant="ghost" disabled={busyKey !== null} onClick={() => setJsonOpen(false)}>Close</Button>
        </div>
        <div className="manage-form-grid">
          <textarea className="manage-textarea" rows={6} value={jsonText} disabled={busyKey !== null}
            placeholder={'{\n  "mcpServers": {\n    "my-server": { "command": "npx", "args": ["-y", "my-mcp"] }\n  }\n}'}
            onChange={(e) => setJsonText(e.currentTarget.value)} />
          <div className="manage-checkbox-row">
            <span className="settings-help">Enable on:</span>
            {providerIds.map((provider) => (
              <label key={provider} className="manage-check-chip">
                <input type="checkbox" checked={jsonProviders.includes(provider)} disabled={busyKey !== null}
                  onChange={(e) => setJsonProviders((prev) => e.target.checked ? [...new Set([...prev, provider])] : prev.filter((p) => p !== provider))} />
                <span>{providerName[provider]}</span>
              </label>
            ))}
          </div>
          <div className="provider-actions">
            <Button variant="primary" loading={busyKey === "import-json"} disabled={!jsonText.trim() || busyKey !== null}
              onClick={() => void runAction("import-json", async () => {
                const res = await api<{ created: string[]; updated: string[] }>("/mcp/import-json", {
                  json: jsonText, enabledProviders: jsonProviders,
                });
                setTab("managed");
                setJsonText("");
                setJsonOpen(false);
                notify({ title: `Imported ${res.created.length + res.updated.length} MCP servers` });
              })}>Import &amp; sync</Button>
          </div>
        </div>
      </section>
    )}

    <div className="manage-toolbar">
      <div className="manage-tabs" role="tablist" aria-label="MCP server groups">
        <button type="button" role="tab" aria-selected={tab === "managed"} onClick={() => setTab("managed")}>
          Managed <small>{data.servers.length}</small>
        </button>
        <button type="button" role="tab" aria-selected={tab === "unmanaged"} onClick={() => setTab("unmanaged")}>
          Native (unmanaged) <small>{data.unmanaged.length}</small>
        </button>
      </div>
      <Input type="search" className="manage-search" value={query} placeholder="Filter MCP servers…"
        aria-label="Filter MCP servers" onChange={(e) => setQuery(e.currentTarget.value)} />
    </div>

    {tab === "managed" && (
      <section className="settings-card manage-list-card">
        {filteredManaged.length === 0 ? (
          <p className="settings-help">
            {data.servers.length
              ? "No managed MCP servers match this filter."
              : adoptableUnmanagedCount > 0
                ? "No MCP servers are centrally managed yet. Click “Adopt existing” above to import your current provider configurations without modifying them."
                : "No MCP servers configured yet. Click Add or Import JSON to create one."}
          </p>
        ) : (
          <ul className="manage-list">
            {filteredManaged.map((server) => {
              const expanded = expandedId === server.id;
              const serverDrifted = providerIds.filter((p) => server.bindings[p].status === "drifted");
              return <li key={server.id} className="manage-item">
                <div className="manage-item-row">
                  <div className="manage-item-main">
                    <div className="manage-item-title">
                      <button type="button" className="mcp-server-name" aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : server.id)}>
                        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <Server size={14} aria-hidden="true" />
                        <strong>{server.name}</strong>
                      </button>
                      <span className="manage-badge">{server.config.transport}</span>
                      {serverDrifted.length > 0 && (
                        <span className="manage-badge" data-tone="warning">
                          <AlertTriangle size={11} aria-hidden="true" /> {serverDrifted.length} drifted
                        </span>
                      )}
                    </div>
                    <p className="manage-item-desc"><code>{configSummary(server.config)}</code></p>
                  </div>
                  <div className="manage-item-actions">
                    <IconButton label={`Edit ${server.name}`} disabled={busyKey !== null}
                      onClick={() => void openEdit(server, false)}><Pencil size={14} /></IconButton>
                    <IconButton label={`Delete ${server.name}`} disabled={busyKey !== null}
                      onClick={() => void runAction(`delete:${server.id}`, async () => {
                        await api(`/mcp/servers/${server.id}/delete`, { removeFromProviders: true });
                        if (expandedId === server.id) setExpandedId(null);
                      }, `Removed ${server.name}`)}><Trash2 size={14} /></IconButton>
                  </div>
                </div>
                {!expanded && <div className="provider-toggle-row" aria-live="polite">
                  {providerIds.map(provider => {
                    const binding = server.bindings[provider];
                    const { live, label } = connection(provider, server.name);
                    const synced = binding.status === "synced";
                    const status = synced ? label : binding.status === "disabled"
                      ? binding.nativePresent ? "Native · " + label : "Off"
                      : binding.status;
                    return <button key={provider} type="button" className="provider-toggle-chip"
                      data-provider={provider} data-state={synced ? live?.status : binding.status}
                      aria-expanded={false} onClick={() => setExpandedId(server.id)}>
                      <span>{shortProvider[provider]}</span>
                      <small>{synced && !live ? "On · " : ""}{status}</small>
                    </button>;
                  })}
                </div>}
                {expanded && (
                  <div className="mcp-detail-panel">
                    <div className="mcp-provider-grid">
                      {providerIds.map((provider) => {
                        const binding = server.bindings[provider];
                        const effective = binding.override ?? server.config;
                        const { live, label, error } = connection(provider, server.name);
                        const toggleKey = `bind:${server.id}:${provider}`;
                        const active = binding.nativePresent && providers[provider].settings.enabled;
                        const configLabel = binding.status === "synced" ? "Enabled"
                          : binding.status === "disabled" ? (binding.nativePresent ? "Native" : "Off") : binding.status;
                        const remote = (binding.nativeConfig ?? effective).transport === "http";
                        return <div key={provider} className="mcp-provider-row">
                          <div className="mcp-provider-left">
                            <Switch label={`Enable ${server.name} for ${providerName[provider]}`}
                              checked={binding.enabled} disabled={busyKey !== null || binding.status === "drifted" || (!binding.enabled && !!binding.unsupportedReason)}
                              onCheckedChange={enabled => void runAction(toggleKey, async () => {
                                const result = await api<{ status: string }>(`/mcp/servers/${server.id}/binding`, { provider, enabled });
                                if (result.status === "synced" || result.status === "disabled") {
                                  notify({ title: `${server.name} ${enabled ? "enabled" : "disabled"} for ${providerName[provider]}` });
                                }
                              })} />
                            <ProviderMark provider={provider} small />
                            <strong>{providerName[provider]}</strong>
                            <span className="manage-badge" role="status">{busyKey === toggleKey ? "Saving…" : configLabel}</span>
                            {binding.nativePresent && <span className="manage-badge" role="status"
                              data-tone={connectionTone(live) ?? (error ? "error" : undefined)}>
                              {label}
                            </span>}
                            {binding.override && <span className="manage-badge">override ({binding.override.transport})</span>}
                            {binding.unsupportedReason && <span className="settings-help">{binding.unsupportedReason}</span>}
                          </div>
                          <div className="mcp-provider-right">
                            {active && <Button variant="ghost" className="manage-mini-btn"
                              disabled={!!checking[provider] || !!busyKey} onClick={() => void runProbe([provider])}>
                              <RefreshCw size={12} /> Check connection
                            </Button>}
                            {active && remote && renderOAuthControl(provider, server.name, live)}
                            {binding.override && (
                              <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                                onClick={() => void runAction(`clear-ov:${server.id}:${provider}`, async () => {
                                  await api(`/mcp/servers/${server.id}/binding`, { provider, override: null, force: true });
                                }, `Cleared ${providerName[provider]} override`)}>Reset override</Button>
                            )}
                            {binding.status === "drifted" && <>
                              <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                                onClick={() => void runAction(`adopt-drift:${server.id}:${provider}`, async () => {
                                  await api(`/mcp/servers/${server.id}/resolve-drift`, { provider, resolution: "adopt-native" });
                                }, `Adopted external config from ${providerName[provider]}`)}>Adopt native</Button>
                              <Button variant="primary" className="manage-mini-btn" disabled={busyKey !== null}
                                onClick={() => void runAction(`overwrite-drift:${server.id}:${provider}`, async () => {
                                  await api(`/mcp/servers/${server.id}/resolve-drift`, { provider, resolution: "keep-central" });
                                }, `Synced central config to ${providerName[provider]}`)}>Overwrite native</Button>
                            </>}
                            {binding.status === "pending" && (
                              <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                                onClick={() => void runAction(`sync:${server.id}:${provider}`, async () => {
                                  await api("/mcp/sync", { serverId: server.id, provider });
                                }, `Synced ${server.name} to ${providerName[provider]}`)}>Sync now</Button>
                            )}
                          </div>
                          {active && error && <p className="provider-error" style={{ width: "100%", margin: 0 }}>{error}</p>}
                          {active && live?.toolNames && live.toolNames.length > 0 && (
                            <div className="mcp-tools-list" style={{ width: "100%" }}>
                              {live.toolNames.slice(0, 12).map((tool) => <code key={tool}>{tool}</code>)}
                              {live.tools > 12 && <small className="settings-help">+{live.tools - 12} more</small>}
                            </div>
                          )}
                          {binding.status === "drifted" && (
                            <div className="mcp-drift-diff" style={{ width: "100%" }}>
                              <div>
                                <small className="settings-help">Baton central</small>
                                <pre>{JSON.stringify(effective, null, 2)}</pre>
                              </div>
                              <div>
                                <small className="settings-help">Native file ({binding.targetFile})</small>
                                <pre>{JSON.stringify(binding.nativeConfig, null, 2)}</pre>
                              </div>
                            </div>
                          )}
                        </div>;
                      })}
                    </div>
                  </div>
                )}
              </li>;
            })}
          </ul>
        )}
      </section>
    )}

    {tab === "unmanaged" && (
      <section className="settings-card manage-list-card">
        {filteredUnmanaged.length === 0 ? (
          <p className="settings-help">All discovered native MCP servers are managed by Baton.</p>
        ) : (
          <ul className="manage-list">
            {filteredUnmanaged.map((entry) => {
              const allReadonly = entry.providers.every((p) => p.readonly);
              return <li key={entry.name} className="manage-item">
                <div className="manage-item-row">
                  <div className="manage-item-main">
                    <div className="manage-item-title">
                      <Server size={14} aria-hidden="true" />
                      <strong>{entry.name}</strong>
                    </div>
                    {entry.providers.map(({ provider, config, readonly }) => {
                      const { label, live, error } = connection(provider, entry.name);
                      const active = providers[provider].settings.enabled;
                      return <div key={provider} className="mcp-provider-row">
                        <div className="mcp-provider-left">
                          <ProviderMark provider={provider} small />
                          <strong>{shortProvider[provider]}</strong>
                          <span>{config.transport}{readonly ? " (plugin)" : ""}</span>
                          <span role="status" className="manage-badge" data-tone={connectionTone(live)}>{label}</span>
                        </div>
                        <div className="mcp-provider-right">
                          {active && <Button className="manage-mini-btn" variant="ghost" disabled={!!checking[provider]}
                            onClick={() => void runProbe([provider])}>Check connection</Button>}
                          {active && config.transport === "http" && renderOAuthControl(provider, entry.name, live)}
                        </div>
                        <code className="manage-item-desc">{configSummary(config)}</code>
                        {error && <p className="provider-error">{error}</p>}
                      </div>;
                    })}
                  </div>
                  <div className="manage-item-actions">
                    {!allReadonly && (
                      <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                        loading={busyKey === `adopt:${entry.name}`}
                        onClick={() => void runAction(`adopt:${entry.name}`, async () => {
                          await api("/mcp/discover-import", { names: [entry.name] });
                          setTab("managed");
                        }, `Adopted ${entry.name} into central registry`)}>
                        Manage in Baton
                      </Button>
                    )}
                  </div>
                </div>
              </li>;
            })}
          </ul>
        )}
      </section>
    )}
  </div>;
}
