import { useEffect, useState, type RefObject } from "react";
import { Quote } from "lucide-react";
import type { DraftQuote, QuoteLocation } from "./quotes.ts";

function content(node: Node) {
  const root = node.getRootNode();
  if (root instanceof ShadowRoot) return root.host.closest(".code-card");
  const element = node instanceof Element ? node : node.parentElement;
  if (element?.closest("button, input, textarea, [contenteditable], [role=dialog], .code-heading")) return;
  return element?.closest(".bubble, pre, .markdown, .activity-note");
}

function messageLocation(start: Element, end: Element): QuoteLocation | undefined {
  const message = start.closest<HTMLElement>("[data-quote-field]");
  if (!message?.contains(end)) return;
  const field = message.dataset.quoteField;
  if (field === "prompt" || field === "answer") return { field };
  if (field === "steers") return { field, steerOffset: Number(message.dataset.quoteSteerOffset) };
}

export function SelectionQuote({ scroll, add }: {
  scroll: RefObject<HTMLDivElement | null>;
  add: (quote: DraftQuote) => void;
}) {
  const [pill, setPill] = useState<{ quote: DraftQuote; top: number; left: number }>();
  useEffect(() => {
    const view = scroll.current!;
    let dragging = false;
    let shadow: ShadowRoot | undefined;
    let timer = 0;
    function measure() {
      const selection = window.getSelection();
      if (dragging || !selection?.rangeCount) return setPill(undefined);
      // Highlighted snippets render in a shadow tree. The document range can
      // collapse to the host even though the selected text is non-empty.
      let range = selection.getRangeAt(0);
      if (shadow && selection.getComposedRanges) {
        const selected = selection.getComposedRanges({ shadowRoots: [shadow] })[0];
        if (selected && selected.startContainer.getRootNode() === shadow && selected.endContainer.getRootNode() === shadow) {
          range = document.createRange();
          range.setStart(selected.startContainer, selected.startOffset);
          range.setEnd(selected.endContainer, selected.endOffset);
        }
      }
      if (range.collapsed) return setPill(undefined);
      const start = content(range.startContainer);
      const end = content(range.endContainer);
      const turn = start?.closest<HTMLElement>("[data-turn-id]");
      if (!start || !turn || !end || !view.contains(turn) || !view.contains(end)) return setPill(undefined);
      const text = selection.toString();
      const rect = range.getBoundingClientRect();
      const bounds = view.getBoundingClientRect();
      const inset = Number.parseFloat(getComputedStyle(view).scrollPaddingTop) || 0;
      if (!text.trim() || rect.bottom <= bounds.top + inset || rect.top >= bounds.bottom ||
          rect.right <= bounds.left || rect.left >= bounds.right) return setPill(undefined);
      const code = start.closest(".code-card");
      const language = code?.contains(end) ? code.getAttribute("data-language") : null;
      const source = start.closest(".bubble") ? "You" : turn.dataset.provider!;
      const turnId = turn.dataset.turnId!;
      const location = turnId.startsWith("pending:") ? undefined : messageLocation(start, end);
      const above = rect.top - bounds.top - 38;
      setPill({
        top: Math.max(inset, above >= inset ? above : Math.min(bounds.height - 32, rect.bottom - bounds.top + 8)),
        left: Math.max(46, Math.min(bounds.width - 46, rect.left + rect.width / 2 - bounds.left)),
        quote: { text, turnId, source, location,
          language: language === null ? undefined : language === "Code" ? "" : language },
      });
    }
    function schedule() {
      clearTimeout(timer);
      if (!dragging) timer = window.setTimeout(measure, 80);
    }
    function down(event: PointerEvent) {
      shadow = event.composedPath().find(node => node instanceof ShadowRoot);
      dragging = true;
      setPill(undefined);
    }
    function up() { dragging = false; schedule(); }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && view.parentElement?.querySelector(".selection-quote")) {
        event.preventDefault();
        window.getSelection()?.removeAllRanges();
        setPill(undefined);
      }
    }
    document.addEventListener("selectionchange", schedule);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    document.addEventListener("keydown", escape);
    view.addEventListener("scroll", measure, true);
    const observer = new ResizeObserver(schedule);
    observer.observe(view);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      document.removeEventListener("keydown", escape);
      view.removeEventListener("scroll", measure, true);
    };
  }, [scroll]);

  return pill && <button className="selection-quote ui-floating" style={{ top: pill.top, left: pill.left }}
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.preventDefault()}
    onClick={() => {
      window.getSelection()?.removeAllRanges();
      setPill(undefined);
      add(pill.quote);
    }}><Quote size={14} /> Quote</button>;
}
