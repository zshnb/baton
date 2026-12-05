import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import { CircleHelp, Copy, Download, FileCode2, FileText, GitCompareArrows, ListChecks, LoaderCircle, ShieldAlert, Terminal, Wrench } from "lucide-react";
import { Button, IconButton, Input, RadioChoices, Select } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { Collapsible } from "./components/ui/Overlays.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { apiUrl, streamCommandOutput } from "./client.ts";
import type { CommandOutput, Interaction, Provider, Turn } from "./types.ts";
import { providerName } from "./types.ts";
import { Stat, totals } from "./Diff.tsx";
import { conversationMarkdown } from "./markdown.ts";
import { turnReplySections } from "./turn-reply.ts";

export function BatonMark() {
  return <span className="brand-mark" aria-hidden="true"><i></i><i></i></span>;
}

export function ProviderMark({ provider, small = false, labelled = false }: { provider: Provider; small?: boolean; labelled?: boolean }) {
  const name = labelled ? providerName[provider] : undefined;
  return <span role={labelled ? "img" : undefined} aria-label={name} aria-hidden={labelled ? undefined : true}
    title={name} className={`provider-mark ${provider}${small ? " small" : ""}`}>
    {provider === "claude" && <Terminal size={small ? 13 : 16} aria-hidden="true" />}
  </span>;
}

type ResponsePayload = { decision: "allow" | "deny" } | { answers: Record<string, string[]> };

function RequestCard({ request, respond }: {
  request: Interaction; respond: (payload: ResponsePayload) => Promise<void>;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function send(payload: ResponsePayload) {
    setBusy(true);
    setError("");
    try { await respond(payload); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  return (
    <div className="request-card">
      <div className="request-title">{request.kind === "approval" ? <ShieldAlert size={16} /> : <CircleHelp size={16} />}
        {request.kind === "approval" ? request.title : "Input requested"}</div>
      {request.kind === "approval" ? <>
        {request.detail && (request.detail.length > 8_000
          ? <Collapsible className="approval-detail" label="View full tool input">
            <pre tabIndex={0} aria-label="Full tool input">{request.detail}</pre>
          </Collapsible>
          : <pre>{request.detail}</pre>)}
        <div className="request-actions">
          <Button disabled={busy} onClick={() => void send({ decision: "deny" })}>Deny</Button>
          {request.canAllow && <Button variant="primary" disabled={busy} onClick={() => void send({ decision: "allow" })}>Allow once</Button>}
        </div>
      </> : <form onSubmit={(event) => {
        event.preventDefault();
        void send({ answers: Object.fromEntries(Object.entries(answers).filter(([, value]) => value).map(([id, value]) => [id, [value]])) });
      }}>
        {request.questions.map((question) => {
          const id = `question-${request.requestId}-${question.id}`;
          const value = answers[question.id] ?? "";
          const onChange = (answer: string) => setAnswers((previous) => ({ ...previous, [question.id]: answer }));
          const options = !question.allowText ? question.options?.map(({ id, label }) => ({ value: id, label })) : undefined;
          const Choice = (options?.length ?? 0) > 4 ? Select : RadioChoices;
          return <div key={question.id} className="question-field">
            {options?.length ? <>
              <span id={id}>{question.text}</span>
              <Choice label={question.text} labelledBy={id} value={value || null} options={options} disabled={busy}
                onChange={onChange} placeholder="Choose an option" />
            </> : <>
              <label htmlFor={id}>{question.text}</label>
              <Input id={id} type={question.secret ? "password" : "text"} autoComplete="off"
                disabled={busy} value={value} onChange={(event) => onChange(event.target.value)} />
            </>}
          </div>;
        })}
        <div className="request-actions"><Button variant="primary" type="submit" loading={busy}>Send answers</Button></div>
      </form>}
      {error && <p className="request-error" role="alert">{error}</p>}
    </div>
  );
}

const activityIcon = { tool: Wrench, command: Terminal, file_change: FileCode2, plan: ListChecks };
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function CopyButton({ text, label, showLabel = false }: { text: string; label: string; showLabel?: boolean }) {
  const copy = useCopy();
  const onClick = () => void copy(text, "Copied to clipboard");
  return showLabel
    ? <Button variant="ghost" className="copy-code" aria-label={label} onClick={onClick}><Copy size={14} /> Copy</Button>
    : <IconButton label={label} onClick={onClick}><Copy size={14} /></IconButton>;
}

const markdownComponents: Components = {
  ...conversationMarkdown.components,
  pre: ({ children, node }) => {
    const code = node?.children[0];
    if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
    const language = String(code.properties.className ?? "").match(/language-([^\s,]+)/)?.[1] ?? "Code";
    const source = code.children.map((child) => child.type === "text" ? child.value : "").join("");
    return <div className="code-card">
      <div className="code-heading"><span>{language}</span><CopyButton text={source} label="Copy code" showLabel /></div>
      <pre tabIndex={0} aria-label={`${language} code`}>{children}</pre>
    </div>;
  },
};

export type PendingTurn = Turn & { filePreviews: { name: string; src?: string }[] };

function CommandLog({ turnId, commandId }: { turnId: string; commandId: string }) {
  const [output, setOutput] = useState<CommandOutput>();
  const [error, setError] = useState("");
  const scroll = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const value of streamCommandOutput(turnId, commandId, controller.signal)) {
          if (!controller.signal.aborted) setOutput(value);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
      }
    })();
    return () => controller.abort();
  }, [turnId, commandId]);
  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [output]);
  return <>
    {output?.truncated && <div className="activity-note">Showing the latest output.</div>}
    {output?.text && <pre ref={scroll} tabIndex={0} aria-label="Command output" onScroll={(event) => {
      const element = event.currentTarget;
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 30;
    }}>{output.text}</pre>}
    {error || !output?.text ? <div className="activity-note" role="status">
      {error || (output?.finished ? "No command output." : "Waiting for output…")}
    </div> : null}
  </>;
}

