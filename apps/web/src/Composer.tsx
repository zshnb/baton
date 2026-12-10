import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Model, PermissionMode, Quota, QuotaWindow } from "@baton/harness";
import { Toolbar } from "@base-ui/react/toolbar";
import { ArrowUp, Check, ChevronDown, CornerUpRight, FileText, FolderGit2, ListPlus, LoaderCircle, Paperclip, Square, X } from "lucide-react";
import { Button, IconButton, Select, Tooltip } from "./components/ui/Controls.tsx";
import { PermissionSelect } from "./components/ui/PermissionSelect.tsx";
import { Popover } from "./components/ui/Overlays.tsx";
import { ProviderMark } from "./Conversation.tsx";
import { FileSuggestions, useFileSuggestions } from "./FileSuggestions.tsx";
import { SkillSuggestions, useSkillSuggestions } from "./SkillSuggestions.tsx";
import { fileImageType, maxImageBytes } from "./images.ts";
import { activeFileMention, activeSkillMention, insertFileMention, insertSkillMention, isProviderMentionAtCursor, providerMention, replaceProviderMention, routePrompt } from "./mentions.ts";
import type { Catalog, Project, Provider, Thread } from "./types.ts";
import { providerIds, providerName } from "./types.ts";

export type ModelSelection = { provider: Provider; model: string; reasoning?: string };

export function routedSelection(selection: ModelSelection, provider?: Provider): ModelSelection {
  return provider && provider !== selection.provider ? { provider, model: "" } : selection;
}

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

function QuotaReading({ label, window }: { label: string; window: QuotaWindow }) {
  const reset = window.resetsAt ? ` · Resets ${new Date(window.resetsAt * 1_000).toLocaleString()}` : "";
  const remaining = Math.max(0, Math.min(100, window.remainingPercent));
  return <Tooltip text={`${remaining}% remaining${reset}`}>
    <span className="quota-reading" data-tone={remaining <= 5 ? "danger" : remaining < 20 ? "warning" : undefined}>
      {label} {remaining}%<span className="quota-track" aria-hidden="true"><i style={{ width: `${remaining}%` }} /></span>
    </span>
  </Tooltip>;
}

function ModelStatus({ provider, catalog, loading }: { provider: Provider; catalog?: Catalog; loading: boolean }) {
  const status = catalog?.[provider];
  if (loading) return <p role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> Loading local models…</p>;
  if (status?.enabled === false) return <p>Enable this provider in Settings.</p>;
  if (status?.enabled && (!status.available || !status.signedIn)) {
    return <p>{status.error || (status.available
      ? provider === "deepseek" ? "Configure an API key in DeepSeek Harness."
        : provider === "pi" ? "Configure a provider or API key in Pi."
        : "Sign in to the local CLI to load models."
      : "The local CLI was unavailable.")}</p>;
  }
  return !status?.models.length ? <p>Uses the default model configured in the CLI.</p> : null;
}

function AttachmentPreview({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!fileImageType(file) || file.size === 0 || file.size > maxImageBytes) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const name = file.name || "Attachment";
  return <li className={src ? "draft-image" : "file-attachment"} title={name}>
    {src ? <img src={src} alt={name} /> : <><FileText size={16} aria-hidden="true" /><span>{name}</span></>}
    <IconButton label={"Remove " + name} disabled={disabled} onClick={remove}><X size={13} /></IconButton>
  </li>;
}

