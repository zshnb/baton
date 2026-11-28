import { useState } from "react";
import { Check, CodeXml, Copy, FileCode2, GitCompareArrows, PanelRightClose } from "lucide-react";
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
  const [copy, setCopy] = useState("Copy patch");
  const chosen = changes.find((file) => file.path === path) ?? changes[0];
  const hasHunks = /^@@ /m.test(chosen?.patch ?? "");
  let oldLine = 0;
  let newLine = 0;
  return (
    <aside className="diff-panel" aria-label="Git changes">
      <header className="diff-header" data-tauri-drag-region={overlay ? "deep" : undefined}>
        <div className="diff-title"><GitCompareArrows size={17} /><h2>Changes</h2><span className="count">{changes.length}</span></div>
        <button className="icon-button" onClick={close} title="Close changes" aria-label="Close changes"><PanelRightClose size={17} /></button>
      </header>
      {chosen ? <>
        <div className="files">
          <div className="files-top"><span>Changed files</span><Stat {...totals(changes)} /></div>
          {changes.map((file) => {
            const segments = file.path.split("/");
            const name = segments.pop();
            return (
              <button type="button" key={file.path} className={file.path === chosen.path ? "file-row picked" : "file-row"}
                aria-pressed={file.path === chosen.path} title={file.path} onClick={() => { setPath(file.path); setCopy("Copy patch"); }}>
                <FileCode2 size={16} className="file-icon" />
                <span className="file-label"><strong>{name}</strong>{segments.length > 0 && <small>{segments.join("/")}</small>}</span>
                <Stat {...file} />
              </button>
            );
          })}
        </div>
        {!!chosen.patch && <div className="diff-toolbar">
          {hasHunks && <div className="segments" role="group" aria-label="Lines to show">
            <button aria-pressed={!changedOnly} onClick={() => setChangedOnly(false)}>Unified</button>
            <button aria-pressed={changedOnly} onClick={() => setChangedOnly(true)}>Changed only</button>
          </div>}
          <button className="icon-button" title={copy} aria-label={copy} onClick={async () => {
            try { await navigator.clipboard.writeText(chosen.patch); setCopy("Copied"); }
            catch { setCopy("Clipboard unavailable"); }
          }}>{copy === "Copied" ? <Check size={15} /> : <Copy size={15} />}</button>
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
