import { useState } from "react";
import { Input } from "./components/ui/Controls.tsx";
import { Dialog } from "./components/ui/Overlays.tsx";

export type PaletteAction = { id: string; label: string; detail?: string; run: () => void };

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
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const matching = actions.filter(({ label, detail }) => matchesSearch(`${label} ${detail ?? ""}`, query)).slice(0, 40);
  const selected = Math.min(index, matching.length - 1);
  function run(action?: PaletteAction) {
    if (!action) return;
    close();
    action.run();
  }
  return <Dialog title="Command palette" className="command-palette" close={close}>
    <Input autoFocus value={query} placeholder="Search threads, projects, and commands…" aria-label="Search commands"
      onChange={(event) => { setQuery(event.target.value); setIndex(0); }} onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter") { event.preventDefault(); run(matching[selected]); }
        const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        if (!delta || !matching.length) return;
        event.preventDefault();
        const next = (selected + delta + matching.length) % matching.length;
        setIndex(next);
        document.getElementById(`palette-item-${next}`)?.scrollIntoView({ block: "nearest" });
      }} />
    <div className="palette-list">
      {matching.map((action, position) => <button type="button" key={action.id} id={`palette-item-${position}`}
        data-selected={position === selected} onClick={() => run(action)}>
        <span>{action.label}</span>{action.detail && <small>{action.detail}</small>}
      </button>)}
      {!matching.length && <p role="status">No matching commands or conversations.</p>}
    </div>
  </Dialog>;
}
