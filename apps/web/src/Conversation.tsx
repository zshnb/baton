import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { Check, ChevronRight, CircleHelp, FileCode2, GitCompareArrows, ListChecks, LoaderCircle, ShieldAlert, Sparkles, Terminal, Wrench } from "lucide-react";
import type { Interaction, Provider, Turn } from "./types.ts";
import { Stat, totals } from "./Diff.tsx";

export const providerName: Record<Provider, string> = { codex: "Codex", antigravity: "Antigravity" };

export function ProviderMark({ provider, small = false }: { provider: Provider; small?: boolean }) {
  return <span aria-hidden="true" className={`provider-mark ${provider} ${small ? "small" : ""}`}>
    {provider === "codex" ? <Terminal size={small ? 14 : 17} /> : <Sparkles size={small ? 13 : 17} />}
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
          ? <details className="approval-detail">
            <summary>View full tool input</summary>
            <pre tabIndex={0} aria-label="Full tool input">{request.detail}</pre>
          </details>
          : <pre>{request.detail}</pre>)}
        <div className="request-actions">
          <button className="button" disabled={busy} onClick={() => void send({ decision: "deny" })}>Deny</button>
          {request.canAllow && <button className="button primary" disabled={busy} onClick={() => void send({ decision: "allow" })}>Allow once</button>}
        </div>
      </> : <form onSubmit={(event) => {
        event.preventDefault();
        void send({ answers: Object.fromEntries(Object.entries(answers).filter(([, value]) => value).map(([id, value]) => [id, [value]])) });
      }}>
        {request.questions.map((question) => (
          <div key={question.id} className="question-field">
            <label htmlFor={`question-${request.requestId}-${question.id}`}>{question.text}</label>
            {question.options?.length && !question.allowText ? <select
              id={`question-${request.requestId}-${question.id}`} value={answers[question.id] ?? ""}
              onChange={(event) => setAnswers({ ...answers, [question.id]: event.target.value })}>
              <option value="">Choose an option</option>
              {question.options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select> : <input id={`question-${request.requestId}-${question.id}`}
              type={question.secret ? "password" : "text"} autoComplete="off"
              value={answers[question.id] ?? ""}
              onChange={(event) => setAnswers({ ...answers, [question.id]: event.target.value })} />}
          </div>
        ))}
        <div className="request-actions"><button className="button primary" disabled={busy}>Send answers</button></div>
      </form>}
      {error && <p className="request-error" role="alert">{error}</p>}
    </div>
  );
}

const activityIcon = { tool: Wrench, command: Terminal, file_change: FileCode2, plan: ListChecks };
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

export function Conversation({ turns, selectedDiff, preview, interactions, respond, showDiff, opening, retryCodex }: {
  turns: Turn[];
  selectedDiff: string | null;
  preview: boolean;
  interactions: { turnId: string; requests: Interaction[] } | null;
  respond: (turnId: string, requestId: string, payload: ResponsePayload) => Promise<void>;
  showDiff: (turnId: string) => void;
  opening: boolean;
  retryCodex?: (turn: Turn, nativeSessionId: string) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const latestLocalTurn = turns.findLast(({ external }) => !external);
  const retryId = latestLocalTurn?.provider === "codex" && latestLocalTurn.status === "failed"
    ? /^thread\/resume: (?:thread|session) ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (?:already has an active writer|is archived|is still unavailable for retry)\b/i
      .exec(latestLocalTurn.error ?? "")?.[1]
    : undefined;
  useEffect(() => {
    if (!preview && scroll.current && stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [turns, interactions, preview]);
  const time = turns[0]?.createdAt;
  const date = time && new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(time);

  return (
    <div className="conversation" ref={scroll} onScroll={() => {
      if (scroll.current) stick.current = scroll.current.scrollHeight - scroll.current.scrollTop - scroll.current.clientHeight < 110;
    }}>
      {!turns.length ? (
        <div className="empty-thread">
          {opening ? <LoaderCircle className="spin" size={30} /> : <div className="empty-icon"><Terminal size={27} /></div>}
          <h1>{opening ? "Opening thread…" : "Start a thread"}</h1>
          {!opening && <p>Ask a question about the repository or describe a change to make.</p>}
        </div>
      ) : <div className="timeline">
        {date && <div className="date-rule"><span></span><time dateTime={new Date(time!).toISOString()}>
          {new Date(time!).toDateString() === new Date().toDateString() ? "Today" : date}
        </time><span></span></div>}
        {turns.map((turn) => (
          <article className="turn" key={turn.id} aria-label={`${providerName[turn.provider]} turn`}>
            <div className="message-user">
              <div className="user-meta"><b>You</b><time dateTime={new Date(turn.createdAt).toISOString()}>{clock.format(turn.createdAt)}</time></div>
              <div className="bubble">{turn.prompt}</div>
            </div>
            <div className="message-assistant">
              <ProviderMark provider={turn.provider} />
              <div className="assistant-content">
                <div className="assistant-header">
                  <div className="identity"><strong>{providerName[turn.provider]}</strong><span>{turn.modelLabel}</span></div>
                  {!!turn.changes.length && <button className="inline-diff" onClick={() => showDiff(turn.id)}
                    aria-label={`View changes from ${providerName[turn.provider]}`} aria-pressed={selectedDiff === turn.id}>
                    <GitCompareArrows size={14} /><Stat {...totals(turn.changes)} />
                  </button>}
                </div>
                {turn.answer && <div className="markdown"><Markdown skipHtml components={{
                  a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
                  img: ({ alt }) => <span>{alt || "Image"}</span>,
                }}>{turn.answer}</Markdown></div>}
                {turn.activities.length > 0 && (
                  <details className="activity activity-group">
                    <summary><Wrench size={14} /><span>Tool activity ({turn.activities.length})</span><ChevronRight className="activity-arrow" size={14} /></summary>
                    <div className="activities">{turn.activities.map((activity, index) => {
                      const Icon = activityIcon[activity.kind];
                      return activity.detail ? (
                        <details className="activity" key={index}>
                          <summary><Icon size={14} /><span>{activity.label}</span><ChevronRight className="activity-arrow" size={14} /></summary>
                          <pre>{activity.detail}</pre>
                        </details>
                      ) : <div className="activity" key={index}><Icon size={14} /><span>{activity.label}</span></div>;
                    })}</div>
                  </details>
                )}
                {interactions?.turnId === turn.id && interactions.requests.map((request) => (
                  <RequestCard key={request.requestId} request={request} respond={(payload) => respond(turn.id, request.requestId, payload)} />
                ))}
                {turn.status === "running" && <div className="turn-state" role="status"><LoaderCircle size={14} className="spin" /> Working…</div>}
                {turn === latestLocalTurn && retryId ? <div className="request-card">
                  <div className="request-title">Codex couldn't resume this conversation</div>
                  <p className="handoff-note">Finish any running turn in Codex Desktop and archive that chat. Baton can restore it and retry your message.</p>
                  <div className="request-actions">
                    <button className="button" type="button" disabled={!retryCodex} onClick={() => retryCodex?.(turn, retryId)}>Restore and retry in Baton</button>
                  </div>
                </div> : turn.status !== "running" && turn.error && <div className="turn-error">{turn.error}</div>}
                {turn.status === "completed" && turn.completedAt && !turn.error && !turn.external && (
                  <div className="turn-state"><Check size={14} /> Completed in {Math.max(1, Math.round((turn.completedAt - turn.createdAt) / 1_000))}s</div>
                )}
              </div>
            </div>
          </article>
        ))}
      </div>}
    </div>
  );
}
