import { useRef } from "react";

export function PanelResize({ panel, width, update }: {
  panel: "sidebar" | "diff"; width: number; update: (width: number) => void;
}) {
  const drag = useRef<{ start: number; width: number }>(null);
  const sidebar = panel === "sidebar";
  const min = sidebar ? 180 : 320;
  const max = sidebar ? 440 : 900;
  function resize(value: number) {
    update(Math.min(max, Math.max(min, value)));
  }
  return <div className={`panel-resize resize-${panel}`} role="separator" tabIndex={0} aria-orientation="vertical"
    aria-label={sidebar ? "Resize sidebar" : "Resize changes"} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={(event) => {
      if (event.button !== 0) return;
      drag.current = { start: event.clientX, width: event.currentTarget.parentElement!.getBoundingClientRect().width };
      event.currentTarget.dataset.dragging = "";
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      if (drag.current) resize(drag.current.width + (sidebar ? 1 : -1) * (event.clientX - drag.current.start));
    }}
    onLostPointerCapture={(event) => { drag.current = null; delete event.currentTarget.dataset.dragging; }}
    onKeyDown={(event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      resize(width + (sidebar ? 1 : -1) * (event.key === "ArrowRight" ? 20 : -20));
    }} />;
}
