import { lazy, Suspense, useEffect, useState } from "react";
import { CodeXml, Copy, FileCode2, GitCompareArrows, PanelRightClose } from "lucide-react";
import { Button, IconButton, SegmentedControl, Select, Tooltip } from "./components/ui/Controls.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { api } from "./client.ts";
import type { Change, TurnVariantSummary, VariantDiff } from "./types.ts";
import { providerName } from "./types.ts";

export function totals(changes: Change[]) {
  return changes.reduce((result, file) => ({
    additions: result.additions + file.additions, deletions: result.deletions + file.deletions,
  }), { additions: 0, deletions: 0 });
}

export function Stat({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="stat"><span className="added">+{additions}</span><span className="deleted">−{deletions}</span></span>;
}

const PatchPreview = lazy(() => import("./PatchPreview.tsx"));
const viewOptions = [
  { value: "divergence", label: "A vs B" }, { value: "left", label: "A vs Base" }, { value: "right", label: "B vs Base" },
] as const;

export function Diff({ changes, turnId, threadId, leafId, checkpoint, initialScope, variants, initialLeft, apply, close, overlay }: {
  changes: Change[];
  turnId?: string;
  threadId: string;
  leafId?: string;
  checkpoint?: string | null;
  initialScope: "turn" | "thread";
  variants?: TurnVariantSummary[];
  initialLeft?: string;
  apply?: (id: string) => void;
  close: () => void;
  overlay: boolean;
}) {
  const candidates = variants?.filter(({ canCompare }) => canCompare) ?? [];
  const [left, setLeft] = useState(() => candidates.find(({ id }) => id === initialLeft)?.id ?? candidates[0]?.id);
  const [right, setRight] = useState(() => candidates.find(({ id }) => id !== left)?.id);
  const [scope, setScope] = useState(initialScope);
  const [comparison, setComparison] = useState<(typeof viewOptions)[number]["value"]>("divergence");
  const [style, setStyle] = useState<"unified" | "split">("unified");
  const [path, setPath] = useState<string>();
  const [result, setResult] = useState<{ key: string; data: Change[] | VariantDiff }>();
  const [full, setFull] = useState<{ key: string; patch: string }>();
  const [error, setError] = useState("");
  const [loadingPatch, setLoadingPatch] = useState<string>();
  const copy = useCopy();
  const comparing = !!variants && !!left && !!right;
  const cumulative = !comparing && (scope === "thread" || !turnId);
  const threadQuery = `threadId=${threadId}` + (leafId ? `&leafId=${leafId}` : "");
  const query = comparing ? `left=${left}&right=${right}` : cumulative ? threadQuery : `turnId=${turnId}`;
  const queryKey = cumulative && !leafId ? `${query}:${checkpoint ?? ""}` : query;
  const needsQuery = comparing || cumulative;
  const current = result?.key === queryKey ? result.data : undefined;
  const files = needsQuery
    ? Array.isArray(current) ? current : current?.[comparison] ?? []
    : changes;
  const chosen = files.find((file) => file.path === path) ?? files[0];
  const patchKey = `${queryKey}&file=${encodeURIComponent(chosen?.path ?? "")}#${comparison}`;
  const patch = full?.key === patchKey ? full.patch : chosen?.patch;
  const chosenName = chosen?.path.split("/").pop();
  const options = candidates.map(({ id, modelLabel, provider, applied }, index) => ({
    value: id, label: `${providerName[provider]} · ${modelLabel} · #${index + 1}${applied ? " ✓" : ""}`,
  }));

  useEffect(() => {
    if (!needsQuery) return;
    let cancelled = false;
    setError("");
    void api<Change[] | VariantDiff>(`/diff?${query}`).then((data) => {
      if (!cancelled) setResult({ key: queryKey, data });
    }).catch((failure: unknown) => {
      if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { cancelled = true; };
  }, [needsQuery, query, queryKey]);

  async function loadPatch(file: string) {
    setLoadingPatch(patchKey);
    setError("");
    try {
      const data = await api<Change[] | VariantDiff>(`/diff?${query}&file=${encodeURIComponent(file)}`);
      setFull({ key: patchKey, patch: (Array.isArray(data) ? data : data[comparison])[0]?.patch ?? "" });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setLoadingPatch((active) => active === patchKey ? undefined : active); }
  }

  return <aside className="diff-panel" aria-label="Git changes">
    <header className="diff-header" data-tauri-drag-region={overlay ? "deep" : undefined}>
      <div className="diff-title"><GitCompareArrows size={17} /><h2>Changes</h2><span className="count">{files.length}</span></div>
      <IconButton onClick={close} label="Close changes"><PanelRightClose size={17} /></IconButton>
    </header>
    <div className="diff-toolbar diff-modes">
      {comparing ? <>
        <Select label="Variant A" value={left!} options={options.filter(({ value }) => value !== right)} onChange={setLeft} />
        <Select label="Variant B" value={right!} options={options.filter(({ value }) => value !== left)} onChange={setRight} />
        <SegmentedControl label="Compare variants" value={comparison} options={viewOptions} onChange={setComparison} />
      </> : turnId && <SegmentedControl label="Changes scope" value={scope}
        options={[{ value: "turn", label: "Turn changes" }, { value: "thread", label: "All thread changes" }]} onChange={setScope} />}
    </div>
    {error && <p className="patch-empty" role="alert">{error}</p>}
    {chosen ? <>
      <div className="files">
        <div className="files-top"><span>Changed files</span><Stat {...totals(files)} /></div>
        {files.map((file) => {
          const segments = file.path.split("/");
          const name = segments.pop();
          return <Tooltip key={file.path} text={file.path}><button type="button" className={file.path === chosen.path ? "file-row picked" : "file-row"}
            aria-pressed={file.path === chosen.path} onClick={() => setPath(file.path)}>
            <FileCode2 size={16} className="file-icon" />
            <span className="file-label"><strong>{name}</strong>{segments.length > 0 && <small>{segments.join("/")}</small>}</span>
            <Stat {...file} />
          </button></Tooltip>;
        })}
      </div>
      {!!patch && <div className="diff-toolbar">
        {/^@@ /m.test(patch) && <SegmentedControl label="Diff layout" value={style}
          options={[{ value: "unified", label: "Unified" }, { value: "split", label: "Split" }]} onChange={setStyle} />}
        <IconButton label="Copy patch" onClick={() => void copy(patch, "Patch copied")}><Copy size={15} /></IconButton>
      </div>}
      <div className="patch">
        <div className="patch-title"><CodeXml size={15} /><span>{chosenName}</span></div>
        {!!patch && /^@@ /m.test(patch)
          ? <div className="patch-scroll" tabIndex={0} aria-label={`Patch for ${chosen.path}`}>
            <Suspense fallback={<p className="patch-empty">Loading diff…</p>}><PatchPreview patch={patch} style={style} /></Suspense>
          </div>
          : patch ? <pre className="patch-empty patch-scroll" tabIndex={0}>{patch.trimEnd()}</pre>
          : chosen.binary ? <p className="patch-empty">Binary file changed.</p>
          : <div className="patch-empty"><Button loading={loadingPatch === patchKey} onClick={() => void loadPatch(chosen.path)}>Load full patch</Button></div>}
      </div>
    </> : !error && <div className="diff-empty"><GitCompareArrows size={27} />
      <strong>{needsQuery && !current ? "Loading changes…" : "No file changes"}</strong>
    </div>}
    {comparing && <footer className="diff-actions">
      <span>{variants?.find(({ applied }) => applied)?.modelLabel ?? "Another branch"} applied</span>
      {[left!, right!].map((id, index) => {
        const variant = candidates.find((entry) => entry.id === id);
        return <Button key={id} disabled={!apply || !variant?.canApply || variant.applied}
          onClick={() => apply?.(id)}>Apply {index === 0 ? "A" : "B"}</Button>;
      })}
    </footer>}
  </aside>;
}
