import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Model, PermissionMode } from "@baton/harness";
import { Toolbar } from "@base-ui/react/toolbar";
import { ArrowUp, Check, ChevronDown, CornerUpRight, FolderGit2, ListPlus, LoaderCircle, Paperclip, ShieldAlert, ShieldCheck, Square, X } from "lucide-react";
import { Button, IconButton, Select, Tooltip } from "./components/ui/Controls.tsx";
import { Popover } from "./components/ui/Overlays.tsx";
import { ProviderMark } from "./Conversation.tsx";
import { fileImageType, imageTypes } from "./images.ts";
import type { Catalog, Project, Provider } from "./types.ts";
import { providerIds, providerName } from "./types.ts";

export type ModelSelection = { provider: Provider; model: string; reasoning?: string };

export function selectedModel(catalog: Catalog | undefined, selection: ModelSelection) {
  const models = catalog?.[selection.provider].models ?? [];
  return models.find(({ id }) => id === selection.model) ?? models.find(({ isDefault }) => isDefault) ?? models[0];
}

export function reasoningEffort(model: Model | undefined, effort?: string) {
  return effort && model?.reasoning?.includes(effort) ? effort : model?.defaultReasoning;
}

function effortLabel(effort: string) {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

function ImagePreview({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <li className="draft-image" title={file.name}>
    <img src={src} alt={file.name || "Pasted image"} />
    <IconButton label={`Remove ${file.name || "pasted image"}`} disabled={disabled} onClick={remove}><X size={13} /></IconButton>
  </li>;
}

export function Composer({ draft, setDraft, images, addImages, removeImage, selection, setSelection, routedProvider, projectPicker, catalog, loadingModels, queueing, queueBlocked, queue, locked, stopTurn, steerTurn, steerByDefault, steering, submit, permissionMode }: {
  draft: string;
  setDraft: (value: string) => void;
  images: File[];
  addImages: (files: File[]) => void;
  removeImage: (index: number) => void;
  selection: ModelSelection;
  setSelection: (value: ModelSelection) => void;
  routedProvider?: Provider;
  projectPicker?: { project: Project; projects: Project[]; disabled: boolean; onChange: (id: string) => void };
  catalog?: Catalog;
  loadingModels: boolean;
  queueing: boolean;
  queueBlocked: boolean;
  queue?: ReactNode;
  locked: boolean;
  stopTurn?: () => void;
  steerTurn?: () => void;
  steerByDefault: boolean;
  steering: boolean;
  submit: () => void;
  permissionMode: PermissionMode | null;
}) {
  const [open, setOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const selectionRequest = selectedModel(catalog, selection);
  const status = catalog?.[selection.provider];
  const routed = routedProvider && routedProvider !== selection.provider ? routedProvider : undefined;
  const reasoningLabel = routed ? `${providerName[routed]} reasoning level` : "Reasoning level";
  const effectiveSelection = routed ? { provider: routed, model: "" } : selection;
  const effectiveModel = selectedModel(catalog, effectiveSelection);
  const efforts = effectiveModel?.reasoning ?? [];
  const selectedEffort = effectiveSelection.reasoning ?? "";
  const effortOptions = [{ value: "", label: effectiveModel?.defaultReasoning
    ? `${effortLabel(effectiveModel.defaultReasoning)} (default)` : "Model default" },
  ...efforts.map((value) => ({ value, label: effortLabel(value) }))];
  const fullAccess = permissionMode === "full-access";
  useEffect(() => { if (locked) setOpen(false); }, [locked]);
  const sendLabel = steerByDefault ? "Steer message" : queueing ? "Queue message" : "Send message";
  const sendDraft = steerByDefault ? steerTurn : submit;
  const draftUnavailable = (!draft.trim() && !images.length) || locked || steering;

  return (
    <div className="composer-area">
      {queue}
      <form className={`composer${dropping ? " composer-dropping" : ""}`} onSubmit={(event) => {
        event.preventDefault();
        editor.current?.focus();
        sendDraft?.();
      }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files.length ? event.clipboardData.files
            : Array.from(event.clipboardData.items, (item) => item.getAsFile()).filter((file) => file !== null));
          const pasted = files.filter((file) => file.type.startsWith("image/") || fileImageType(file));
          if (locked || !pasted.length) return;
          if (!event.clipboardData.getData("text/plain")) event.preventDefault();
          addImages(pasted);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = locked ? "none" : "copy";
          if (!locked) setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropping(false);
        }}
        onDrop={(event) => {
          setDropping(false);
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          if (!locked) addImages(Array.from(event.dataTransfer.files));
        }}>
        {!!images.length && <ul className="draft-images" aria-label="Attached images">
          {images.map((file, index) => <ImagePreview key={`${file.name}-${file.lastModified}-${index}`}
            file={file} disabled={locked} remove={() => removeImage(index)} />)}
        </ul>}
        <textarea ref={editor} rows={2} value={draft} maxLength={25_000} onChange={(event) => setDraft(event.target.value)}
          aria-label="Message Baton" placeholder={dropping ? "Drop images here" : "Message Baton…"}
          onKeyDown={(event) => {
            const { isComposing, keyCode } = event.nativeEvent;
            // WebKit can report the IME confirmation key (229) after compositionend.
            if (event.key === "Enter" && !event.shiftKey && !isComposing && keyCode !== 229) {
              event.preventDefault();
              sendDraft?.();
            }
          }} />
        <div className="composer-controls">
          <input ref={picker} type="file" hidden multiple accept={imageTypes.join(",")} aria-label="Choose image files"
            onChange={(event) => {
              addImages(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }} />
          <IconButton label="Attach images" disabled={locked} onClick={() => picker.current?.click()}>
            <Paperclip size={17} aria-hidden="true" />
          </IconButton>
          <div className="model-picker">
            <Popover open={open} onOpenChange={setOpen} label="Model picker" trigger={
              <button className="model-trigger" type="button" aria-label="Choose a model" disabled={locked}>
              <ProviderMark provider={selection.provider} small />
              <strong>{providerName[selection.provider]}</strong>
              <span className="model-name">· {selectionRequest?.label ?? "Default model"}</span>
              <ChevronDown size={13} />
              </button>
            }>
              <Toolbar.Root className="provider-switch" aria-label="Provider">
                {providerIds.map((provider) => (
                  <Toolbar.Button key={provider} type="button" data-provider={provider} aria-pressed={selection.provider === provider}
                    disabled={catalog?.[provider].enabled === false}
                    onClick={() => setSelection({ provider, model: "" })}>
                    <ProviderMark provider={provider} small />{providerName[provider]}
                  </Toolbar.Button>
                ))}
              </Toolbar.Root>
              <div className="model-list">
                {loadingModels && <p><LoaderCircle size={14} className="spin" /> Loading local models…</p>}
                {status?.enabled === false && <p>Enable this provider in Settings.</p>}
                {status?.enabled && (!status.available || !status.signedIn) && (
                  <p>{status.error || (status.available
                    ? selection.provider === "deepseek" ? "Configure an API key in DeepSeek Harness." : "Sign in to the local CLI to load models."
                    : "The local CLI was unavailable.")}</p>
                )}
                {!!status?.models.length && <Toolbar.Root orientation="vertical" aria-label="Models">
                  {status.models.map((model) => <Toolbar.Button key={model.id} type="button" aria-pressed={selectionRequest?.id === model.id}
                    onClick={() => { setSelection({ provider: selection.provider, model: model.id }); setOpen(false); }}>
                    <span>{model.label}</span>{selectionRequest?.id === model.id && <Check size={14} />}
                  </Toolbar.Button>)}
                </Toolbar.Root>}
                {!loadingModels && status?.enabled !== false && !status?.models.length && <p>Uses the default model configured in the CLI.</p>}
              </div>
            </Popover>
            <div className="composer-effort">
              {routed && <span>{providerName[routed]} ·</span>}
              {effectiveModel && efforts.length > 0
                ? <Select className="effort-select" label={reasoningLabel} side="top" disabled={locked}
                  value={efforts.includes(selectedEffort) ? selectedEffort : ""} options={effortOptions}
                  onChange={(effort) => setSelection({ ...effectiveSelection, model: effectiveModel.id, reasoning: effort || undefined })} />
                : <strong title={reasoningLabel}>{effortOptions[0].label}</strong>}
            </div>
          </div>
          {projectPicker && <Select className="composer-project" label="Choose a project" side="top"
            value={projectPicker.project.id} disabled={projectPicker.disabled} onChange={projectPicker.onChange}
            options={projectPicker.projects.map((project) => ({ value: project.id, label: project.name,
              detail: project.path, icon: <FolderGit2 size={14} aria-hidden="true" /> }))} />}
          <div className="send-controls">
            <span className={`permission-mode ${fullAccess ? "full-access" : ""}`} title="Global permission mode · Settings → General">
              {fullAccess ? <ShieldAlert size={15} aria-hidden="true" /> : <ShieldCheck size={15} aria-hidden="true" />}
              {permissionMode ? fullAccess ? "Full Access" : "Auto" : "Permissions unavailable"}
            </span>
            {steerByDefault ? <Button variant="ghost" disabled={draftUnavailable || !permissionMode} onClick={submit}
              title="Queue this message for a new turn">Queue</Button>
              : steerTurn && <Button variant="ghost" disabled={draftUnavailable} onClick={steerTurn}
                title="Send to the running Codex turn">Steer</Button>}
            {stopTurn && <IconButton label="Stop turn" onClick={stopTurn}><Square size={12} fill="currentColor" /></IconButton>}
            <Tooltip text={queueBlocked ? "Queueing is unavailable" : sendLabel}><button className="send-button" type="submit"
              aria-label={sendLabel} disabled={draftUnavailable || (!steerByDefault && (!permissionMode || queueBlocked))}>
              {steerByDefault ? <CornerUpRight size={18} /> : queueing ? <ListPlus size={18} /> : <ArrowUp size={20} />}
            </button></Tooltip>
          </div>
        </div>
      </form>
      <div className="composer-note">Shift + Enter for a new line</div>
    </div>
  );
}
