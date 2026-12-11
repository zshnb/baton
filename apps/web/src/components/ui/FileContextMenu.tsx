import { ContextMenu } from "@base-ui/react/context-menu";
import { isTauri } from "@tauri-apps/api/core";
import { Copy, ExternalLink, Eye, FolderOpen, GitCompareArrows } from "lucide-react";
import { useState, type ReactElement } from "react";
import { api } from "../../client.ts";
import { projectFileHref, projectFileLocation, relativeProjectPath } from "../../links.ts";
import { Tooltip } from "./Controls.tsx";
import { useCopy, useNotify } from "./Feedback.tsx";

export function FileContextMenu({ threadId, file, workspacePath, tooltip, deleted, inProject = true, previewImage, viewDiff, findViewDiff, children }: {
  threadId: string;
  file: { path: string } | { href: string };
  workspacePath?: string;
  tooltip?: string;
  deleted?: boolean;
  inProject?: boolean;
  previewImage?: () => void;
  viewDiff?: () => void;
  findViewDiff?: () => (() => void) | undefined;
  children: ReactElement;
}) {
  const notify = useNotify();
  const copy = useCopy();
  const [open, setOpen] = useState(false);
  const diffAction = viewDiff ?? (open ? findViewDiff?.() : undefined);
  const desktop = isTauri();
  const finder = desktop && /Mac/.test(navigator.platform);
  const { path, line } = "path" in file ? { path: file.path, line: undefined } : projectFileLocation(file.href);
  const copyPath = relativeProjectPath(path, workspacePath);
  const anchor = <ContextMenu.Trigger render={children} />;

  function run(action: "open" | "reveal") {
    const request = action === "open"
      ? api("/open-link", { threadId, href: "href" in file ? file.href : projectFileHref(file.path) })
      : api("/reveal-file", { threadId, file });
    void request.catch((failure: unknown) => notify({
      title: action === "open" ? "Could not open file" : "Could not show file in Finder",
      description: failure instanceof Error ? failure.message : String(failure),
      type: "error",
    }));
  }

  return <ContextMenu.Root onOpenChange={setOpen}>
    {tooltip ? <Tooltip text={tooltip}>{anchor}</Tooltip> : anchor}
    <ContextMenu.Portal>
      <ContextMenu.Positioner className="ui-positioner file-menu-positioner" sideOffset={3} collisionPadding={8}>
        <ContextMenu.Popup className="ui-floating file-menu" aria-label="File actions">
          {previewImage && !deleted && <ContextMenu.Item className="file-menu-item" onClick={previewImage}>
            <Eye size={15} aria-hidden="true" /> Preview image
          </ContextMenu.Item>}
          {desktop && inProject && !deleted && <ContextMenu.Item className="file-menu-item" onClick={() => run("open")}>
            <ExternalLink size={15} aria-hidden="true" /> Open file
          </ContextMenu.Item>}
          {finder && inProject && !deleted && <ContextMenu.Item className="file-menu-item" onClick={() => run("reveal")}>
            <FolderOpen size={15} aria-hidden="true" /> Show in Finder
          </ContextMenu.Item>}
          <ContextMenu.Item className="file-menu-item" onClick={() => void copy(copyPath, "Path copied")}>
            <Copy size={15} aria-hidden="true" /> Copy path
          </ContextMenu.Item>
          {line && <ContextMenu.Item className="file-menu-item" onClick={() => void copy(copyPath + ":" + line, "Path copied")}>
            <Copy size={15} aria-hidden="true" /> Copy path with line
          </ContextMenu.Item>}
          {diffAction && <ContextMenu.Item className="file-menu-item" onClick={diffAction}>
            <GitCompareArrows size={15} aria-hidden="true" /> View diff
          </ContextMenu.Item>}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>;
}
