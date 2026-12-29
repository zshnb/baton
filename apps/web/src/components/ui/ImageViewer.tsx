import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  ChevronLeft, ChevronRight, Copy, Download, ExternalLink, FolderOpen,
  Grid2x2, ImageOff, LoaderCircle, RotateCw, X, ZoomIn, ZoomOut,
} from "lucide-react";
import { api } from "../../client.ts";
import { clampViewerPan, isTransparentImage, viewerPanBounds } from "../../images.ts";
import { projectFileHref } from "../../links.ts";
import { Button, IconButton, Tooltip } from "./Controls.tsx";
import { useCopy, useNotify } from "./Feedback.tsx";
import { Dialog, DialogClose } from "./Overlays.tsx";

export type ViewerImage = {
  src: string;
  name: string;
  alt?: string;
  mimeType?: string;
  externalUrl?: string;
  downloadHref?: string;
  copyPath?: string;
  projectFile?: { threadId: string; href?: string; path?: string };
};

const zoomSteps = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
const minScale = zoomSteps[0];
const maxScale = zoomSteps[zoomSteps.length - 1];

function clampScale(value: number): number {
  return Math.min(maxScale, Math.max(minScale, Math.round(value * 100) / 100));
}

function isSvgImage(image: ViewerImage): boolean {
  return image.mimeType === "image/svg+xml" || /\.svg(?:[?#]|$)/i.test(image.name) || /\.svg(?:[?#]|$)/i.test(image.src);
}

async function copyImageElement(element: HTMLImageElement): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("Image clipboard is unavailable in this environment.");
  }
  const width = element.naturalWidth;
  const height = element.naturalHeight;
  if (!width || !height) throw new Error("Image dimensions are unavailable.");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas context is unavailable.");
  context.drawImage(element, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("Could not encode PNG for clipboard.");
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export function ImageViewer({ items, initialIndex = 0, close }: {
  items: readonly ViewerImage[];
  initialIndex?: number;
  close: () => void;
}) {
  const safeInitial = items.length ? Math.min(Math.max(0, initialIndex), items.length - 1) : 0;
  const [index, setIndex] = useState(safeInitial);
  const clampedIndex = items.length ? Math.min(Math.max(0, index), items.length - 1) : 0;
  const current = items[clampedIndex];
  const [zoomMode, setZoomMode] = useState<"fit" | "manual">("fit");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [checkerboard, setCheckerboard] = useState(() => isTransparentImage(current?.mimeType ?? current?.name));
  const [checkerboardManual, setCheckerboardManual] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [retry, setRetry] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const notify = useNotify();
  const copy = useCopy();
  const desktop = isTauri();
  const mac = /Mac/.test(navigator.platform);

  const resetView = useCallback(() => {
    setZoomMode("fit");
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!current) return;
    resetView();
    setNatural(null);
    setStatus("loading");
    setRetry(0);
    if (!checkerboardManual) {
      setCheckerboard(isTransparentImage(current.mimeType ?? current.name));
    }
  }, [current?.src, checkerboardManual, resetView]);

  useLayoutEffect(() => {
    const element = imageRef.current;
    if (!element || !element.complete) return;
    if (element.naturalWidth > 0) {
      setNatural({ width: element.naturalWidth, height: element.naturalHeight });
      setStatus("loaded");
    }
  }, [current?.src, retry]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const fitScale = natural && stageSize && natural.width > 0 && natural.height > 0
    ? Math.min(1, Math.max(0.01, Math.min(
      Math.max(40, stageSize.width - 32) / natural.width,
      Math.max(40, stageSize.height - 32) / natural.height,
    )))
    : 1;
  const effectiveScale = zoomMode === "fit" ? fitScale : scale;
  const displayPercent = Math.round(effectiveScale * 100);

  const stepZoom = useCallback((direction: 1 | -1) => {
    setZoomMode("manual");
    setScale((previous) => {
      const base = zoomMode === "fit" ? fitScale : previous;
      const target = direction > 0
        ? zoomSteps.find((step) => step > base + 0.01) ?? maxScale
        : [...zoomSteps].reverse().find((step) => step < base - 0.01) ?? minScale;
      return clampScale(target);
    });
  }, [fitScale, zoomMode]);

  const toggleFitActual = useCallback(() => {
    if (zoomMode === "fit") {
      setZoomMode("manual");
      setScale(fitScale >= 0.95 ? 2 : 1);
      setPan({ x: 0, y: 0 });
    } else {
      resetView();
    }
  }, [fitScale, resetView, zoomMode]);

  const stepItem = useCallback((delta: -1 | 1) => {
    if (items.length <= 1) return;
    setIndex((previous) => (previous + delta + items.length) % items.length);
  }, [items.length]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoomMode("manual");
      setScale((previous) => clampScale((zoomMode === "fit" ? fitScale : previous) * factor));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [fitScale, zoomMode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (event.key === "ArrowLeft" && items.length > 1) {
        event.preventDefault();
        stepItem(-1);
      } else if (event.key === "ArrowRight" && items.length > 1) {
        event.preventDefault();
        stepItem(1);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        stepZoom(1);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(-1);
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      } else if (event.key === "1") {
        event.preventDefault();
        setZoomMode("manual");
        setScale(1);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items.length, resetView, stepItem, stepZoom]);

  if (!current) return null;

  const canCopyRaster = status === "loaded" && !current.externalUrl && !isSvgImage(current);
  const panBounds = zoomMode === "manual" && natural && stageSize && natural.width > 0 && natural.height > 0
    ? viewerPanBounds(natural, stageSize, scale)
    : null;
  const effectivePan = panBounds
    ? clampViewerPan(pan, panBounds)
    : zoomMode === "manual" && scale > 1 ? pan : { x: 0, y: 0 };
  const canPan = status === "loaded" && zoomMode === "manual" && (
    panBounds ? (panBounds.x > 0 || panBounds.y > 0) : scale > 1
  );

  const mediaStyle: CSSProperties | undefined = zoomMode === "manual"
    ? natural && natural.width > 0 && natural.height > 0
      ? {
        "--viewer-w": `${Math.max(1, Math.round(natural.width * scale))}px`,
        "--viewer-h": `${Math.max(1, Math.round(natural.height * scale))}px`,
        "--viewer-x": `${effectivePan.x}px`,
        "--viewer-y": `${effectivePan.y}px`,
      } as CSSProperties
      : {
        "--viewer-scale": String(scale),
        "--viewer-x": `${effectivePan.x}px`,
        "--viewer-y": `${effectivePan.y}px`,
      } as CSSProperties
    : undefined;

  async function handleCopy() {
    if (current.externalUrl) {
      await copy(current.externalUrl, "Image URL copied");
      return;
    }
    if (canCopyRaster && imageRef.current) {
      try {
        await copyImageElement(imageRef.current);
        notify({ title: "Image copied" });
        return;
      } catch (failure) {
        if (!current.copyPath) {
          notify({
            title: "Could not copy image",
            description: failure instanceof Error ? failure.message : String(failure),
            type: "error",
          });
          return;
        }
      }
    }
    if (current.copyPath) {
      await copy(current.copyPath, "Path copied");
    } else {
      await copy(current.name, "Filename copied");
    }
  }

  function runProjectAction(action: "open" | "reveal") {
    const file = current.projectFile;
    if (!file) return;
    const request = action === "open"
      ? api("/open-link", {
        threadId: file.threadId,
        href: file.href ?? projectFileHref(file.path!),
      })
      : api("/reveal-file", {
        threadId: file.threadId,
        file: file.href ? { href: file.href } : { path: file.path! },
      });
    void request.catch((failure: unknown) => notify({
      title: action === "open" ? "Could not open file" : "Could not show file in Finder",
      description: failure instanceof Error ? failure.message : String(failure),
      type: "error",
    }));
  }

  function openRemoteUrl() {
    if (!current.externalUrl) return;
    if (desktop) {
      void api("/open-link", { href: current.externalUrl }).catch((failure: unknown) => notify({
        title: "Could not open image URL",
        description: failure instanceof Error ? failure.message : String(failure),
        type: "error",
      }));
    } else {
      window.open(current.externalUrl, "_blank", "noopener,noreferrer");
    }
  }

  const copyLabel = current.externalUrl
    ? "Copy image URL"
    : canCopyRaster ? "Copy image" : current.copyPath ? "Copy path" : "Copy name";

  return (
    <Dialog className="image-dialog image-viewer" title={current.name || current.alt || "Image preview"} close={close}>
      <header className="image-viewer-bar">
        <div className="image-viewer-meta">
          {current.copyPath ? (
            <Tooltip text={`Copy path · ${current.copyPath}`}>
              <button type="button" className="image-viewer-name" onClick={() => void copy(current.copyPath!, "Path copied")}>
                {current.name || current.alt || "Image"}
              </button>
            </Tooltip>
          ) : (
            <strong title={current.externalUrl || current.name}>{current.name || current.alt || "Image"}</strong>
          )}
          {natural && natural.width > 0 && <span className="image-viewer-dim">{natural.width} × {natural.height}</span>}
          {items.length > 1 && <span className="image-viewer-count">{clampedIndex + 1} / {items.length}</span>}
        </div>
        <div className="image-viewer-actions">
          <IconButton label="Zoom out" shortcut={<kbd>-</kbd>} disabled={status !== "loaded" || effectiveScale <= minScale}
            onClick={() => stepZoom(-1)}><ZoomOut size={15} /></IconButton>
          <Button variant="ghost" className="image-zoom-pill" disabled={status !== "loaded"}
            aria-label={zoomMode === "fit" ? "Zoom to actual size" : "Fit image to window"}
            title={zoomMode === "fit" ? "Actual size (1)" : "Fit to window (0)"}
            onClick={toggleFitActual}>{zoomMode === "fit" ? `Fit · ${displayPercent}%` : `${displayPercent}%`}</Button>
          <IconButton label="Zoom in" shortcut={<kbd>+</kbd>} disabled={status !== "loaded" || effectiveScale >= maxScale}
            onClick={() => stepZoom(1)}><ZoomIn size={15} /></IconButton>
          <IconButton label="Toggle transparency grid" aria-pressed={checkerboard}
            className={checkerboard ? "image-tool-active" : undefined}
            onClick={() => { setCheckerboardManual(true); setCheckerboard((value) => !value); }}>
            <Grid2x2 size={15} />
          </IconButton>
          <IconButton label={copyLabel} onClick={() => void handleCopy()}><Copy size={15} /></IconButton>
          {current.downloadHref && (
            <Tooltip text="Download image">
              <a className="icon-button" href={current.downloadHref} download={current.name} aria-label={`Download ${current.name}`}>
                <Download size={15} aria-hidden="true" />
              </a>
            </Tooltip>
          )}
          {current.externalUrl && (
            <IconButton label="Open in browser" onClick={openRemoteUrl}><ExternalLink size={15} /></IconButton>
          )}
          {desktop && current.projectFile && (
            <IconButton label="Open in default app" onClick={() => runProjectAction("open")}><ExternalLink size={15} /></IconButton>
          )}
          {desktop && mac && current.projectFile && (
            <IconButton label="Show in Finder" onClick={() => runProjectAction("reveal")}><FolderOpen size={15} /></IconButton>
          )}
          <DialogClose render={<IconButton label="Close image preview" shortcut={<kbd>Esc</kbd>}><X size={17} /></IconButton>} />
        </div>
      </header>
      <div
        ref={stageRef}
        className={`image-viewer-stage${checkerboard ? " image-checkerboard" : ""}${canPan ? " pannable" : ""}${dragging ? " dragging" : ""}`}
        onDoubleClick={(event) => {
          if (event.target instanceof Element && event.target.closest("button")) return;
          if (status === "loaded") toggleFitActual();
        }}
        onPointerDown={(event) => {
          if (!canPan || event.button !== 0 || (event.target instanceof Element && event.target.closest("button"))) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: effectivePan.x,
            originY: effectivePan.y,
          };
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const next = { x: drag.originX + (event.clientX - drag.startX), y: drag.originY + (event.clientY - drag.startY) };
          setPan(panBounds ? clampViewerPan(next, panBounds) : next);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId === event.pointerId) {
            dragRef.current = null;
            setDragging(false);
          }
        }}
        onPointerCancel={() => { dragRef.current = null; setDragging(false); }}
      >
        {items.length > 1 && (
          <IconButton className="image-nav image-nav-prev" label="Previous image" shortcut={<kbd>←</kbd>}
            onClick={(event) => { event.stopPropagation(); stepItem(-1); }}>
            <ChevronLeft size={18} />
          </IconButton>
        )}
        {status === "loading" && (
          <div className="image-viewer-status" role="status"><LoaderCircle size={20} className="spin" aria-hidden="true" /> Loading image…</div>
        )}
        {status === "error" ? (
          <div className="image-viewer-error" role="alert">
            <ImageOff size={24} aria-hidden="true" />
            <p>Could not load this image.</p>
            <Button onClick={() => { setStatus("loading"); setRetry((value) => value + 1); }}>
              <RotateCw size={14} aria-hidden="true" /> Retry
            </Button>
          </div>
        ) : (
          <img
            key={`${current.src}#${retry}`}
            ref={imageRef}
            src={current.src}
            alt={current.alt || current.name}
            referrerPolicy={current.externalUrl ? "no-referrer" : undefined}
            draggable={false}
            style={mediaStyle}
            className={`image-viewer-media ${zoomMode === "fit" ? "fit" : natural?.width ? "manual-sized" : "manual-scaled"}${status === "loading" ? " loading" : ""}`}
            onLoad={(event) => {
              const element = event.currentTarget;
              setNatural({ width: element.naturalWidth, height: element.naturalHeight });
              setStatus("loaded");
            }}
            onError={() => setStatus("error")}
          />
        )}
        {items.length > 1 && (
          <IconButton className="image-nav image-nav-next" label="Next image" shortcut={<kbd>→</kbd>}
            onClick={(event) => { event.stopPropagation(); stepItem(1); }}>
            <ChevronRight size={18} />
          </IconButton>
        )}
      </div>
      {current.alt && current.alt !== current.name && (
        <footer className="image-viewer-caption">{current.alt}</footer>
      )}
    </Dialog>
  );
}
