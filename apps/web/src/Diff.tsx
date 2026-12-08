import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { PanelResize } from "./PanelResize.tsx";
import { ChevronDown, ChevronRight, CodeXml, ExternalLink, Search, ArrowLeftRight, Check, Maximize2, Minimize2, Copy, GitCompareArrows, PanelRightClose } from "lucide-react";
import { Button, IconButton, Input, SegmentedControl, Select } from "./components/ui/Controls.tsx";
import { ChangedFileRow } from "./components/ui/FilePresentation.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { api } from "./client.ts";
import { projectFileHref } from "./links.ts";
import type { Change, TurnVariantSummary, VariantDiff } from "./types.ts";
import { providerName } from "./types.ts";

import { Stat, totals } from "./diff-stats.tsx";

type CachedDiff = { value: Promise<Change[] | VariantDiff>; bytes: number };
const diffCache = new Map<string, CachedDiff>();
const changeBytes = (changes: Change[]) => changes.reduce((total, { path, patch }) => total + (path.length + patch.length) * 2 + 64, 0);
function loadDiff(key: string, query: string) {
  const cached = diffCache.get(key);
  if (cached) {
    diffCache.delete(key);
    diffCache.set(key, cached);
    return cached.value;
  }
  const entry: CachedDiff = {
    bytes: 0,
    value: api<Change[] | VariantDiff>(`/diff?${query}`).then((data) => {
      entry.bytes = Array.isArray(data) ? changeBytes(data) : changeBytes(data.left) + changeBytes(data.right) + changeBytes(data.divergence);
      let size = [...diffCache.values()].reduce((total, cached) => total + cached.bytes, 0);
      for (const [oldest, cached] of diffCache) {
        if (size <= 8 * 1024 * 1024) break;
        size -= cached.bytes;
        diffCache.delete(oldest);
      }
      return data;
    }).catch((error) => {
      if (diffCache.get(key) === entry) diffCache.delete(key);
      throw error;
    }),
  };
  diffCache.set(key, entry);
  if (diffCache.size > 24) diffCache.delete(diffCache.keys().next().value!);
  return entry.value;
}

const PatchPreview = lazy(() => import("./PatchPreview.tsx"));
const viewOptions = [
  { value: "divergence", label: "A vs B" }, { value: "left", label: "A vs Base" }, { value: "right", label: "B vs Base" },
] as const;

