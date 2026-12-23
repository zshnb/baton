import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PendingTurn } from "./Conversation.tsx";
import type { Turn } from "./types.ts";
import { promptTitle } from "./quotes.ts";

export type JumpRef = RefObject<((id: string) => void) | null>;

export function ConversationNavigator({ scroll, turns, waiting, pause, jumpRef }: {
  scroll: RefObject<HTMLDivElement | null>;
  turns: (Turn | PendingTurn)[];
  waiting?: string;
  pause: () => void;
  jumpRef: JumpRef;
}) {
  const [active, setActive] = useState("");
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLButtonElement>(null);
  const lock = useRef(0);
  const refresh = useRef<() => void>(() => {});
  const last = turns.at(-1)?.id;

  useEffect(() => {
    const view = scroll.current!;
    let frame = 0;
    function track() {
      frame = 0;
      if (lock.current) return;
      const items = view.querySelectorAll<HTMLElement>("[data-turn-id]");
      if (!items.length) return;
      const line = view.getBoundingClientRect().top + view.clientHeight * .28;
      let low = 0, high = items.length - 1;
      if (view.scrollTop <= 1) high = 0;
      else if (view.scrollHeight - view.clientHeight - view.scrollTop <= 2) low = high;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (items[mid].getBoundingClientRect().top <= line) low = mid;
        else high = mid - 1;
      }
      setActive(items[low].dataset.turnId!);
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(track); }
    refresh.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(view);
    if (view.firstElementChild) observer.observe(view.firstElementChild);
    view.addEventListener("scroll", schedule);
    track();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(lock.current);
      lock.current = 0;
      view.removeEventListener("scroll", schedule);
    };
  }, [scroll, last, turns.length]);

  function jump(id: string) {
    const target = scroll.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(id)}"]`);
    if (!target) return;
    pause();
    setActive(id);
    setOpen(false);
    clearTimeout(lock.current);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ block: "start", behavior: reduced ? "instant" : "smooth" });
    if (!reduced) target.animate([{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "transparent" }], 1200);
    lock.current = window.setTimeout(() => {
      lock.current = 0;
      refresh.current();
    }, reduced ? 0 : 450);
  }
  useImperativeHandle(jumpRef, () => jump);
  useLayoutEffect(() => {
    if (open) list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (list.current?.contains(document.activeElement)) rail.current?.focus();
      setOpen(false);
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [open]);

  if (turns.length < 2) return null;
  return <nav className="conversation-outline" aria-label="Conversation outline"
    onMouseEnter={() => setOpen(true)} onMouseLeave={() => {
      if (!list.current?.contains(document.activeElement)) setOpen(false);
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const rows = Array.from(list.current?.querySelectorAll("button") ?? []);
      const index = rows.findIndex(row => row === document.activeElement);
      const next = index < 0 ? Math.max(0, turns.findIndex(t => t.id === active))
        : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      rows[next]?.focus();
    }}>
    <button className="outline-rail" ref={rail} aria-expanded={open} aria-label="Show conversation outline"
      onFocus={() => setOpen(true)} onClick={() => setOpen(true)}>
      {turns.map(turn => <span key={turn.id} aria-hidden="true" data-active={turn.id === active || undefined}
        data-state={waiting === turn.id ? "waiting" : turn.status} onClick={event => {
          event.stopPropagation();
          jump(turn.id);
        }} />)}
    </button>
    {open && <div ref={list} className="outline-list ui-floating">
      {turns.map((turn, index) => <button key={turn.id} aria-current={turn.id === active ? "location" : undefined}
        onClick={() => jump(turn.id)}>
        <small>{index + 1}</small>
        <span>{promptTitle(turn.prompt, ("filePreviews" in turn && turn.filePreviews.length) ||
          (turn.attachments?.length ?? 0) + (turn.images?.length ?? 0))}</span>
        {!!turn.steers?.length && <small>+{turn.steers.length} steered</small>}
      </button>)}
    </div>}
  </nav>;
}
