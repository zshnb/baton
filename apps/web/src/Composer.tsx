import { quoteKey, type DraftQuote } from "./quotes.ts";
import { compactImeLetters, type CompositionStart } from "./composer-ime.ts";
import { useEffect, useLayoutEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Model, PermissionMode, Quota, QuotaWindow } from "@baton/harness";
import { Toolbar } from "@base-ui/react/toolbar";
import { ArrowUp, CalendarDays, Check, ChevronDown, Clock, CornerUpRight, FileText, FolderGit2, Layers, ListPlus, LoaderCircle, MessageSquarePlus, MessagesSquare, Paperclip, Square, X, type LucideIcon } from "lucide-react";
import { Button, IconButton, Select, Tooltip } from "./components/ui/Controls.tsx";
import { PermissionSelect } from "./components/ui/PermissionSelect.tsx";
import { Popover } from "./components/ui/Overlays.tsx";
import { ImageViewer, type ViewerImage } from "./components/ui/ImageViewer.tsx";
import { ProviderMark } from "./Conversation.tsx";
import { FileSuggestions, useFileSuggestions } from "./FileSuggestions.tsx";
import { SkillSuggestions, useSkillSuggestions } from "./SkillSuggestions.tsx";
import { fileDisplayImageType, maxPreviewImageBytes } from "./images.ts";
import { activeFileMention, activeSkillMention, insertFileMention, insertSkillMention, isProviderMentionAtCursor, providerMention, replaceProviderMention, routePrompt } from "./mentions.ts";
import type { Catalog, NativeSessionSummary, Project, Provider, Thread, Turn } from "./types.ts";
import { providerIds, providerName } from "./types.ts";

export type ModelSelection = { provider: Provider; model: string; reasoning?: string };
export type SessionTarget = { mode: "fresh" } | { mode: "session"; id: string };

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

function UsageRing({ label, detail, icon: Icon, percent, tone }: {
  label: string;
  detail: string;
  icon: LucideIcon;
  percent?: number;
  tone?: "quota" | "warning" | "danger" | "fresh";
}) {
  return <Tooltip text={`${label} · ${detail}`}>
    <span className="composer-usage-ring" tabIndex={0} data-tone={tone}
      role={percent === undefined ? "img" : "meter"}
      aria-label={percent === undefined ? `${label} · ${detail}` : label}
      aria-valuemin={percent === undefined ? undefined : 0}
      aria-valuemax={percent === undefined ? undefined : 100}
      aria-valuenow={percent} aria-valuetext={percent === undefined ? undefined : detail}
      style={percent === undefined ? undefined : { "--usage-progress": `${percent}%` } as CSSProperties}>
      <Icon size={12} aria-hidden="true" />
    </span>
  </Tooltip>;
}

function QuotaReading({ label, icon, window }: { label: string; icon: LucideIcon; window: QuotaWindow }) {
  const reset = window.resetsAt ? ` · Resets ${new Date(window.resetsAt * 1_000).toLocaleString()}` : "";
  const remaining = Math.max(0, Math.min(100, window.remainingPercent));
  return <UsageRing label={label} detail={`${remaining}% remaining${reset}`} icon={icon} percent={remaining}
    tone={remaining <= 5 ? "danger" : remaining < 20 ? "warning" : "quota"} />;
}

const tokenCount = new Intl.NumberFormat();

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

function AttachmentPreview({ file, src, disabled, remove, preview, onError }: {
  file: File; src?: string; disabled: boolean; remove: () => void; preview?: () => void; onError?: () => void;
}) {
  const name = file.name || "Attachment";
  return <li className={src ? "draft-image" : "file-attachment"} title={name}>
    {src ? <button type="button" className="draft-image-trigger" onClick={preview} aria-label={`Preview ${name}`}>
      <img src={src} alt={name} onError={onError} />
    </button> : <><FileText size={16} aria-hidden="true" /><span>{name}</span></>}
    <IconButton label={"Remove " + name} disabled={disabled} onClick={remove}><X size={13} /></IconButton>
  </li>;
}

