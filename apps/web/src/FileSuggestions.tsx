import { useEffect, useState } from "react";
import { FileText, LoaderCircle } from "lucide-react";
import { searchProjectFiles } from "./client.ts";

export function useFileSuggestions(projectId: string | null, query: string | undefined) {
  const [result, setResult] = useState<{ key: string; paths?: string[]; failed?: boolean }>();
  const key = projectId && query !== undefined ? projectId + ":" + query : undefined;
  useEffect(() => {
    if (!key || !projectId || query === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchProjectFiles(projectId, query, controller.signal).then(
        (paths) => { if (!controller.signal.aborted) setResult({ key, paths }); },
        () => { if (!controller.signal.aborted) setResult({ key, failed: true }); },
      );
    }, query ? 75 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, projectId, query]);
  return result?.key === key ? result : undefined;
}

export function FileSuggestions({ id, paths, failed, selected, onChoose }: {
  id: string;
  paths?: readonly string[];
  failed: boolean;
  selected: number;
  onChoose: (path: string) => void;
}) {
  return <div className="composer-suggestions file-suggestions ui-floating" onMouseDown={(event) => event.preventDefault()}>
    {paths?.length ? <div id={id} role="listbox" aria-label="Project files">
      {paths.map((path, index) => {
        const slash = path.lastIndexOf("/");
        return <div key={path} id={id + "-" + index} role="option" aria-selected={selected === index}
          className="file-row" title={path} onClick={() => onChoose(path)}>
          <FileText size={15} className="file-icon" aria-hidden="true" />
          <span className="file-label">
            <strong>{path.slice(slash + 1)}</strong>
            {slash >= 0 && <small>{path.slice(0, slash)}</small>}
          </span>
        </div>;
      })}
    </div> : <div className="file-suggestions-status" role="status">
      {failed ? "Could not search project files." : paths ? "No matching files."
        : <><LoaderCircle size={14} className="spin" aria-hidden="true" /> Searching files…</>}
    </div>}
  </div>;
}
