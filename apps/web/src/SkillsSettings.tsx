import { useCallback, useEffect, useMemo, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { AlertTriangle, BookOpen, ExternalLink, FileText, Folder, FolderOpen, Link2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "./client.ts";
import { ProviderMark } from "./Conversation.tsx";
import { Button, IconButton, Input, RadioChoices } from "./components/ui/Controls.tsx";
import { useNotify } from "./components/ui/Feedback.tsx";
import { Collapsible } from "./components/ui/Overlays.tsx";
import { PathInput } from "./components/ui/PathInput.tsx";
import { providerIds, providerName, type ExternalSkill, type ManagedSkill, type Provider, type SkillPreviewResponse, type SkillProviderState, type SkillsManageResponse, type Thread } from "./types.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const shortProvider: Record<Provider, string> = {
  codex: "Codex", antigravity: "Agy", claude: "Claude", deepseek: "DSH", pi: "Pi",
};
const importModes = [
  { value: "link", label: "Symlink", detail: "Keep the folder in place and link it into the shared directory." },
  { value: "copy", label: "Copy", detail: "Duplicate the folder into the shared directory." },
] as const;

type Tab = "shared" | "external" | "system";

function providerButtonTitle(provider: Provider, state: SkillProviderState, sharedDir: string): string {
  const label = providerName[provider];
  if (state === "auto") return `${label} automatically loads skills from ${sharedDir}`;
  if (state === "linked") return `${label}: linked from shared directory (click to unlink)`;
  if (state === "copied") return `${label}: has an independent local copy (click to replace with shared symlink)`;
  return `${label}: not linked (click to link from shared directory)`;
}

export function SkillsSettings({ projectId, onPendingChange }: {
  projectId: Thread["projectId"];
  onPendingChange?: (pending: boolean) => void;
}) {
  const notify = useNotify();
  const desktop = isTauri();
  const [data, setData] = useState<SkillsManageResponse>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("shared");
  const [query, setQuery] = useState("");
  const [dirDraft, setDirDraft] = useState<string | undefined>();
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState("");
  const [importMode, setImportMode] = useState<"link" | "copy">("link");
  const [importProviders, setImportProviders] = useState<Provider[]>(["antigravity", "claude", "deepseek"]);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<SkillPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");

  useEffect(() => {
    onPendingChange?.(busyKey !== null);
    return () => onPendingChange?.(false);
  }, [busyKey, onPendingChange]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
      const next = await api<SkillsManageResponse>(`/skills/manage${qs}`);
      setData(next);
      setImportProviders((prev) => {
        const auto = new Set(next.autoProviders);
        const filtered = prev.filter((p) => !auto.has(p));
        return filtered.length ? filtered : providerIds.filter((p) => !auto.has(p));
      });
    } catch (failure) {
      setLoadError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load]);

  const openPreview = useCallback(async (path: string) => {
    if (previewPath === path) {
      setPreviewPath(null);
      setPreview(null);
      setPreviewError("");
      return;
    }
    setPreviewPath(path);
    setPreview(null);
    setPreviewError("");
    setPreviewLoading(true);
    try {
      const result = await api<SkillPreviewResponse>("/skills/read", {
        path,
        ...(projectId ? { projectId } : {}),
      });
      setPreview(result);
    } catch (failure) {
      setPreviewError(errorText(failure));
    } finally {
      setPreviewLoading(false);
    }
  }, [previewPath, projectId]);

  const runAction = useCallback(async (key: string, fn: () => Promise<void>, successTitle?: string) => {
    setBusyKey(key);
    try {
      await fn();
      await load();
      if (successTitle) notify({ title: successTitle });
    } catch (failure) {
      notify({ title: "Skill update failed", description: errorText(failure), type: "error" });
    } finally {
      setBusyKey(null);
    }
  }, [load, notify]);

  const managedProviders = useMemo(() => {
    if (!data) return [] as Provider[];
    const auto = new Set(data.autoProviders);
    return providerIds.filter((provider) => !auto.has(provider));
  }, [data]);

  const providerCounts = useMemo(() => {
    const counts = {} as Record<Provider, { linked: number; copied: number; off: number }>;
    for (const provider of providerIds) counts[provider] = { linked: 0, copied: 0, off: 0 };
    for (const skill of data?.skills ?? []) {
      for (const provider of providerIds) {
        const state = skill.providers[provider];
        if (state === "linked") counts[provider].linked++;
        else if (state === "copied") counts[provider].copied++;
        else if (state === "off") counts[provider].off++;
      }
    }
    return counts;
  }, [data]);

  const filteredShared = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.skills ?? [];
    if (!q) return list;
    return list.filter((s) => s.name.toLowerCase().includes(q) || s.dirName.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
  }, [data, query]);

  const { nonSystemExternal, systemExternal } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (s: ExternalSkill) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    const all = data?.externalSkills ?? [];
    return {
      nonSystemExternal: all.filter((s) => s.scope !== "system" && match(s)),
      systemExternal: all.filter((s) => s.scope === "system" && match(s)),
    };
  }, [data, query]);

  const effectiveDraft = dirDraft ?? (data && data.sharedDir !== data.defaultSharedDir ? data.sharedDir : "");
  const dirDirty = data !== undefined && dirDraft !== undefined
    && (dirDraft.trim() || data.defaultSharedDir) !== data.sharedDir;

  async function saveSharedDir() {
    if (!data || dirDraft === undefined) return;
    await runAction("settings", async () => {
      await api("/skills/settings", { sharedDir: dirDraft.trim() });
      setDirDraft(undefined);
    }, "Shared skills directory saved");
  }

  async function toggleSkill(skill: ManagedSkill, provider: Provider) {
    const state = skill.providers[provider];
    if (state === "auto") return;
    const enable = state !== "linked";
    const replaceCopy = state === "copied";
    await runAction(`toggle:${skill.dirName}:${provider}`, async () => {
      await api("/skills/toggle", { dirName: skill.dirName, provider, enabled: enable, replaceCopy });
    }, replaceCopy ? `Replaced copy with shared symlink for ${providerName[provider]}` : undefined);
  }

  async function openSkillPath(path: string, reveal = false) {
    try {
      await api("/skills/open", { path, reveal, ...(projectId ? { projectId } : {}) });
    } catch (failure) {
      notify({ title: reveal ? "Could not show in Finder" : "Could not open skill", description: errorText(failure), type: "error" });
    }
  }

  if (loading && !data) return <p role="status" className="settings-help">Loading skills…</p>;
  if (loadError && !data) {
    return <section className="settings-card">
      <p className="provider-error" role="alert">{loadError}</p>
      <div className="provider-actions"><Button onClick={() => void load()}>Retry</Button></div>
    </section>;
  }
  if (!data) return null;

  return <div className="manage-stack">
    <section className="settings-card">
      <div className="settings-card-head">
        <h3>Shared Skills Directory</h3>
        <div className="manage-inline-actions">
          <Button variant="ghost" disabled={busyKey !== null} onClick={() => setImportOpen((v) => !v)}>
            <Plus size={14} aria-hidden="true" /> Import
          </Button>
          <IconButton label="Refresh skills" disabled={loading || busyKey !== null} onClick={() => void load()}>
            <RefreshCw size={15} className={loading ? "spin" : undefined} />
          </IconButton>
        </div>
      </div>
      <p className="settings-help">
        <code>{data.sharedDir}</code>
        {data.autoProviders.length > 0 && <> · Auto-loaded by {data.autoProviders.map((p) => providerName[p]).join(" & ")}</>}
      </p>

      {managedProviders.length > 0 && data.skills.length > 0 && (
        <div className="skill-sync-strip">
          {managedProviders.map((provider) => {
            const c = providerCounts[provider];
            const needsLink = c.off > 0;
            const hasCopies = c.copied > 0;
            return <div key={provider} className="skill-sync-pill" data-provider={provider}>
              <ProviderMark provider={provider} small />
              <span><strong>{shortProvider[provider]}</strong> · {c.linked}/{data.skills.length}{hasCopies ? ` (${c.copied} copy)` : ""}</span>
              {needsLink && (
                <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                  onClick={() => void runAction(`sync:${provider}`, async () => {
                    const r = await api<{ linked: number; replaced: number }>("/skills/sync-provider", { provider, mode: "link-missing" });
                    notify({ title: `Linked ${r.linked} skills to ${providerName[provider]}` });
                  })}>Link all</Button>
              )}
              {hasCopies && (
                <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                  onClick={() => void runAction(`replace:${provider}`, async () => {
                    const r = await api<{ linked: number; replaced: number }>("/skills/sync-provider", { provider, mode: "replace-copies" });
                    notify({ title: `Synced ${providerName[provider]}`, description: `${r.linked} linked, ${r.replaced} copies replaced with symlinks.` });
                  })}>Replace copies</Button>
              )}
            </div>;
          })}
        </div>
      )}

      <Collapsible className="manage-collapsible" label={<><span>Directory settings</span><small>{data.sharedDir === data.defaultSharedDir ? "Default" : "Custom"}</small></>}>
        <div className="settings-fields">
          <PathInput label="Shared directory" value={effectiveDraft} placeholder={data.defaultSharedDir}
            browse="directory" disabled={busyKey !== null} onChange={(value) => setDirDraft(value)} />
          <p className="settings-help">Leave empty to use <code>{data.defaultSharedDir}</code>. Codex and Pi load that default automatically; other providers sync via symlinks.</p>
          {dirDirty && <div className="provider-actions">
            <Button variant="primary" loading={busyKey === "settings"} onClick={() => void saveSharedDir()}>Save directory</Button>
            <Button variant="ghost" disabled={busyKey !== null} onClick={() => setDirDraft(undefined)}>Cancel</Button>
          </div>}
        </div>
      </Collapsible>
    </section>

    {importOpen && (
      <section className="settings-card">
        <div className="settings-card-head">
          <h3>Import local skill</h3>
          <Button variant="ghost" disabled={busyKey !== null} onClick={() => setImportOpen(false)}>Close</Button>
        </div>
        <div className="settings-fields">
          <PathInput label="Skill folder (must contain SKILL.md)" value={importPath} placeholder="/path/to/my-skill"
            browse="directory" disabled={busyKey !== null} onChange={setImportPath} />
          <RadioChoices label="Import mode" className="radio-cards" value={importMode} options={importModes}
            disabled={busyKey !== null} onChange={setImportMode} />
          {managedProviders.length > 0 && (
            <div className="manage-checkbox-row">
              <span className="settings-help">Link to providers:</span>
              {managedProviders.map((provider) => (
                <label key={provider} className="manage-check-chip">
                  <input type="checkbox" checked={importProviders.includes(provider)} disabled={busyKey !== null}
                    onChange={(event) => setImportProviders((prev) => event.target.checked
                      ? [...new Set([...prev, provider])]
                      : prev.filter((item) => item !== provider))} />
                  <span>{providerName[provider]}</span>
                </label>
              ))}
            </div>
          )}
          <div className="provider-actions">
            <Button variant="primary" loading={busyKey === "import"} disabled={!importPath.trim() || busyKey !== null}
              onClick={() => void runAction("import", async () => {
                const res = await api<{ dirName: string; name: string }>("/skills/import", {
                  sourcePath: importPath.trim(),
                  mode: importMode,
                  enableProviders: importProviders,
                });
                setImportPath("");
                setImportOpen(false);
                notify({ title: `Imported $${res.name}` });
              })}>Import skill</Button>
          </div>
        </div>
      </section>
    )}

    <div className="manage-toolbar">
      <div className="manage-tabs" role="tablist" aria-label="Skill groups">
        <button type="button" role="tab" aria-selected={tab === "shared"} onClick={() => setTab("shared")}>
          Shared <small>{data.skills.length}</small>
        </button>
        <button type="button" role="tab" aria-selected={tab === "external"} onClick={() => setTab("external")}>
          Project &amp; Provider <small>{data.externalSkills.filter((s) => s.scope !== "system").length}</small>
        </button>
        <button type="button" role="tab" aria-selected={tab === "system"} onClick={() => setTab("system")}>
          Built-in <small>{data.externalSkills.filter((s) => s.scope === "system").length}</small>
        </button>
      </div>
      <Input type="search" className="manage-search" value={query} placeholder="Filter skills…"
        aria-label="Filter skills" onChange={(event) => setQuery(event.currentTarget.value)} />
    </div>

    {tab === "shared" && (
      <section className="settings-card manage-list-card">
        {filteredShared.length === 0 ? (
          <p className="settings-help">{data.skills.length ? "No shared skills match this filter." : `No skills found in ${data.sharedDir}.`}</p>
        ) : (
          <ul className="manage-list">
            {filteredShared.map((skill) => {
              const isPreview = previewPath === skill.path;
              return <li key={skill.dirName} className="manage-item">
                <div className="manage-item-row">
                  <div className="manage-item-main">
                    <div className="manage-item-title">
                      <BookOpen size={14} aria-hidden="true" />
                      <strong>{"$" + skill.name}</strong>
                      {skill.symlinkTarget && <span className="manage-badge" title={`Symlink → ${skill.symlinkTarget}`}><Link2 size={11} aria-hidden="true" /> Linked</span>}
                      {skill.shadowedBy.length > 0 && (
                        <span className="manage-badge" data-tone="warning"
                          title={skill.shadowedBy.map((s) => `${providerName[s.provider]} (${s.scope}): ${s.path}`).join("\n")}>
                          <AlertTriangle size={11} aria-hidden="true" /> {skill.shadowedBy.length} shadowed
                        </span>
                      )}
                    </div>
                    {skill.description && <p className="manage-item-desc">{skill.description}</p>}
                  </div>
                  <div className="manage-item-actions">
                    <IconButton label="Preview SKILL.md" onClick={() => void openPreview(skill.path)}><FileText size={14} /></IconButton>
                    {desktop && <IconButton label="Open SKILL.md" onClick={() => void openSkillPath(skill.path, false)}><ExternalLink size={14} /></IconButton>}
                    {desktop && <IconButton label="Show in Finder" onClick={() => void openSkillPath(skill.path, true)}><FolderOpen size={14} /></IconButton>}
                    <IconButton label={skill.symlinkTarget ? "Unlink from shared directory" : "Remove from shared directory"}
                      disabled={busyKey !== null}
                      onClick={() => void runAction(`delete:${skill.dirName}`, async () => {
                        await api("/skills/delete", { dirName: skill.dirName });
                        if (previewPath === skill.path) { setPreviewPath(null); setPreview(null); }
                      }, skill.symlinkTarget ? `Unlinked $${skill.name}` : `Removed $${skill.name}`)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </div>
                </div>
                <div className="provider-toggle-row" role="group" aria-label={`Providers for ${skill.name}`}>
                  {providerIds.map((provider) => {
                    const state = skill.providers[provider];
                    const key = `toggle:${skill.dirName}:${provider}`;
                    return <button key={provider} type="button" className="provider-toggle-chip"
                      data-provider={provider} data-state={state}
                      disabled={state === "auto" || busyKey !== null}
                      aria-pressed={state === "linked" || state === "auto"}
                      title={providerButtonTitle(provider, state, data.sharedDir)}
                      onClick={() => void toggleSkill(skill, provider)}>
                      <i className="provider-dot" data-tone={state === "linked" || state === "auto" ? "connected" : state === "copied" ? "warning" : undefined} aria-hidden="true" />
                      <span>{shortProvider[provider]}</span>
                      {state === "auto" && <small>Auto</small>}
                      {state === "copied" && <small>Copy</small>}
                      {busyKey === key && <small>…</small>}
                    </button>;
                  })}
                </div>
                {isPreview && <SkillPreviewBox loading={previewLoading} error={previewError} preview={preview} />}
              </li>;
            })}
          </ul>
        )}
      </section>
    )}

    {tab === "external" && (
      <section className="settings-card manage-list-card">
        {nonSystemExternal.length === 0 ? (
          <p className="settings-help">No project-scoped or provider-only skills found.</p>
        ) : (
          <ul className="manage-list">
            {nonSystemExternal.map((skill) => {
              const isPreview = previewPath === skill.path;
              return <li key={skill.path} className="manage-item">
                <div className="manage-item-row">
                  <div className="manage-item-main">
                    <div className="manage-item-title">
                      <BookOpen size={14} aria-hidden="true" />
                      <strong>{"$" + skill.name}</strong>
                      <span className="manage-badge">{skill.scope === "project" ? "Project" : skill.provider ? providerName[skill.provider] : skill.scope}</span>
                    </div>
                    {skill.description && <p className="manage-item-desc">{skill.description}</p>}
                  </div>
                  <div className="manage-item-actions">
                    {skill.adoptable && skill.provider && (
                      <Button variant="ghost" className="manage-mini-btn" disabled={busyKey !== null}
                        loading={busyKey === `adopt:${skill.path}`}
                        onClick={() => void runAction(`adopt:${skill.path}`, async () => {
                          await api("/skills/adopt", { sourcePath: skill.directory, provider: skill.provider });
                        }, `Adopted $${skill.name} into shared directory`)}>
                        Adopt to shared
                      </Button>
                    )}
                    <IconButton label="Preview SKILL.md" onClick={() => void openPreview(skill.path)}><FileText size={14} /></IconButton>
                    {desktop && <IconButton label="Show in Finder" onClick={() => void openSkillPath(skill.path, true)}><FolderOpen size={14} /></IconButton>}
                  </div>
                </div>
                {isPreview && <SkillPreviewBox loading={previewLoading} error={previewError} preview={preview} />}
              </li>;
            })}
          </ul>
        )}
      </section>
    )}

    {tab === "system" && (
      <section className="settings-card manage-list-card">
        {systemExternal.length === 0 ? (
          <p className="settings-help">No built-in CLI skills detected.</p>
        ) : (
          <ul className="manage-list">
            {systemExternal.map((skill) => {
              const isPreview = previewPath === skill.path;
              return <li key={skill.path} className="manage-item">
                <div className="manage-item-row">
                  <div className="manage-item-main">
                    <div className="manage-item-title">
                      <BookOpen size={14} aria-hidden="true" />
                      <strong>{"$" + skill.name}</strong>
                      {skill.provider && <span className="manage-badge">{providerName[skill.provider]} · Built-in</span>}
                    </div>
                    {skill.description && <p className="manage-item-desc">{skill.description}</p>}
                  </div>
                  <div className="manage-item-actions">
                    <IconButton label="Preview SKILL.md" onClick={() => void openPreview(skill.path)}><FileText size={14} /></IconButton>
                  </div>
                </div>
                {isPreview && <SkillPreviewBox loading={previewLoading} error={previewError} preview={preview} />}
              </li>;
            })}
          </ul>
        )}
      </section>
    )}
  </div>;
}

function SkillPreviewBox({ loading, error, preview }: {
  loading: boolean;
  error: string;
  preview: SkillPreviewResponse | null;
}) {
  if (loading) return <p role="status" className="settings-help">Loading SKILL.md…</p>;
  if (error) return <p role="alert" className="provider-error">{error}</p>;
  if (!preview) return null;
  return <div className="skill-preview-box">
    {preview.entries.length > 0 && (
      <div className="skill-preview-files">
        {preview.entries.map((entry) => (
          <span key={entry.name} className="manage-badge">
            {entry.kind === "dir" ? <Folder size={11} aria-hidden="true" /> : <FileText size={11} aria-hidden="true" />}
            {entry.name}
          </span>
        ))}
      </div>
    )}
    <pre>{preview.content}{preview.truncated ? "\n\n… (truncated at 64 KiB)" : ""}</pre>
  </div>;
}
