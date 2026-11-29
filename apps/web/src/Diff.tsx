import { useState } from "react";
import { CodeXml, Copy, FileCode2, GitCompareArrows, PanelRightClose } from "lucide-react";
import { IconButton, SegmentedControl, Tooltip } from "./components/ui/Controls.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import type { Change } from "./types.ts";

export function totals(changes: Change[]) {
  return changes.reduce((result, file) => ({
    additions: result.additions + file.additions, deletions: result.deletions + file.deletions,
  }), { additions: 0, deletions: 0 });
}

export function Stat({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="stat"><span className="added">+{additions}</span><span className="deleted">−{deletions}</span></span>;
}

export function Diff({ changes, close, overlay }: { changes: Change[]; close: () => void; overlay: boolean }) {
  const [path, setPath] = useState(changes[0]?.path);
  const [changedOnly, setChangedOnly] = useState(false);
  const copy = useCopy();
  const chosen = changes.find((file) => file.path === path) ?? changes[0];
  const hasHunks = /^@@ /m.test(chosen?.patch ?? "");
  let oldLine = 0;
  let newLine = 0;
  return (
    <aside className="diff-panel" aria-label="Git changes">
      <header className="diff-header" data-tauri-drag-region={overlay ? "deep" : undefined}>
        <div className="diff-title"><GitCompareArrows size={17} /><h2>Changes</h2><span className="count">{changes.length}</span></div>
        <IconButton onClick={close} label="Close changes"><PanelRightClose size={17} /></IconButton>
      </header>
      {chosen ? <>
        <div className="files">
          <div className="files-top"><span>Changed files</span><Stat {...totals(changes)} /></div>
          {changes.map((file) => {
            const segments = file.path.split("/");
            const name = segments.pop();
            return (
              <Tooltip key={file.path} text={file.path}><button type="button" className={file.path === chosen.path ? "file-row picked" : "file-row"}
                aria-pressed={file.path === chosen.path} onClick={() => setPath(file.path)}>
                <FileCode2 size={16} className="file-icon" />
                <span className="file-label"><strong>{name}</strong>{segments.length > 0 && <small>{segments.join("/")}</small>}</span>
                <Stat {...file} />
              </button></Tooltip>
            );
          })}
        </div>
        {!!chosen.patch && <div className="diff-toolbar">
          {hasHunks && <SegmentedControl label="Lines to show" value={changedOnly ? "changed" : "unified"}
            options={[{ value: "unified", label: "Unified" }, { value: "changed", label: "Changed only" }]}
            onChange={(mode) => setChangedOnly(mode === "changed")} />}
          <IconButton label="Copy patch" onClick={() => void copy(chosen.patch, "Patch copied")}><Copy size={15} /></IconButton>
        </div>}
        <div className="patch">
          <div className="patch-title"><CodeXml size={15} /><span>{chosen.path.split("/").pop()}</span></div>
          {hasHunks ? <div className="patch-scroll" tabIndex={0} aria-label={`Patch for ${chosen.path}`}>
            {chosen.patch.split("\n").map((line, index) => {
              if (line.startsWith("@@")) {
                const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
                if (!match) return null;
                oldLine = Number(match[1]);
                newLine = Number(match[2]);
                return <div key={index} className="diff-hunk">{line}</div>;
              }
              if (!oldLine && !newLine) return null;
              const marker = line[0];
              if (!["+", "-", " "].includes(marker)) return null;
              const old = marker === "+" ? "" : oldLine++;
              const next = marker === "-" ? "" : newLine++;
              if (changedOnly && marker === " ") return null;
              return <div key={index} className={`diff-line ${marker === "+" ? "insert" : marker === "-" ? "remove" : ""}`}>
                <span>{old}</span><span>{next}</span><i>{marker}</i><code>{line.slice(1)}</code>
              </div>;
            })}
          </div> : chosen.patch ? <pre className="patch-empty patch-scroll" tabIndex={0}>{chosen.patch.trimEnd()}</pre>
            : <p className="patch-empty">{chosen.binary ? "Binary file changed." : "No text patch available for this file."}</p>}
        </div>
      </> : <div className="diff-empty"><GitCompareArrows size={27} /><strong>No file changes</strong><p>Edits from a completed turn appear here.</p></div>}
    </aside>
  );
}