export function Diff({ changes, turnId, threadId, leafId, checkpoint, initialScope, fileRequest, variants, initialLeft, apply, close, overlay, width, resize, displaySplit, expanded, toggleExpanded }: {
  changes: Change[];
  turnId?: string;
  threadId: string;
  leafId?: string;
  checkpoint?: string | null;
  initialScope: "turn" | "thread";
  fileRequest?: { path: string };
  variants?: TurnVariantSummary[];
  initialLeft?: string;
  apply?: (id: string) => void;
  close: () => void;
  overlay: boolean;
  width: number;
  resize: (width: number) => void;
  displaySplit: (split: boolean) => void;
  expanded: boolean;
  toggleExpanded: () => void;
}) {
  const candidates = variants?.filter(({ canCompare }) => canCompare) ?? [];
  const [left, setLeft] = useState(() => candidates.find(({ id }) => id === initialLeft)?.id ?? candidates[0]?.id);
  const [right, setRight] = useState(() => candidates.find(({ id }) => id !== left)?.id);
  const [scope, setScope] = useState(initialScope);
  const [comparison, setComparison] = useState<(typeof viewOptions)[number]["value"]>("divergence");
  const [style, setStyle] = useState<"unified" | "split">("unified");
  const [path, setPath] = useState(fileRequest?.path);
  const [filter, setFilter] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const [result, setResult] = useState<{ key: string; data: Change[] | VariantDiff }>();
  const [full, setFull] = useState<{ key: string; patch: string }>();
  const [error, setError] = useState("");
  const [patchError, setPatchError] = useState<{ key: string; text: string }>();
  const [retryPatch, setRetryPatch] = useState(0);
  const fileList = useRef<HTMLDivElement>(null);
  const copy = useCopy();
  const comparing = !!variants && !!left && !!right;
  const cumulative = !comparing && (scope === "thread" || !turnId);
  const threadQuery = `threadId=${threadId}` + (leafId ? `&leafId=${leafId}` : "");
  const query = comparing ? `left=${left}&right=${right}` : cumulative ? threadQuery : `turnId=${turnId}`;
  const queryKey = `${query}:${checkpoint ?? ""}`;
  const needsQuery = comparing || cumulative;
  const current = result?.key === queryKey ? result.data : undefined;
  const files = needsQuery
    ? Array.isArray(current) ? current : current?.[comparison] ?? []
    : changes;
  const matching = filter.trim() ? files.filter(({ path }) => path.toLowerCase().includes(filter.trim().toLowerCase())) : files;
  const chosen = matching.find((file) => file.path === path) ?? matching[0];
  const patchKey = `${queryKey}&file=${encodeURIComponent(chosen?.path ?? "")}#${comparison}`;
  const patch = full?.key === patchKey ? full.patch : undefined;
  const chosenName = chosen?.path.split("/").pop();
  const options = candidates.map(({ id, modelLabel, provider, applied }, index) => ({
    value: id, label: `${providerName[provider]} · ${modelLabel} · #${index + 1}${applied ? " ✓" : ""}`,
  }));

  useEffect(() => {
    if (!fileRequest) return;
    setScope("turn");
    setFilter("");
    setFilesCollapsed(false);
    setPath(fileRequest.path);
  }, [fileRequest]);
  useEffect(() => {
    if (fileRequest && chosen?.path === fileRequest.path) {
      fileList.current?.querySelector(".file-row.picked")?.scrollIntoView({ block: "nearest" });
    }
  }, [fileRequest, chosen?.path]);

  useEffect(() => {
    if (!needsQuery) return;
    let cancelled = false;
    setError("");
    void loadDiff(queryKey, `${query}&statsOnly=1`).then((data) => {
      if (!cancelled) setResult({ key: queryKey, data });
    }).catch((failure: unknown) => {
      if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { cancelled = true; };
  }, [needsQuery, query, queryKey]);

  const file = chosen?.path;
  const binary = chosen?.binary;
  useEffect(() => {
    if (!file || binary) return;
    let cancelled = false;
    setPatchError(undefined);
    const mode = comparing ? `&comparison=${comparison}` : "";
    const request = `${query}&file=${encodeURIComponent(file)}${mode}`;
    void loadDiff(`${queryKey}&file=${encodeURIComponent(file)}${mode}`, request).then((data) => {
      if (!cancelled) setFull({ key: patchKey, patch: (Array.isArray(data) ? data : data[comparison])[0]?.patch ?? "" });
    }).catch((failure) => {
      if (!cancelled) setPatchError({ key: patchKey, text: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => { cancelled = true; };
  }, [binary, comparing, comparison, file, patchKey, query, queryKey, retryPatch]);

  return <aside className="diff-panel" aria-label="Git changes" onKeyDown={(event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey ||
      (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]"))) return;
    if (event.key !== "j" && event.key !== "k") return;
    const index = matching.findIndex((file) => file === chosen);
    const next = matching[index + (event.key === "j" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    setPath(next.path);
    requestAnimationFrame(() => fileList.current?.querySelector(".file-row.picked")?.scrollIntoView({ block: "nearest" }));
  }}>
    {!expanded && <PanelResize panel="diff" width={width} update={resize} />}
    <header className="diff-header" data-tauri-drag-region={overlay ? "deep" : undefined}>
      <div className="diff-title"><GitCompareArrows size={17} /><h2>Changes</h2><span className="count">{files.length}</span></div>
      <div className="diff-modes">
        {comparing ? <SegmentedControl label="Compare variants" value={comparison} options={viewOptions} onChange={setComparison} />
          : turnId && <SegmentedControl label="Changes scope" value={scope}
            options={[{ value: "turn", label: "Turn" }, { value: "thread", label: "All" }]} onChange={setScope} />}
      </div>
      <IconButton onClick={toggleExpanded} label={expanded ? "Restore changes width" : "Expand changes"}>
        {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      </IconButton>
      <IconButton onClick={close} label="Close changes"><PanelRightClose size={17} /></IconButton>
    </header>
    {comparing && <div className="diff-pair">
      <span>A</span><Select label="Variant A" value={left!} options={options.filter(({ value }) => value !== right)} onChange={setLeft} />
      <IconButton label="Swap variants" onClick={() => { setLeft(right); setRight(left); }}><ArrowLeftRight size={14} /></IconButton>
      <span>B</span><Select label="Variant B" value={right!} options={options.filter(({ value }) => value !== left)} onChange={setRight} />
    </div>}
    {error && <p className="patch-empty" role="alert">{error}</p>}
    {!!files.length && <section className="diff-files" aria-label="Changed files">
      <div className="files-top"><span>Changed files</span><Stat {...totals(files)} />
        <div className="diff-filter">
          {(files.length >= 5 || showFilter) ? <label>
            <Search size={13} /><Input aria-label="Filter changed files" placeholder="Filter files…" value={filter}
              onChange={(event) => setFilter(event.target.value)} />
          </label> : <IconButton label="Show file filter" onClick={() => setShowFilter(true)}><Search size={14} /></IconButton>}
        </div>
        <IconButton label={filesCollapsed ? "Expand file list" : "Collapse file list"} aria-expanded={!filesCollapsed}
          onClick={() => setFilesCollapsed(!filesCollapsed)}>
          {filesCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </IconButton>
      </div>
      {!filesCollapsed && <div className="files" ref={fileList}>
        {matching.map((file) => <ChangedFileRow key={file.path} file={file} threadId={threadId}
          selected={file.path === chosen?.path} select={() => setPath(file.path)} />)}
      </div>}
    </section>}
    {chosen ? <div className="patch">
        <div className="patch-title"><CodeXml size={15} /><span title={chosen.path}>{chosenName}</span>
          {!!patch && /^@@ /m.test(patch) && <SegmentedControl label="Diff layout" value={style}
            options={[{ value: "unified", label: "Unified" }, { value: "split", label: "Split" }]} onChange={(layout) => { setStyle(layout); displaySplit(layout === "split"); }} />}
          {patch && <IconButton label="Copy patch" onClick={() => void copy(patch, "Patch copied")}><Copy size={15} /></IconButton>}
          {isTauri() && chosen.status !== "D" && !patch?.includes("\ndeleted file mode ") && <IconButton label="Open file in editor" onClick={() => {
            void api("/open-link", { href: projectFileHref(chosen.path), threadId }).catch((failure) => setError(String(failure)));
          }}><ExternalLink size={14} /></IconButton>}
        </div>
        {!!patch && /^@@ /m.test(patch)
          ? <div className="patch-scroll" tabIndex={0} aria-label={`Patch for ${chosen.path}`}>
            <Suspense fallback={<p className="patch-empty">Loading diff…</p>}><PatchPreview patch={patch} style={style} /></Suspense>
          </div>
          : patch ? <pre className="patch-empty patch-scroll" tabIndex={0}>{patch.trimEnd()}</pre>
          : chosen.binary ? <p className="patch-empty">Binary file changed.</p>
          : patchError?.key === patchKey ? <div className="patch-empty" role="alert">
            <p>{patchError.text}</p><Button onClick={() => setRetryPatch((retry) => retry + 1)}>Retry</Button>
          </div> : <p className="patch-empty" role="status">{patch === "" ? "No text patch." : "Loading patch…"}</p>}
      </div> : !error && <div className="diff-empty"><GitCompareArrows size={27} />
      <strong>{needsQuery && !current ? "Loading changes…" : files.length ? "No matching files" : "No file changes"}</strong>
    </div>}
    {comparing && <footer className="diff-actions">
      <span>{variants?.find(({ applied }) => applied)?.modelLabel ?? "Another branch"} applied</span>
      {[left!, right!].map((id, index) => {
        const variant = candidates.find((entry) => entry.id === id);
        return <Button key={id} variant={variant?.applied ? "secondary" : "primary"} className={variant?.applied ? undefined : "accent-action"} disabled={!apply || !variant?.canApply || variant.applied}
          onClick={() => apply?.(id)}>{variant?.applied && <Check size={13} />}{variant?.applied ? "Applied" : "Apply"} {index === 0 ? "A" : "B"}</Button>;
      })}
    </footer>}
  </aside>;
}