export function Conversation({ threadId, turns, pending, selectedDiff, interactions, respond, showDiff, opening, retryCodex,
  rerun, previewVariant, compareVariants, rollback, branchLocked }: {
  threadId: string;
  turns: Turn[];
  pending?: PendingTurn;
  selectedDiff: string | null;
  interactions: { turnId: string; requests: Interaction[]; activity?: string } | null;
  respond: (turnId: string, requestId: string, payload: ResponsePayload) => Promise<void>;
  showDiff: (turnId: string) => void;
  opening: boolean;
  retryCodex?: (turn: Turn, nativeSessionId: string) => void;
  rerun: (turn: Turn) => void;
  previewVariant: (id: string, applied: boolean) => void;
  compareVariants: (turn: Turn) => void;
  rollback?: (turn: Turn) => void;
  branchLocked: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const replyComponents = useMemo<Components>(() => ({
    ...markdownComponents,
    a: ({ node: _node, ...props }) => <DesktopLink {...props} threadId={threadId} />,
  }), [threadId]);
  const visibleTurns = pending ? [...turns, pending] : turns;
  const latestLocalTurn = turns.findLast(({ external }) => !external);
  const retryId = latestLocalTurn?.provider === "codex" && latestLocalTurn.status === "failed"
    ? /^thread\/resume: (?:thread|session) ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (?:is archived|is still unavailable for retry\. thread\/resume: (?:thread|session) \1 is archived)\b/i
      .exec(latestLocalTurn.error ?? "")?.[1]
    : undefined;
  useEffect(() => {
    if (pending) stick.current = true;
  }, [pending]);
  useEffect(() => {
    if (scroll.current && stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [turns, pending, interactions]);

  return (
    <div className="conversation" ref={scroll} onScroll={() => {
      if (scroll.current) stick.current = scroll.current.scrollHeight - scroll.current.scrollTop - scroll.current.clientHeight < 110;
    }}>
      {!visibleTurns.length ? (
        <div className="empty-thread">
          {opening ? <LoaderCircle className="spin" size={24} /> : <BatonMark />}
          <h2>{opening ? "Opening thread…" : "What are we working on?"}</h2>
          {!opening && <p className="route-hints">Route a message with <code>@codex</code>, <code>@agy</code>, <code>@claude</code>, or <code>@deepseek</code></p>}
        </div>
      ) : <div className="timeline">
        {visibleTurns.map((turn) => (
          <article className="turn" key={turn.id} aria-label={`${providerName[turn.provider]} turn`}>
            <div className="message-user">
              {(!!turn.images?.length || !!turn.attachments?.length || (turn === pending && !!pending.filePreviews.length)) &&
                <div className="message-attachments" role="group" aria-label="Attachments">
                  {turn.images?.map(({ id, name }) => <img key={id} src={apiUrl(`/images/${id}`)} alt={name} loading="lazy" />)}
                  {turn.attachments?.map(({ id, name }) => <a key={id} className="file-attachment"
                    href={apiUrl(`/attachments/${id}`)} download={name} title={name} aria-label={"Download " + name}>
                    <FileText size={16} aria-hidden="true" /><span>{name}</span><Download size={14} aria-hidden="true" />
                  </a>)}
                  {turn === pending && pending.filePreviews.map(({ name, src }, index) => src
                    ? <img key={src} src={src} alt={name} />
                    : <div key={index} className="file-attachment" title={name}><FileText size={16} aria-hidden="true" /><span>{name}</span></div>)}
                </div>}
              {turn.prompt && <div className="bubble">{turn.prompt}</div>}
              <div className="user-meta"><time dateTime={new Date(turn.createdAt).toISOString()}>{clock.format(turn.createdAt)}</time>
                {turn.prompt && <CopyButton text={turn.prompt} label="Copy message" />}</div>
            </div>
            <div className="message-assistant">
              <div className="assistant-content">
                {turn.variants && <div className="variant-strip" role="group" aria-label="Turn variants">
                  {turn.variants.map((variant) => <Button key={variant.id} variant={variant.id === turn.id ? "secondary" : "ghost"}
                    aria-pressed={variant.id === turn.id} disabled={branchLocked}
                    onClick={() => previewVariant(variant.id, variant.applied)}>
                    <ProviderMark provider={variant.provider} small labelled />{variant.modelLabel}
                    <Stat {...variant} />{variant.applied ? " ✓" : ""}{variant.status === "completed" ? "" : ` · ${variant.status}`}
                  </Button>)}
                  {turn.variants.filter(({ canCompare }) => canCompare).length > 1 &&
                    <Button variant="ghost" onClick={() => compareVariants(turn)}>Compare</Button>}
                </div>}
                <div className="assistant-header">
                  <div className="identity"><ProviderMark provider={turn.provider} labelled />
                    <span className="identity-model">{turn.modelLabel}</span>
                    {turn.external && <span className="synced">Synced from native client</span>}</div>
                  {!!turn.changes.length && <button className="inline-diff" onClick={() => showDiff(turn.id)}
                    aria-label={`View changes from ${providerName[turn.provider]}`} aria-pressed={selectedDiff === turn.id}>
                    <GitCompareArrows size={14} /><Stat {...totals(turn.changes)} />
                  </button>}
                </div>
                {!!turn.reasoning && <Collapsible className="activity activity-group" label="Thinking">
                  <div className="thinking markdown"><Markdown {...conversationMarkdown} components={replyComponents}
                    remarkRehypeOptions={{ clobberPrefix: `thinking-${turn.id}-` }}>{turn.reasoning}</Markdown></div>
                </Collapsible>}
                {turn.activities.length > 0 && (
                  <Collapsible className="activity activity-group"
                    label={<><Wrench size={14} /><span>{turn.activities.length} {turn.activities.length === 1 ? "step" : "steps"}</span></>}>
                    <div className="activities">{turn.activities.map((activity, index) => {
                      const Icon = activityIcon[activity.kind];
                      if (activity.commandId) return (
                        <Collapsible className="activity" key={activity.commandId}
                          label={<><Icon size={14} /><span>{activity.label}</span></>}>
                          <CommandLog turnId={turn.id} commandId={activity.commandId} />
                        </Collapsible>
                      );
                      return activity.detail ? (
                        <Collapsible className="activity" key={index} label={<><Icon size={14} /><span>{activity.label}</span></>}>
                          <pre>{activity.detail}</pre>
                        </Collapsible>
                      ) : <div className="activity" key={index}><Icon size={14} /><span>{activity.label}</span></div>;
                    })}</div>
                  </Collapsible>
                )}
                {turnReplySections(turn).map(({ answer, steer }, index) => <Fragment key={index}>
                  {answer.trim() && <div className="markdown"><Markdown {...conversationMarkdown} components={replyComponents}
                    remarkRehypeOptions={{ clobberPrefix: `answer-${turn.id}-${index}-` }}>{answer}</Markdown></div>}
                  {steer && <div className="steered-message">
                    <div className="bubble">{steer.prompt}</div>
                    <div className="user-meta"><span>Steered</span>
                      <time dateTime={new Date(steer.createdAt).toISOString()}>{clock.format(steer.createdAt)}</time>
                      <CopyButton text={steer.prompt} label="Copy steered message" />
                    </div>
                  </div>}
                </Fragment>)}
                {turn.status === "running" && <div className="turn-state" role="status">
                  <span className="working-dot" aria-hidden="true" />
                  <span className="turn-state-label">
                    {turn === pending ? "Sending…" : (interactions?.turnId === turn.id && interactions.activity) || "Working…"}
                  </span>
                </div>}
                {interactions?.turnId === turn.id && interactions.requests.map((request) => (
                  <RequestCard key={request.requestId} request={request} respond={(payload) => respond(turn.id, request.requestId, payload)} />
                ))}
                {turn === latestLocalTurn && retryId ? <div className="request-card">
                  <div className="request-title">Codex couldn't resume this conversation</div>
                  <p className="handoff-note">Baton can restore the archived Codex chat and retry your message.</p>
                  <div className="request-actions">
                    <Button disabled={!retryCodex} onClick={() => retryCodex?.(turn, retryId)}>Restore and retry in Baton</Button>
                  </div>
                </div> : turn.status !== "running" && turn.error && <div className="turn-error">{turn.error}</div>}
                {turn.status !== "running" && <div className="turn-actions">
                  {turn.answer && <CopyButton text={turn.answer} label="Copy reply" />}
                  {!!turn.changes.length && <IconButton label="Toggle changes for this turn" tooltip="View changes" onClick={() => showDiff(turn.id)}
                    aria-pressed={selectedDiff === turn.id}><GitCompareArrows size={15} /></IconButton>}
                  {turn.completedAt && !turn.error && !turn.external && <span>
                    {Math.max(1, Math.round((turn.completedAt - turn.createdAt) / 1_000))}s
                  </span>}
                  {turn.canRerun && <Button variant="ghost" disabled={branchLocked} onClick={() => rerun(turn)}>Rerun</Button>}
                  {turn.canRerun && rollback && <Button variant="ghost" disabled={branchLocked} onClick={() => rollback(turn)}>Roll back</Button>}
                </div>}
              </div>
            </div>
          </article>
        ))}
      </div>}
    </div>
  );
}