export function Composer({ quotes, setQuoteReply, removeQuote, jumpToQuote, projectId, draft, setDraft, files, addFiles, removeFile, selection, setSelection, routedProvider, projectPicker, catalog, quota: providerQuota, contextTurn, canStartFreshSession, sessions, pendingNewSessionIndex, sessionTarget, onSessionTargetChange, loadingModels, queueing, queueBlocked, queue, locked, stopTurn, steerTurn, steerByDefault, steering, submit, permissionMode, permissionSaving, onPermissionChanged, onManageSkills }: {
  projectId: Thread["projectId"];
  draft: string;
  setDraft: (value: string) => void;
  quotes: DraftQuote[];
  setQuoteReply: (key: string, reply: string) => void;
  removeQuote: (quote: DraftQuote) => void;
  jumpToQuote: (id: string) => void;
  files: File[];
  addFiles: (files: File[]) => void;
  removeFile: (index: number) => void;
  selection: ModelSelection;
  setSelection: (value: ModelSelection) => void;
  routedProvider?: Provider;
  projectPicker?: { projectId: Thread["projectId"]; projects: Project[]; disabled: boolean; onChange: (id: Thread["projectId"]) => void };
  catalog?: Catalog;
  quota?: Quota;
  contextTurn?: Pick<Turn, "model" | "contextUsage">;
  canStartFreshSession: boolean;
  sessions: NativeSessionSummary[];
  pendingNewSessionIndex?: number;
  sessionTarget?: SessionTarget;
  onSessionTargetChange: (target: SessionTarget | undefined) => void;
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
  onManageSkills?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [draftUrls, setDraftUrls] = useState<(string | undefined)[]>([]);
  const [failedUrls, setFailedUrls] = useState<Set<string>>(() => new Set());
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const urls = files.map((file) => (
      fileDisplayImageType(file) && file.size > 0 && file.size <= maxPreviewImageBytes
        ? URL.createObjectURL(file)
        : undefined
    ));
    setDraftUrls(urls);
    setFailedUrls(new Set());
    setPreviewSrc(null);
    return () => {
      for (const url of urls) if (url) URL.revokeObjectURL(url);
    };
  }, [files]);
  const draftViewerItems: ViewerImage[] = files.flatMap((file, index) => {
    const src = draftUrls[index];
    if (!src || failedUrls.has(src)) return [];
    const mimeType = fileDisplayImageType(file);
    return [{ src, name: file.name || "Attachment", mimeType }];
  });
  const previewIndex = previewSrc ? draftViewerItems.findIndex((item) => item.src === previewSrc) : -1;
  const form = useRef<HTMLFormElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const activeEditor = useRef<HTMLTextAreaElement>(null);
  const suggestionsId = useId();
  const [activeQuoteKey, setActiveQuoteKey] = useState<string>();
  const activeQuote = activeQuoteKey === undefined ? undefined : quotes.find((quote) => quoteKey(quote) === activeQuoteKey);
  const activeDraft = activeQuote ? activeQuote.reply ?? "" : draft;
  const [cursor, setCursor] = useState<number | null>(null);
  const [composing, setComposing] = useState(false);
  const compositionStart = useRef<CompositionStart | null>(null);
  const [dismissed, setDismissed] = useState<{ draft: string; cursor: number | null }>();
  const [option, setOption] = useState<number>();
  const suggestionsCursor = locked || composing || (activeQuoteKey !== undefined && !activeQuote)
    || (dismissed?.draft === activeDraft && dismissed.cursor === cursor) ? null : cursor;
  const agent = !activeQuote && routedProvider && suggestionsCursor !== null && isProviderMentionAtCursor(activeDraft, suggestionsCursor)
    ? routedProvider : undefined;
  const skillMention = !agent && suggestionsCursor !== null ? activeSkillMention(activeDraft, suggestionsCursor) : undefined;
  const mention = !agent && !skillMention && suggestionsCursor !== null ? activeFileMention(activeDraft, suggestionsCursor) : undefined;
  const suggestions = useFileSuggestions(projectId, mention?.query);
  const routeOptions = !activeQuote && mention && !draft.slice(0, mention.start).trim() && !draft.slice(mention.start).startsWith('@"')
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
  const context = contextTurn?.model === (effectiveModel?.id ?? effectiveSelection.model) ? contextTurn.contextUsage : undefined;
  const contextPercent = context?.contextWindow ? 100 * context.usedTokens / context.contextWindow : undefined;
  const contextDetail = contextPercent !== undefined && context?.contextWindow
    ? `${Math.round(contextPercent)}% used · ${tokenCount.format(context.usedTokens)} / ${tokenCount.format(context.contextWindow)} tokens`
    : context ? `${tokenCount.format(context.usedTokens)} tokens used · Window size unavailable` : "Usage unavailable";
  const agentModels = agent ? catalog?.[agent].models ?? [] : [];
  const optionCount = agent ? agentModels.length : skillMention ? skills.length : paths.length;
  const initialOption = Math.max(0, agentModels.findIndex(({ id }) => id === effectiveModel?.id));
  const activeOption = Math.min(option ?? initialOption, optionCount - 1);
  const freshSession = sessionTarget?.mode === "fresh";
  const activeSession = sessions.find((session) => session.active);
  const selectedSession = sessionTarget?.mode === "session"
    ? sessions.find((session) => session.id === sessionTarget.id && !session.active)
    : undefined;
  const displayedSession = selectedSession ?? activeSession;
  const showSessionPicker = sessions.length > 1 || (sessions.length === 1 && !sessions[0].active);
  const efforts = effectiveModel?.reasoning ?? [];
  const selectedEffort = effectiveSelection.reasoning ?? "";
  const effortOptions = [{ value: "", label: effectiveModel?.defaultReasoning
    ? `${effortLabel(effectiveModel.defaultReasoning)} (default)` : "Model default" },
  ...efforts.map((value) => ({ value, label: effortLabel(value) }))];
  useEffect(() => {
    if (locked) {
      setOpen(false);
      setSessionMenuOpen(false);
    }
  }, [locked]);
  useEffect(() => { setSessionMenuOpen(false); }, [provider]);
  const sendLabel = steerByDefault ? "Steer message" : queueing ? "Queue message" : "Send message";
  const sendDraft = steerByDefault ? steerTurn : submit;
  const draftUnavailable = (!routePrompt(draft.trim()).prompt && !quotes.some(({ reply }) => reply?.trim()) && !files.length)
    || locked || steering;

  useLayoutEffect(() => {
    if (activeEditor.current && !activeEditor.current.isConnected) {
      editor.current?.focus();
    }
    if (CSS.supports("field-sizing", "content")) return;
    for (const input of form.current?.querySelectorAll("textarea") ?? []) {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    }
  }, [draft, quotes]);

  function trackCursor(input: HTMLTextAreaElement) {
    const next = input.selectionStart === input.selectionEnd ? input.selectionStart : null;
    if (next !== cursor) setOption(undefined);
    setCursor(next);
  }

  function applySuggestion(next: { draft: string; cursor: number }) {
    setDismissed(next);
    if (next.draft !== activeDraft) {
      if (activeQuoteKey !== undefined) setQuoteReply(activeQuoteKey, next.draft);
      else setDraft(next.draft);
    }
    const input = activeEditor.current;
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
    const next = insertFileMention(activeDraft, mention, path);
    if (next.draft.length <= 25_000) applySuggestion(next);
  }

  function chooseSkill(name: string) {
    if (!skillMention) return;
    const next = insertSkillMention(activeDraft, skillMention, name);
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

  function renderEditor(value: string, label: string, placeholder: string, key?: string) {
    const update = key === undefined ? setDraft : (reply: string) => setQuoteReply(key, reply);
    return <textarea ref={key === undefined ? editor : undefined} rows={key === undefined ? 2 : 1}
      className={key === undefined ? "composer-message-input" : "quote-reply-input"}
      value={value} maxLength={25_000} aria-label={label} placeholder={placeholder}
      aria-autocomplete="list"
      aria-controls={key === activeQuoteKey && optionCount ? suggestionsId : undefined}
      aria-activedescendant={key === activeQuoteKey && activeOption >= 0 ? suggestionsId + "-" + activeOption : undefined}
      onChange={(event) => {
        update(event.currentTarget.value);
        trackCursor(event.currentTarget);
        setOption(undefined);
        setDismissed(undefined);
      }}
      onFocus={(event) => {
        activeEditor.current = event.currentTarget;
        setActiveQuoteKey(key);
        setOption(undefined);
        setDismissed(undefined);
        trackCursor(event.currentTarget);
      }}
      onSelect={(event) => trackCursor(event.currentTarget)}
      onBlur={() => setCursor(null)}
      onCompositionStart={({ currentTarget: input }) => {
        const { value, selectionStart, selectionEnd } = input;
        compositionStart.current = { value, selectionStart, selectionEnd };
        setComposing(true);
      }}
      onCompositionEnd={({ currentTarget: input }) => {
        const before = compositionStart.current;
        compositionStart.current = null;
        setComposing(false);
        const replacement = before && compactImeLetters(before, input.value);
        if (replacement) {
          input.setRangeText(replacement.text, replacement.start, replacement.stop, "end");
          update(input.value);
        }
        trackCursor(input);
      }}
      onKeyDown={(event) => {
        const { isComposing, keyCode } = event.nativeEvent;
        // WebKit can report the IME confirmation key (229) after compositionend.
        if (isComposing || keyCode === 229) return;
        if ((skillMention || mention || agent) && event.key === "Escape") {
          event.preventDefault();
          setDismissed({ draft: activeDraft, cursor });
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
      }} />;
  }

  return (
    <div className="composer-area">
      {queue}
      <form ref={form} className={`composer${dropping ? " composer-dropping" : ""}`} onSubmit={(event) => {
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
        {freshSession && <div className="draft-fresh-session" role="status" data-provider={provider}>
          <ProviderMark provider={provider} small />
          <strong>New {providerName[provider]} session</strong>
          <span className="fresh-session-note">Fresh context · prior history on demand</span>
          <IconButton label={`Keep current ${providerName[provider]} session`} disabled={locked || steering}
            onClick={() => onSessionTargetChange(undefined)}><X size={13} /></IconButton>
        </div>}
        {selectedSession && <div className="draft-fresh-session" role="status" data-provider={provider}>
          <ProviderMark provider={provider} small />
          <strong>{providerName[provider]} session #{selectedSession.index}</strong>
          <span className="fresh-session-note" title={selectedSession.label}>{selectedSession.label}</span>
          <IconButton label={`Return to active ${providerName[provider]} session`} disabled={locked || steering}
            onClick={() => onSessionTargetChange(undefined)}><X size={13} /></IconButton>
        </div>}
        {!!quotes.length && <ol className="draft-quotes" aria-label="Quotes">
          {quotes.map((quote, index) => {
            const key = quoteKey(quote);
            return <li key={key}>
              <div className="draft-quote-preview">
                <button type="button" title={quote.text} onClick={() => jumpToQuote(quote.turnId)}>
                  <strong>{quote.source}{quote.language !== undefined && " · " + (quote.language || "Code")}</strong>
                  <span>{quote.text}</span>
                </button>
                <IconButton label="Remove quote" disabled={locked || steering} onClick={() => removeQuote(quote)}><X size={14} /></IconButton>
              </div>
              {renderEditor(quote.reply ?? "", `Reply to quote ${index + 1}`, "Reply to this quote…", key)}
            </li>;
          })}
        </ol>}
        {!!files.length && <ul className="draft-attachments" aria-label="Attachments">
          {files.map((file, index) => {
            const candidate = draftUrls[index];
            const src = candidate && !failedUrls.has(candidate) ? candidate : undefined;
            return <AttachmentPreview key={`${file.name}-${file.lastModified}-${index}`}
              file={file} src={src} disabled={locked} remove={() => removeFile(index)}
              preview={src ? () => setPreviewSrc(src) : undefined}
              onError={candidate ? () => setFailedUrls((previous) => new Set(previous).add(candidate)) : undefined} />;
          })}
        </ul>}
        {previewIndex >= 0 && <ImageViewer items={draftViewerItems} initialIndex={previewIndex} close={() => setPreviewSrc(null)} />}
        {renderEditor(draft, "Message Baton", dropping ? "Drop files here" : quotes.length ? "Add a message about all quotes…" : "Message Baton…")}
        {skillMention && <SkillSuggestions id={suggestionsId} provider={provider} skills={skillSuggestions?.skills}
          failed={!!skillSuggestions?.failed} selected={activeOption} onChoose={chooseSkill}
          onManage={onManageSkills ? () => { setDismissed({ draft: activeDraft, cursor }); onManageSkills(); } : undefined} />}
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
          {showSessionPicker ? <Popover open={sessionMenuOpen} onOpenChange={setSessionMenuOpen} label={`${providerName[provider]} native sessions`} className="session-menu" trigger={
            <button type="button" className="session-trigger"
              data-override={freshSession || !!selectedSession ? "true" : undefined}
              aria-label={`Choose ${providerName[provider]} native session`}
              title={freshSession ? `Starting a fresh ${providerName[provider]} session`
                : displayedSession ? `${providerName[provider]} session #${displayedSession.index} · ${displayedSession.label}`
                  : pendingNewSessionIndex ? `${providerName[provider]} session #${pendingNewSessionIndex} · Starting fresh session`
                    : `Choose ${providerName[provider]} native session`}
              disabled={locked || steering}>
              {freshSession ? <MessageSquarePlus size={14} aria-hidden="true" /> : <MessagesSquare size={14} aria-hidden="true" />}
              <span>{freshSession ? "New session" : displayedSession ? `Session #${displayedSession.index}` : pendingNewSessionIndex ? `Session #${pendingNewSessionIndex}` : "Default"}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          }>
            <div className="session-menu-heading">
              <ProviderMark provider={provider} small />
              <strong>{providerName[provider]} native sessions</strong>
            </div>
            <div className="session-menu-list" role="listbox" aria-label={`${providerName[provider]} native sessions`}>
              {!activeSession && <button type="button" role="option" className="session-menu-item"
                aria-selected={!freshSession && !selectedSession}
                onClick={() => { onSessionTargetChange(undefined); setSessionMenuOpen(false); }}>
                <div className="session-menu-row">
                  <strong>{pendingNewSessionIndex ? `Session #${pendingNewSessionIndex}` : "Continue branch"}</strong>
                  <span className="session-current">{pendingNewSessionIndex ? "Current" : "Default"}</span>
                  {!freshSession && !selectedSession && <Check className="session-check" size={14} aria-hidden="true" />}
                </div>
                <span className="session-menu-preview">{pendingNewSessionIndex
                  ? "Fresh session starting on this branch"
                  : "Fork from the latest completed turn on this branch"}</span>
              </button>}
              {[...sessions].reverse().map((session) => {
                const isSelected = !freshSession && (selectedSession ? selectedSession.id === session.id : session.active);
                const usagePercent = session.contextUsage?.contextWindow
                  ? Math.round(100 * session.contextUsage.usedTokens / session.contextUsage.contextWindow)
                  : undefined;
                return <button type="button" key={session.id} role="option" className="session-menu-item"
                  aria-selected={isSelected}
                  onClick={() => {
                    onSessionTargetChange(session.active ? undefined : { mode: "session", id: session.id });
                    setSessionMenuOpen(false);
                  }}>
                  <div className="session-menu-row">
                    <strong>Session #{session.index}</strong>
                    {session.active && <span className="session-current">Current</span>}
                    <small>{session.turnCount} {session.turnCount === 1 ? "turn" : "turns"}{usagePercent !== undefined ? ` · ${usagePercent}%` : ""}</small>
                    {isSelected && <Check className="session-check" size={14} aria-hidden="true" />}
                  </div>
                  <span className="session-menu-preview">{session.label}</span>
                </button>;
              })}
            </div>
            {canStartFreshSession && <div className="session-menu-footer">
              <button type="button" role="option" className="session-menu-item session-menu-new"
                aria-selected={freshSession}
                onClick={() => {
                  onSessionTargetChange(freshSession ? undefined : { mode: "fresh" });
                  setSessionMenuOpen(false);
                }}>
                <div className="session-menu-row">
                  <MessageSquarePlus size={14} aria-hidden="true" />
                  <strong>New {providerName[provider]} session</strong>
                  {freshSession && <Check className="session-check" size={14} aria-hidden="true" />}
                </div>
                <span className="session-menu-preview">Fresh context · prior history available on demand</span>
              </button>
            </div>}
          </Popover> : canStartFreshSession && <IconButton className="fresh-session-toggle"
            label={freshSession ? `Keep current ${providerName[provider]} session` : `Start a fresh ${providerName[provider]} session`}
            aria-pressed={freshSession} disabled={locked || steering}
            onClick={() => onSessionTargetChange(freshSession ? undefined : { mode: "fresh" })}>
            <MessageSquarePlus size={16} aria-hidden="true" />
          </IconButton>}
          {projectPicker && <Select className="composer-project" label="Choose a project" side="top"
            value={projectPicker.projectId ?? ""} disabled={projectPicker.disabled}
            onChange={(id) => projectPicker.onChange(id || null)}
            options={[{ value: "", label: "No project" }, ...projectPicker.projects.map((project) => ({
              value: project.id, label: project.name, detail: project.path, icon: <FolderGit2 size={14} aria-hidden="true" />,
            }))]} />}
          <div className="send-controls">
            <div className="composer-usage" role="group" aria-label={`${providerName[provider]} usage`}>
              <UsageRing label="Context window"
                detail={freshSession ? `Starting a fresh ${providerName[provider]} session` : contextDetail}
                icon={Layers}
                percent={freshSession ? 0 : contextPercent === undefined ? undefined : Math.min(100, contextPercent)}
                tone={freshSession ? "fresh" : contextPercent === undefined ? undefined : contextPercent >= 95 ? "danger" : contextPercent >= 80 ? "warning" : undefined} />
              {quota?.fiveHour && <QuotaReading label="5-hour quota" icon={Clock} window={quota.fiveHour} />}
              {quota?.weekly && <QuotaReading label="Weekly quota" icon={CalendarDays} window={quota.weekly} />}
            </div>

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
