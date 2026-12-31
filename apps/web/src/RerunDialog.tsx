import { useState } from "react";
import { X } from "lucide-react";
import { selectedModel, type ModelSelection } from "./Composer.tsx";
import { Button, IconButton, Select } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { ReasoningSlider } from "./components/ui/ReasoningSlider.tsx";
import { matchesModel, modelChoices, reasoningEffort } from "./model-choices.ts";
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
  const choices = modelChoices(selection.provider, catalog?.[selection.provider].models ?? []);
  const currentChoice = choices.find(choice => matchesModel(choice, model?.id));
  const attachmentCount = (turn.images?.length ?? 0) + (turn.attachments?.length ?? 0);
  return <Dialog className="open-dialog" title="Rerun turn" close={close}>
    <div className="dialog-header">
      <h2>Rerun turn</h2>
      <DialogClose render={<IconButton label="Close rerun"><X size={18} /></IconButton>} />
    </div>
    <p>Baton restores the workspace to this turn’s starting point. A successful run becomes the active variant.</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (enabled.includes(selection.provider) && (prompt.trim() || attachmentCount)) submit({
        provider: selection.provider, model: model?.id ?? "",
        reasoning: selection.provider === "antigravity" ? undefined : reasoningEffort(model, selection.reasoning),
      }, model?.label ?? "Default model", prompt.trim());
    }}>
      <div className="rerun-fields">
        <Select label="Rerun provider" value={selection.provider} options={enabled.map((provider) => ({ value: provider, label: providerName[provider] }))}
          onChange={(provider) => setSelection({ provider, model: "" })} />
        {!!choices.length && <Select label="Rerun model" value={currentChoice?.model.id ?? null}
          options={choices.map(({ model, label }) => ({ value: model.id, label }))}
          onChange={(id) => { if (id !== currentChoice?.model.id) setSelection({ provider: selection.provider, model: id }); }} />}
        {(currentChoice?.variants || !!model?.reasoning?.length) && <ReasoningSlider label="Rerun reasoning level"
          model={model} choice={currentChoice} reasoning={selection.reasoning}
          onChange={(model, reasoning) => setSelection({ ...selection, model, reasoning })} />}
      </div>
      <label htmlFor="rerun-prompt">Message</label>
      <textarea id="rerun-prompt" value={prompt} rows={5} maxLength={25_000} onChange={(event) => setPrompt(event.target.value)} />
      {!!attachmentCount && <p>{attachmentCount} original {attachmentCount === 1 ? "file" : "files"} attached</p>}
      <div className="dialog-actions">
        <Button onClick={close}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={!enabled.includes(selection.provider) || (!prompt.trim() && !attachmentCount)}>Rerun</Button>
      </div>
    </form>
  </Dialog>;
}
