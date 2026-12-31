import { useLayoutEffect, useRef, useState } from "react";
import { Code2, Copy, Download, Maximize2, Play, RotateCw, X } from "lucide-react";
import { artifactPreviewPath } from "../artifact.ts";
import { Button, IconButton } from "./components/ui/Controls.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";

function ArtifactFrame({ source }: { source: string }) {
  const runner = new URL(artifactPreviewPath, document.baseURI);
  return <iframe className="artifact-frame" src={runner.href} title="Interactive HTML prototype" referrerPolicy="no-referrer"
    onLoad={(event) => event.currentTarget.contentWindow?.postMessage({ type: "baton:run-artifact", source }, runner.origin)} />;
}

function downloadHtml(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/html;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "prototype.html";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function ExpandedArtifact({ source, close }: { source: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [run, setRun] = useState(0);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  function dismiss() {
    dialog.current?.close();
    close();
  }

  return <dialog ref={dialog} aria-label="HTML prototype" className="artifact-dialog" onCancel={(event) => {
    event.preventDefault();
    dismiss();
  }}>
    <div className="code-heading artifact-toolbar">
      <strong><Code2 size={15} aria-hidden="true" />HTML prototype</strong>
      <div className="artifact-actions">
        <IconButton label="Rerun full-screen preview" onClick={() => setRun((previous) => previous + 1)}><RotateCw size={14} /></IconButton>
        <IconButton label="Close full-screen preview" autoFocus onClick={dismiss}><X size={16} /></IconButton>
      </div>
    </div>
    <ArtifactFrame key={run} source={source} />
  </dialog>;
}

export function ArtifactPreview({ source }: { source: string }) {
  const [showSource, setShowSource] = useState(false);
  const [run, setRun] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const copy = useCopy();

  function start() {
    setShowSource(false);
    setRun((previous) => previous + 1);
  }

  return <div className="code-card artifact-card" data-language="artifact">
    <div className="code-heading artifact-toolbar">
      <strong><Code2 size={15} aria-hidden="true" />HTML prototype</strong>
      <div className="artifact-views" role="group" aria-label="Prototype view">
        <Button variant="ghost" aria-pressed={!showSource} onClick={() => setShowSource(false)}>Preview</Button>
        <Button variant="ghost" aria-pressed={showSource} onClick={() => setShowSource(true)}>Source</Button>
      </div>
      <div className="artifact-actions">
        <IconButton label="Rerun preview" disabled={!run} onClick={start}><RotateCw size={14} /></IconButton>
        <IconButton label="Open full-screen preview" onClick={() => setExpanded(true)}><Maximize2 size={14} /></IconButton>
        {showSource && <IconButton label="Copy HTML" onClick={() => void copy(source, "Copied to clipboard")}><Copy size={14} /></IconButton>}
        <IconButton label="Download HTML" onClick={() => downloadHtml(source)}><Download size={15} /></IconButton>
      </div>
    </div>
    <div className="artifact-stage" hidden={showSource || expanded}>
      {run ? <ArtifactFrame key={run} source={source} /> : <div className="artifact-placeholder">
        <Button onClick={start}><Play size={14} aria-hidden="true" />Run preview</Button>
      </div>}
    </div>
    {showSource && <div className="artifact-source">
      <pre tabIndex={0} aria-label="HTML source"><code>{source}</code></pre>
    </div>}
    {expanded && <ExpandedArtifact source={source} close={() => setExpanded(false)} />}
  </div>;
}