export function Composer({ projectId, draft, setDraft, files, addFiles, removeFile, selection, setSelection, routedProvider, projectPicker, catalog, quota: providerQuota, loadingModels, queueing, queueBlocked, queue, locked, stopTurn, steerTurn, steerByDefault, steering, submit, permissionMode, permissionSaving, onPermissionChanged }: {
  projectId: Thread["projectId"];
  draft: string;
  setDraft: (value: string) => void;
  files: File[];
  addFiles: (files: File[]) => void;
  removeFile: (index: number) => void;
  selection: ModelSelection;
  setSelection: (value: ModelSelection) => void;
  routedProvider?: Provider;
  projectPicker?: { projectId: Thread["projectId"]; projects: Project[]; disabled: boolean; onChange: (id: Thread["projectId"]) => void };
  catalog?: Catalog;
  quota?: Quota;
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
  permissionSaving: boolean;
  onPermissionChanged: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const suggestionsId = useId();
  const [cursor, setCursor] = useState<number | null>(null);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<{ draft: string; cursor: number | null }>();
  const [option, setOption] = useState<number>();
  const suggestionsCursor = locked || composing || (dismissed?.draft === draft && dismissed.cursor === cursor) ? null : cursor;
  const agent = routedProvider && suggestionsCursor !== null && isProviderMentionAtCursor(draft, suggestionsCursor)
    ? routedProvider : undefined;
  const skillMention = !agent && suggestionsCursor !== null ? activeSkillMention(draft, suggestionsCursor) : undefined;
  const mention = !agent && !skillMention && suggestionsCursor !== null ? activeFileMention(draft, suggestionsCursor) : undefined;
  const suggestions = useFileSuggestions(projectId, mention?.query);
  const routeOptions = mention && !draft.slice(0, mention.start).trim() && !draft.slice(mention.start).startsWith('@"')
    ? Object.values(providerMention).filter((name) => name.startsWith(mention.query.toLowerCase()))
    : [];
  const paths = [...routeOptions.map((name) => "@" + name), ...(suggestions?.paths ?? [])];
  const showSuggestions = !!mention && (!!projectId || routeOptions.length > 0);
  const effectiveSelection = routedSelection(selection, routedProvider);
  const { provider } = effectiveSelection;
  const skillSuggestions = useSkillSuggestions(provider, projectId, skillMention?.query);
  const skills = skillSuggestions?.skills ?? [];
  const effectiveModel = selectedModel(catalog, effectiveSelection);
  const modelLabel = effectiveModel?.label ?? "Default model";
  const modelDescription = `${providerName[provider]} · ${modelLabel}`;
  const status = catalog?.[provider];
  const agyGroup = /claude|gpt|codex|opus|sonnet/i.test(effectiveModel?.label ?? "") ? "3p" : "gemini";
  const quota = effectiveSelection.provider === "antigravity" ? providerQuota?.groups?.[agyGroup] : providerQuota;
  const agentModels = agent ? catalog?.[agent].models ?? [] : [];
  const optionCount = agent ? agentModels.length : skillMention ? skills.length : paths.length;
  const initialOption = Math.max(0, agentModels.findIndex(({ id }) => id === effectiveModel?.id));
  const activeOption = Math.min(option ?? initialOption, optionCount - 1);
  const efforts = effectiveModel?.reasoning ?? [];
  const selectedEffort = effectiveSelection.reasoning ?? "";
  const effortOptions = [{ value: "", label: effectiveModel?.defaultReasoning
    ? `${effortLabel(effectiveModel.defaultReasoning)} (default)` : "Model default" },
  ...efforts.map((value) => ({ value, label: effortLabel(value) }))];
  useEffect(() => { if (locked) setOpen(false); }, [locked]);
  const sendLabel = steerByDefault ? "Steer message" : queueing ? "Queue message" : "Send message";
  const sendDraft = steerByDefault ? steerTurn : submit;
  const draftUnavailable = (!routePrompt(draft.trim()).prompt && !files.length) || locked || steering;

  useLayoutEffect(() => {
    if (CSS.supports("field-sizing", "content") || !editor.current) return;
    const input = editor.current;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }, [draft]);

  function trackCursor(input: HTMLTextAreaElement) {
    const next = input.selectionStart === input.selectionEnd ? input.selectionStart : null;
    if (next !== cursor) setOption(undefined);
    setCursor(next);
  }

  function applySuggestion(next: { draft: string; cursor: number }) {
    setDismissed(next);
    if (next.draft !== draft) setDraft(next.draft);
    const input = editor.current;
    requestAnimationFrame(() => {
      if (!input?.isConnected || document.activeElement !== input || input.value !== next.draft) return;
      input.setSelectionRange(next.cursor, next.cursor);
      setCursor(next.cursor);
    });
  }

  function chooseFile(path: string, index: number) {
    if (!mention) return;
    if (index < routeOptions.length) {
      const prefix = draft.slice(0, mention.start) + path + " ";
      const next = prefix + draft.slice(mention.end).trimStart();
      if (next.length <= 25_000) applySuggestion({ draft: next, cursor: prefix.length });
      return;
    }
    const next = insertFileMention(draft, mention, path);
    if (next.draft.length <= 25_000) applySuggestion(next);
  }

  function chooseSkill(name: string) {
    if (!skillMention) return;
    const next = insertSkillMention(draft, skillMention, name);
    if (next.draft.length <= 25_000) applySuggestion(next);
  }

  function chooseAgentModel(model: Model) {
    if (!agent || cursor === null) return;
    chooseModel(model);
    const space = cursor === draft.length && !/\s$/.test(draft) && draft.length < 25_000 ? " " : "";
    applySuggestion({ draft: draft + space, cursor: cursor + space.length });
  }

  function chooseModel(model: Model) {
    setSelection(effectiveModel?.id === model.id ? { ...effectiveSelection, model: model.id } : { provider, model: model.id });
  }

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
          if (locked || !files.length) return;
          if (!event.clipboardData.getData("text/plain")) event.preventDefault();
          addFiles(files);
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
          if (!locked) addFiles(Array.from(event.dataTransfer.files));
        }}>
        {!!files.length && <ul className="draft-attachments" aria-label="Attachments">
          {files.map((file, index) => <AttachmentPreview key={`${file.name}-${file.lastModified}-${index}`}
            file={file} disabled={locked} remove={() => removeFile(index)} />)}
        </ul>}
        <textarea ref={editor} rows={2} value={draft} maxLength={25_000} onChange={(event) => {
          setDraft(event.currentTarget.value);
          trackCursor(event.currentTarget);
          setOption(undefined);
          setDismissed(undefined);
        }}
          aria-label="Message Baton" placeholder={dropping ? "Drop files here" : "Message Baton…"}
          aria-autocomplete="list"
          aria-controls={optionCount ? suggestionsId : undefined}
          aria-activedescendant={activeOption >= 0 ? suggestionsId + "-" + activeOption : undefined}
          onFocus={(event) => trackCursor(event.currentTarget)}
          onSelect={(event) => trackCursor(event.currentTarget)}
          onBlur={() => setCursor(null)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => { setComposing(false); trackCursor(event.currentTarget); }}
          onKeyDown={(event) => {
            const { isComposing, keyCode } = event.nativeEvent;
            // WebKit can report the IME confirmation key (229) after compositionend.
            if (isComposing || keyCode === 229) return;
            if ((skillMention || mention || agent) && event.key === "Escape") {
              event.preventDefault();
              setDismissed({ draft, cursor });
              return;
            }
            if (activeOption >= 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = (activeOption + (event.key === "ArrowDown" ? 1 : -1) + optionCount) % optionCount;
                setOption(next);
                document.getElementById(suggestionsId + "-" + next)?.scrollIntoView({ block: "nearest" });
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                if (agent) chooseAgentModel(agentModels[activeOption]);
                else if (skillMention) chooseSkill(skills[activeOption].name);
                else chooseFile(paths[activeOption], activeOption);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              if ((skillMention && !skillSuggestions) || (showSuggestions && projectId && !suggestions && !routeOptions.length)) return;
              sendDraft?.();
            }
          }} />
        {skillMention && <SkillSuggestions id={suggestionsId} provider={provider} skills={skillSuggestions?.skills}
          failed={!!skillSuggestions?.failed} selected={activeOption} onChoose={chooseSkill} />}
        {showSuggestions && <FileSuggestions id={suggestionsId} paths={paths.length ? paths : suggestions?.paths} agentCount={routeOptions.length} failed={!!suggestions?.failed}
          selected={activeOption} onChoose={chooseFile} />}
        {agent && <div className="composer-suggestions agent-models ui-floating" onMouseDown={(event) => event.preventDefault()}>
          <div className="agent-models-heading"><ProviderMark provider={agent} small /><strong>{providerName[agent]} models</strong></div>
          <div className="model-list">
            <ModelStatus provider={agent} catalog={catalog} loading={loadingModels} />
            {!!agentModels.length && <div id={suggestionsId} role="listbox" aria-label={providerName[agent] + " models"}>
              {agentModels.map((model, index) => <div key={model.id} id={suggestionsId + "-" + index} role="option"
                aria-selected={index === activeOption} className="agent-model-option" onClick={() => chooseAgentModel(model)}>
                <span>{model.label}</span>{model.id === effectiveModel?.id && <Check size={14} aria-hidden="true" />}
              </div>)}
            </div>}
          </div>
        </div>}
        <div className="composer-controls">
          <input ref={picker} type="file" hidden multiple aria-label="Choose files"
            onChange={(event) => {
              addFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }} />
          <div className="model-picker">
            <Popover open={open} onOpenChange={setOpen} label="Model picker" trigger={
              <button className="model-trigger" type="button" aria-label={`Choose a model (${modelDescription})`}
                title={modelDescription} disabled={locked}>
                <ProviderMark provider={provider} small />
                <span className="model-name">{modelLabel}</span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
            }>
              <Toolbar.Root className="provider-switch" aria-label="Provider">
                {providerIds.map((nextProvider) => (
                  <Toolbar.Button key={nextProvider} type="button" data-provider={nextProvider} aria-pressed={provider === nextProvider}
                    disabled={catalog?.[nextProvider].enabled === false}
                    onClick={() => {
                      if (provider === nextProvider) return;
                      const nextDraft = routedProvider ? replaceProviderMention(draft, nextProvider) : draft;
                      if (nextDraft.length > 25_000) return;
                      setDraft(nextDraft);
                      setSelection({ provider: nextProvider, model: "" });
                    }}>
                    <ProviderMark provider={nextProvider} small />
                    <span>{nextProvider === "antigravity" ? "Antigravity" : nextProvider === "claude" ? "Claude" : providerName[nextProvider]}</span>
                    <i className="provider-dot" data-tone={catalog?.[nextProvider].signedIn ? "connected"
                      : catalog?.[nextProvider].enabled && catalog[nextProvider].available ? "warning" : undefined} />
                  </Toolbar.Button>
                ))}
              </Toolbar.Root>
              <div className="model-list">
                <ModelStatus provider={provider} catalog={catalog} loading={loadingModels} />
                {!!status?.models.length && <Toolbar.Root orientation="vertical" aria-label="Models">
                  {status.models.map((model) => <Toolbar.Button key={model.id} type="button" aria-pressed={effectiveModel?.id === model.id}
                    onClick={() => {
                      chooseModel(model);
                      setOpen(false);
                    }}>
                    <span>{model.label}</span>{model.isDefault && <small>Default</small>}{effectiveModel?.id === model.id && <Check size={14} />}
                  </Toolbar.Button>)}
                </Toolbar.Root>}
              </div>
            </Popover>
            <div className="composer-effort">
              {effectiveModel && efforts.length > 0
                ? <Select className="effort-select" label="Reasoning level" side="top" disabled={locked}
                  value={efforts.includes(selectedEffort) ? selectedEffort : ""} options={effortOptions}
                  onChange={(effort) => setSelection({ ...effectiveSelection, model: effectiveModel.id, reasoning: effort || undefined })} />
                : <strong title={effortOptions[0].label}>{effortOptions[0].label}</strong>}
            </div>
          </div>
          <IconButton label="Attach files" disabled={locked} onClick={() => picker.current?.click()}>
            <Paperclip size={17} aria-hidden="true" />
          </IconButton>
          {projectPicker && <Select className="composer-project" label="Choose a project" side="top"
            value={projectPicker.projectId ?? ""} disabled={projectPicker.disabled}
            onChange={(id) => projectPicker.onChange(id || null)}
            options={[{ value: "", label: "No project" }, ...projectPicker.projects.map((project) => ({
              value: project.id, label: project.name, detail: project.path, icon: <FolderGit2 size={14} aria-hidden="true" />,
            }))]} />}
          <div className="send-controls">
            {(quota?.fiveHour || quota?.weekly) && <div className="composer-quota" role="group" aria-label={`${providerName[effectiveSelection.provider]} remaining quota`}>
              {quota.fiveHour && <QuotaReading label="5h" window={quota.fiveHour} />}
              {quota.weekly && <QuotaReading label="weekly" window={quota.weekly} />}
            </div>}

            <PermissionSelect compact value={permissionMode} disabled={permissionSaving} onChange={onPermissionChanged} />
            {steerByDefault ? <Button variant="ghost" disabled={draftUnavailable || !permissionMode} onClick={submit}
              title="Queue this message for a new turn">Queue</Button>
              : steerTurn && <Button variant="ghost" disabled={draftUnavailable} onClick={steerTurn}
                title="Send to the running turn">Steer</Button>}
            {stopTurn && <IconButton className="stop-turn" label="Stop turn" shortcut={<kbd>Esc</kbd>} aria-keyshortcuts="Escape"
              onClick={stopTurn}><Square size={12} fill="currentColor" /></IconButton>}
            <Tooltip text={queueBlocked ? "Queueing is unavailable" : sendLabel}><button className="send-button" type="submit"
              aria-label={sendLabel} disabled={draftUnavailable || (!steerByDefault && (!permissionMode || queueBlocked))}>
              {steerByDefault ? <CornerUpRight size={18} /> : queueing ? <ListPlus size={18} /> : <ArrowUp size={20} />}
            </button></Tooltip>
          </div>
        </div>
      </form>
    </div>
  );
}
