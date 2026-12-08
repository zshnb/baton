import { useEffect, useId, useRef, useState } from "react";
import { Search, type LucideIcon } from "lucide-react";
import { Input } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";

const groups = ["Commands", "Projects", "Recent Threads"] as const;
export type PaletteAction = {
  id: string; label: string; detail?: string; group: typeof groups[number]; icon: LucideIcon;
  keyHint?: string; run: () => void;
};

export function matchesSearch(text: string, search: string): boolean {
  const textLower = text.toLowerCase();
  return search.trim().toLowerCase().split(/\s+/).every((term) => {
    if (textLower.includes(term)) return true;
    let start = 0;
    for (const character of term) {
      const at = textLower.indexOf(character, start);
      if (at === -1) return false;
      start = at + 1;
    }
    return true;
  });
}

export function CommandPalette({ actions, close }: { actions: PaletteAction[]; close: () => void }) {
  const list = useId();
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const matching = actions.filter(({ label, detail }) => matchesSearch(`${label} ${detail ?? ""}`, query)).slice(0, 40);
  const selected = Math.min(index, matching.length - 1);
  useEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [close]);

  function run(action?: PaletteAction) {
    if (!action) return;
    close();
    action.run();
  }
  return <Dialog title="Command palette" className="command-palette" close={close} initialFocus={search}>
    <div className="palette-search">
      <Search size={18} aria-hidden="true" />
      <Input ref={search} value={query} placeholder="Search threads, projects, and commands…" aria-label="Search commands"
        role="combobox" aria-autocomplete="list" aria-controls={list} aria-expanded="true"
        aria-activedescendant={selected >= 0 ? `${list}-${selected}` : undefined}
        onChange={(event) => { setQuery(event.target.value); setIndex(0); }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter") { event.preventDefault(); run(matching[selected]); }
          const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          if (!delta || !matching.length) return;
          event.preventDefault();
          const next = (selected + delta + matching.length) % matching.length;
          setIndex(next);
          document.getElementById(`${list}-${next}`)?.scrollIntoView({ block: "nearest" });
        }} />
      <DialogClose render={<button className="palette-key" aria-label="Close command palette"><kbd>Esc</kbd></button>} />
    </div>
    <div className="palette-list" id={list} role="listbox" aria-label="Commands and conversations">
      {groups.map((group) => {
        const entries = matching.filter((action) => action.group === group);
        return entries.length > 0 && <section key={group} role="group" aria-label={group}>
          <h3 aria-hidden="true">{group}</h3>
          {entries.map((action) => {
            const position = matching.indexOf(action);
            return <button type="button" key={action.id} id={`${list}-${position}`} tabIndex={-1} role="option"
              aria-selected={position === selected} onClick={() => run(action)}>
              <action.icon size={16} aria-hidden="true" /><span>{action.label}</span>
              {action.detail && <small>{action.detail}</small>}{action.keyHint && <kbd>{action.keyHint}</kbd>}
            </button>;
          })}
        </section>;
      })}
      {!matching.length && <p role="status">No matching commands or conversations.</p>}
    </div>
    <footer className="palette-footer"><span><kbd>↑↓</kbd> Navigate</span><span><kbd>↵</kbd> Select</span><span><kbd>Esc</kbd> Close</span></footer>
  </Dialog>;
}
