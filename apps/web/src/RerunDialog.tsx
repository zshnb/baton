import { useState } from "react";
import { X } from "lucide-react";
import { reasoningEffort, selectedModel, type ModelSelection } from "./Composer.tsx";
import { Button, IconButton, Select } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { providerIds, providerName, type Catalog, type Turn } from "./types.ts";

export function RerunDialog({ turn, catalog, close, submit }: {
  turn: Turn;
  catalog?: Catalog;
  close: () => void;
  submit: (selection: ModelSelection, modelLabel: string, prompt: string) => void;
}) {
  const enabled = providerIds.filter((provider) => catalog?.[provider].enabled !== false);
  const [selection, setSelection] = useState<ModelSelection>({
    provider: enabled.find((provider) => provider !== turn.provider) ?? turn.provider, model: "",
  });
  const [prompt, setPrompt] = useState(turn.prompt);
  const model = selectedModel(catalog, selection);
  return <Dialog className="open-dialog" title="Rerun turn" close={close}>
    <div className="dialog-header">
      <h2>Rerun turn</h2>
      <DialogClose render={<IconButton label="Close rerun"><X size={18} /></IconButton>} />
    </div>
    <p>Baton restores the workspace to this turn’s starting point. A successful run becomes the active variant.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (enabled.includes(selection.provider) && (prompt.trim() || turn.images?.length)) submit({
        provider: selection.provider, model: model?.id ?? "",
        reasoning: selection.provider === "antigravity" ? undefined : reasoningEffort(model, selection.reasoning),
      }, model?.label ?? "Default model", prompt.trim());
    }}>
      <div className="rerun-fields">
        <Select label="Rerun provider" value={selection.provider} options={enabled.map((provider) => ({ value: provider, label: providerName[provider] }))}
          onChange={(provider) => setSelection({ provider, model: "" })} />
        {!!catalog?.[selection.provider].models.length && <Select label="Rerun model" value={model?.id ?? null}
          options={catalog[selection.provider].models.map(({ id, label }) => ({ value: id, label }))}
          onChange={(id) => setSelection({ provider: selection.provider, model: id })} />}
        {!!model?.reasoning?.length && selection.provider !== "antigravity" && <Select label="Rerun reasoning level"
          value={selection.reasoning ?? ""} options={[{ value: "", label: "Model default" }, ...model.reasoning.map((value) => ({ value, label: value }))]}
          onChange={(reasoning) => setSelection({ ...selection, reasoning })} />}
      </div>
      <label htmlFor="rerun-prompt">Message</label>
      <textarea id="rerun-prompt" value={prompt} rows={5} maxLength={25_000} onChange={(event) => setPrompt(event.target.value)} />
      {!!turn.images?.length && <p>{turn.images.length} original {turn.images.length === 1 ? "image" : "images"} attached</p>}
      <div className="dialog-actions">
        <Button onClick={close}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={!enabled.includes(selection.provider) || (!prompt.trim() && !turn.images?.length)}>Rerun</Button>
      </div>
    </form>
  </Dialog>;
}
