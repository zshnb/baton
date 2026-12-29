import { useEffect, useState } from "react";
import { BookOpen, LoaderCircle, Settings2 } from "lucide-react";
import { searchSkills } from "./client.ts";
import { providerName, type Provider, type Skill, type SkillScope } from "./types.ts";

export function useSkillSuggestions(provider: Provider, projectId: string | null, query: string | undefined) {
  const [result, setResult] = useState<{ key: string; skills?: Skill[]; failed?: boolean }>();
  const key = query === undefined ? undefined : JSON.stringify([provider, projectId, query]);
  useEffect(() => {
    if (!key || query === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchSkills(provider, projectId, query, controller.signal).then(
        (skills) => { if (!controller.signal.aborted) setResult({ key, skills }); },
        () => { if (!controller.signal.aborted) setResult({ key, failed: true }); },
      );
    }, query ? 75 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, provider, projectId, query]);
  return key && result?.key === key ? result : undefined;
}

export function SkillSuggestions({ id, provider, skills, failed, selected, onChoose, onManage }: {
  id: string;
  provider: Provider;
  skills?: readonly Skill[];
  failed: boolean;
  selected: number;
  onChoose: (name: string) => void;
  onManage?: () => void;
}) {
  const labels: Record<SkillScope, string> = {
    project: "Project", provider: "Baton profile", native: providerName[provider], user: "Global", system: "Built-in",
  };
  return <div className="composer-suggestions skill-suggestions ui-floating" onMouseDown={(event) => event.preventDefault()}>
    {skills?.length ? <div id={id} role="listbox" aria-label={providerName[provider] + " skills"}>
      {skills.map(({ name, description, scope }, index) => <div key={name} id={id + "-" + index} role="option"
        aria-selected={selected === index} className="file-row" title={description || name} onClick={() => onChoose(name)}>
        <BookOpen size={15} className="file-icon" aria-hidden="true" />
        <span className="file-label">
          <span className="skill-heading"><strong>{"$" + name}</strong><small className="skill-source">{labels[scope]}</small></span>
          {description && <small>{description}</small>}
        </span>
      </div>)}
    </div> : <div className="composer-suggestions-status" role="status">
      {failed ? "Could not search skills." : skills ? "No matching skills."
        : <><LoaderCircle size={14} className="spin" aria-hidden="true" /> Searching skills…</>}
    </div>}
    {onManage && <button type="button" className="skill-manage-link" onClick={onManage}>
      <Settings2 size={13} aria-hidden="true" /> Manage skills…
    </button>}
  </div>;
}
