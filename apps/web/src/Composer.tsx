import { useEffect, useRef, useState } from "react";
import type { PermissionMode } from "@baton/harness";
import { ArrowUp, Check, ChevronDown, FolderGit2, LoaderCircle, ShieldCheck, Square } from "lucide-react";
import { ProviderMark, providerName } from "./Conversation.tsx";
import type { Catalog, Project, Provider } from "./types.ts";

export type ModelSelection = { provider: Provider; model: string; reasoning?: string };

export function selectedModel(catalog: Catalog | undefined, selection: ModelSelection) {
  const models = catalog?.[selection.provider].models ?? [];
  return models.find(({ id }) => id === selection.model) ?? models.find(({ isDefault }) => isDefault) ?? models[0];
}

export function Composer({ draft, setDraft, selection, setSelection, projectPicker, catalog, loadingModels, sending, stopTurn, submit, preview, permissionMode, setPermissionMode }: {
  draft: string;
  setDraft: (value: string) => void;
  selection: ModelSelection;
  setSelection: (value: ModelSelection) => void;
  projectPicker?: { project: Project; projects: Project[]; disabled: boolean; onChange: (id: string) => void };
  catalog?: Catalog;
  loadingModels: boolean;
  sending: boolean;
  stopTurn?: () => void;
  submit: () => void;
  preview: boolean;
  permissionMode: PermissionMode;
  setPermissionMode: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selectionRequest = selectedModel(catalog, selection);
  const status = catalog?.[selection.provider];
  useEffect(() => {
    if (!open) return;
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  useEffect(() => { if (sending) setOpen(false); }, [sending]);

  return (
    <div className="composer-area">
      <form className="composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <textarea rows={2} value={draft} maxLength={25_000} onChange={(event) => setDraft(event.target.value)}
          aria-label="Message Baton" placeholder="Message Baton…"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }} />
        <div className="composer-controls">
          <div className="model-picker" ref={picker}>
            <button className="model-trigger" type="button" aria-expanded={open} aria-label="Choose a model" ref={trigger}
              disabled={sending} onClick={() => setOpen(!open)}>
              <ProviderMark provider={selection.provider} small />
              <strong>{providerName[selection.provider]}</strong>
              <span className="model-name">· {selectionRequest?.label ?? "Default model"}</span>
              <ChevronDown size={13} />
            </button>
            {open && <div className="model-menu" aria-label="Model picker">
              <div className="provider-switch" role="group" aria-label="Provider">
                {(["codex", "antigravity"] as const).map((provider) => (
                  <button key={provider} type="button" data-provider={provider} aria-pressed={selection.provider === provider}
                    disabled={catalog?.[provider].enabled === false}
                    onClick={() => setSelection({ provider, model: "" })}>
                    <ProviderMark provider={provider} small />{providerName[provider]}
                  </button>
                ))}
              </div>
              <div className="model-list">
                {loadingModels && <p><LoaderCircle size={14} className="spin" /> Loading local models…</p>}
                {status?.enabled === false && <p>Enable this provider in Settings.</p>}
                {status?.enabled && (!status.available || !status.signedIn) && (
                  <p>{status.error || (status.available ? "Sign in to the local CLI to load models." : "The local CLI was unavailable.")}</p>
                )}
                {status?.models.map((model) => <button key={model.id} type="button" aria-pressed={selectionRequest?.id === model.id}
                  onClick={() => { setSelection({ provider: selection.provider, model: model.id }); setOpen(false); trigger.current?.focus(); }}>
                  <span>{model.label}</span>{selectionRequest?.id === model.id && <Check size={14} />}
                </button>)}
                {!loadingModels && status?.enabled !== false && !status?.models.length && <p>Uses the default model configured in the CLI.</p>}
              </div>
              {!!selectionRequest?.reasoning?.length && (
                <div className="effort">
                  <span>Reasoning</span>
                  <div className="segments" role="group" aria-label="Reasoning effort">
                    {["", ...selectionRequest.reasoning].map((effort) => <button key={effort} type="button"
                      aria-pressed={(selection.reasoning ?? "") === effort}
                      onClick={() => setSelection({ ...selection, model: selectionRequest.id, reasoning: effort || undefined })}>
                      {effort || "Default"}
                    </button>)}
                  </div>
                </div>
              )}
            </div>}
          </div>
          {projectPicker && <label className="composer-project" title={projectPicker.project.path}>
            <FolderGit2 size={14} aria-hidden="true" />
            <select aria-label="Choose a project" value={projectPicker.project.id} disabled={projectPicker.disabled}
              onChange={(event) => projectPicker.onChange(event.target.value)}>
              {projectPicker.projects.map((option) => <option key={option.id} value={option.id}>
                {projectPicker.projects.some((other) => other.id !== option.id && other.name === option.name) ? option.path : option.name}
              </option>)}
            </select>
          </label>}
          <div className="send-controls">
            <label className="permission-mode" data-mode={permissionMode}
              title={permissionMode === "full-access" ? "Runs with your account access and skips tool approvals" : "Runs with sandboxing and shows requested approvals"}>
              <ShieldCheck size={15} aria-hidden="true" />
              <select aria-label="Permission mode" value={permissionMode} disabled={sending || preview}
                onChange={(event) => setPermissionMode(event.target.value === "full-access" ? "full-access" : "auto")}>
                <option value="auto">Auto</option>
                <option value="full-access">Full Access</option>
              </select>
            </label>
            {stopTurn ? (
              <button className="send-button" type="button" title="Stop turn" aria-label="Stop turn" onClick={stopTurn}><Square size={12} fill="currentColor" /></button>
            ) : (
              <button className="send-button" type="submit" title={preview ? "Open a project to send" : "Send message"}
                aria-label="Send message" disabled={!draft.trim() || sending}>{sending ? <LoaderCircle size={19} className="spin" /> : <ArrowUp size={20} />}</button>
            )}
          </div>
        </div>
      </form>
      <div className="composer-note">{preview ? "Example thread · Open a local project to send messages" : "Shift + Enter for a new line"}</div>
    </div>
  );
}
