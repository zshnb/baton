import { isTauri } from "@tauri-apps/api/core";
import { createElement, Fragment, useState, type ComponentProps, type MouseEvent } from "react";
import { api } from "../../client.ts";

export function DesktopLink({ href, projectId, children, ...props }: ComponentProps<"a"> & { projectId?: string }) {
  const [error, setError] = useState("");
  if (!href) return createElement("span", null, children);
  const fragment = href.startsWith("#");
  const opensInSystem = isTauri() && !fragment;

  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (!opensInSystem || event.defaultPrevented) return;
    event.preventDefault();
    setError("");
    void api("/open-link", { href, projectId }).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure));
    });
  }

  return createElement(Fragment, null,
    createElement("a", {
      ...props, href,
      ...(!fragment && { target: "_blank", rel: "noreferrer" }),
      onClick: open,
      onAuxClick: (event) => { if (event.button === 1) open(event); },
    }, children),
    error && createElement("span", { className: "link-error", role: "alert" }, error),
  );
}
