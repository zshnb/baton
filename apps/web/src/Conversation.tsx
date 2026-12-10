import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Component, createContext, useContext, type ReactNode } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import { ArrowDown, Check, ChevronDown, ChevronUp, X, CircleHelp, Copy, FileCode2, GitCompareArrows, ListChecks, LoaderCircle, Pi, ShieldAlert, Terminal, Wrench } from "lucide-react";
import { Button, IconButton, Input, RadioChoices, Select } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { ChangedFileRow, FileAttachmentCard, FileChip, type FileLocation } from "./components/ui/FilePresentation.tsx";
import { Collapsible, Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { apiUrl, streamCommandOutput } from "./client.ts";
import type { CommandOutput, Interaction, Provider, Turn } from "./types.ts";
import { providerIds, providerName } from "./types.ts";
import { Stat, totals } from "./diff-stats.tsx";
import { conversationMarkdown } from "./markdown.ts";
import { isProjectFileLink, projectFileHref, projectFileLocation, relativeProjectPath } from "./links.ts";
import { messageFileMentions, providerMention } from "./mentions.ts";
import { stepFilePaths } from "./activity-files.ts";
import { turnReplySections } from "./turn-reply.ts";

export function BatonMark() {
  return <span className="brand-mark" aria-hidden="true"><i></i><i></i></span>;
}

export function ProviderMark({ provider, small = false, labelled = false }: { provider: Provider; small?: boolean; labelled?: boolean }) {
  const name = labelled ? providerName[provider] : undefined;
  return <span role={labelled ? "img" : undefined} aria-label={name} aria-hidden={labelled ? undefined : true}
    title={name} className={`provider-mark ${provider}${small ? " small" : ""}`}>
    {provider === "claude" && <Terminal size={small ? 13 : 16} aria-hidden="true" />}
    {provider === "pi" && <Pi size={small ? 14 : 17} aria-hidden="true" />}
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
    <div className="request-card" onKeyDown={(event) => {
      if (request.kind !== "approval" || event.repeat || event.defaultPrevented
        || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) void send({ decision: "deny" });
      } else if (!busy && event.key === "Enter" && (event.metaKey || event.ctrlKey) && request.canAllow) {
        event.preventDefault();
        void send({ decision: "allow" });
      }
    }}>
      <div className="request-title">{request.kind === "approval" ? <ShieldAlert size={16} /> : <CircleHelp size={16} />}
        {request.kind === "approval" ? request.title : "Input requested"}</div>
      {request.kind === "approval" ? <>
        {request.detail && (request.detail.length > 8_000
          ? <Collapsible className="approval-detail" label="View full tool input">
            <pre tabIndex={0} aria-label="Full tool input">{request.detail}</pre>
          </Collapsible>
          : <pre>{request.detail}</pre>)}
        <div className="request-actions">
          <Button disabled={busy} aria-keyshortcuts="Escape" onClick={() => void send({ decision: "deny" })}>Deny <kbd>Esc</kbd></Button>
          {request.canAllow && <Button variant="primary" className="accent-action" disabled={busy} aria-keyshortcuts="Meta+Enter Control+Enter" onClick={() => void send({ decision: "allow" })}>Allow once <kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"}↵</kbd></Button>}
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

const StreamingMarkdown = createContext(false);

const ParsedMarkdown = memo(function ParsedMarkdown({ text, components, prefix }: { text: string; components: Components; prefix: string }) {
  return <Markdown {...conversationMarkdown} components={components} remarkRehypeOptions={{ clobberPrefix: prefix }}>{text}</Markdown>;
});

const ReplyMarkdown = memo(function ReplyMarkdown({ text, components, prefix, streaming }: {
  text: string; components: Components; prefix: string; streaming: boolean;
}) {
  const deferred = useDeferredValue(text);
  return <StreamingMarkdown.Provider value={streaming}>
    <ParsedMarkdown components={components} prefix={prefix} text={streaming ? deferred : text} />
  </StreamingMarkdown.Provider>;
});

function CopyButton({ text, label, showLabel = false }: { text: string; label: string; showLabel?: boolean }) {
  const copy = useCopy();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);
  const onClick = () => {
    void copy(text, "Copied to clipboard").then((success) => {
      if (showLabel && success) setCopied(true);
    });
  };
  return showLabel
    ? <Button variant="ghost" className="copy-code" aria-label={label} onClick={onClick}><Copy size={14} /> {copied ? "Copied" : "Copy"}</Button>
    : <IconButton label={label} onClick={onClick}><Copy size={14} /></IconButton>;
}

const CodePreview = lazy(() => import("./PatchPreview.tsx").then(({ CodePreview }) => ({ default: CodePreview })));
class HighlightCode extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function CodeCard({ source, language, children }: { source: string; language: string; children: React.ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const [visible, setVisible] = useState(false);
  const streaming = useContext(StreamingMarkdown);
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!element.current || streaming || language === "Code" || source.length > 80_000) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: "200px" });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [language, streaming, source.length > 80_000]);
  const long = source.split("\n").length > 24;
  const fallback = <pre tabIndex={0} aria-label={`${language} code`}>{children}</pre>;
  return <div className="code-card" ref={element}>
    <div className="code-heading"><span>{language}</span>
      {long && <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Collapse" : "Expand"}
      </Button>}
      <CopyButton text={source} label="Copy code" showLabel />
    </div>
    <div className={long && !expanded ? "code-viewport clipped" : "code-viewport"}>
      {visible && !streaming && language !== "Code" && source.length <= 80_000
        ? <HighlightCode key={language} fallback={fallback}><Suspense fallback={fallback}>
          <CodePreview source={source} language={language.toLowerCase()} />
        </Suspense></HighlightCode> : fallback}
    </div>
  </div>;
}

function ImageAttachment({ src, name, loading }: { src: string; name: string; loading?: "lazy" }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="attachment-preview" onClick={() => setOpen(true)} aria-label={`Preview ${name}`}>
      <img src={src} alt={name} loading={loading} />
    </button>
    {open && <Dialog className="image-dialog" title={name} close={() => setOpen(false)}>
      <DialogClose render={<IconButton label="Close image preview"><X size={18} /></IconButton>} />
      <img src={src} alt={name} />
    </Dialog>}
  </>;
}

function TurnTime({ start, end, running }: { start: number; end: number | null; running: boolean }) {
  const [now, setNow] = useState(() => running ? Date.now() : start);
  useEffect(() => {
    if (!running) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running, start]);
  if (!running && end === null) return null;
  const elapsed = Math.max(0, Math.floor(((running ? now : end ?? start) - start) / 1_000));
  const hours = Math.floor(elapsed / 3_600);
  const minutes = Math.floor(elapsed / 60) % 60;
  const seconds = elapsed % 60;
  return <time className="turn-time" title="Elapsed time" dateTime={`PT${elapsed}S`}>
    {hours ? `${hours}h ` : ""}{hours || minutes ? `${minutes}m ` : ""}{seconds}s
  </time>;
}

const markdownComponents: Components = {
  ...conversationMarkdown.components,
  pre: ({ children, node }) => {
    const code = node?.children[0];
    if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
    const language = String(code.properties.className ?? "").match(/language-([^\s,]+)/)?.[1] ?? "Code";
    const source = code.children.map((child) => child.type === "text" ? child.value : "").join("");
    return <CodeCard language={language} source={source}>{children}</CodeCard>;
  },
};

export type PendingTurn = Turn & { preparing?: boolean; filePreviews: { name: string; src?: string }[] };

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
    {output?.text && <div className="code-card command-output">
      <div className="code-heading"><span>Command output</span><CopyButton text={output.text} label="Copy command output" /></div>
      <pre ref={scroll} tabIndex={0} aria-label="Command output" onScroll={(event) => {
      const element = event.currentTarget;
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 30;
    }}>{output.text}</pre></div>}
    {error || !output?.text ? <div className="activity-note" role="status">
      {error || (output?.finished ? "No command output." : "Waiting for output…")}
    </div> : null}
  </>;
}

type ConversationProps = {
  threadId: string;
  workspacePath?: string;
  turns: Turn[];
  pending?: PendingTurn;
  selectedDiff: string | null;
  interactions: { turnId: string; requests: Interaction[]; activity?: string } | null;
  respond: (turnId: string, requestId: string, payload: ResponsePayload) => Promise<void>;
  showDiff: (turnId: string, path?: string) => void;
  opening: boolean;
  readingPositions: Map<string, number>;
  findOpen: boolean;
  closeFind: () => void;
  disclosures: Map<string, boolean>;
  retryTurn?: (turn: Turn) => void;
  retryCodex?: (turn: Turn, nativeSessionId: string) => void;
  rerun: (turn: Turn) => void;
  previewVariant: (id: string, applied: boolean) => void;
  compareVariants: (turn: Turn) => void;
  rollback?: (turn: Turn) => void;
  branchLocked: boolean;
};

export const Conversation = memo(function Conversation({ threadId, turns, pending, selectedDiff, interactions, opening, readingPositions, findOpen, closeFind, projectLabel, branch, onRoute, ...actions }: ConversationProps & {
  projectLabel?: string;
  branch?: string;
  onRoute: (provider: Provider, mention: string) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(!readingPositions.has(threadId));
  const restored = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const turnHistory = useRef(turns);
  useLayoutEffect(() => { turnHistory.current = turns; }, [turns]);
  const findChangedTurn = useCallback((path: string, branch?: string) => turnHistory.current.findLast(
    (turn) => turn.gitBranch === branch && turn.changes.some((change) => change.path === path),
  )?.id, []);
  const visibleTurns = pending ? [...turns, pending] : turns;
  const latestLocalTurn = turns.findLast(({ external }) => !external);
  const retryId = latestLocalTurn?.provider === "codex" && latestLocalTurn.status === "failed"
    ? /^thread\/resume: (?:thread|session) ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (?:is archived|is still unavailable for retry\. thread\/resume: (?:thread|session) \1 is archived)\b/i
      .exec(latestLocalTurn.error ?? "")?.[1]
    : undefined;
  useLayoutEffect(() => {
    if (opening || !scroll.current) return;
    if (!restored.current) {
      restored.current = true;
      scroll.current.scrollTop = readingPositions.get(threadId) ?? scroll.current.scrollHeight;
      setAway(!stick.current);
    }
    if (pending) stick.current = true;
    if (stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [opening, turns, pending, interactions, threadId, readingPositions]);
  const hasTurns = visibleTurns.length > 0;
  useEffect(() => {
    if (!timeline.current) return;
    const observer = new ResizeObserver(() => {
      if (scroll.current && stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    });
    observer.observe(timeline.current);
    return () => observer.disconnect();
  }, [hasTurns]);

  const [query, setQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => {
    const search = findOpen ? query.trim().toLowerCase() : "";
    return search ? visibleTurns.filter((turn) => [turn.prompt, turn.answer, ...(turn.steers ?? []).map(({ prompt }) => prompt)]
      .some((text) => text.toLowerCase().includes(search))) : [];
  }, [findOpen, query, visibleTurns]);
  const index = findIndex % (matches.length || 1);
  const match = matches[index];
  const stepFind = (delta: number) => setFindIndex((index + delta + matches.length) % matches.length);
  useEffect(() => {
    if (findOpen) findInput.current?.focus();
    else { setQuery(""); setFindIndex(0); }
  }, [findOpen]);
  useEffect(() => {
    if (!match) return;
    stick.current = false;
    scroll.current?.querySelector(`[data-turn-id="${CSS.escape(match.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [match?.id]);

  return (
    <div className="conversation-area">
    {findOpen && <div className="conversation-find" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      closeFind();
    }}>
      <Input ref={findInput} aria-label="Find in conversation" placeholder="Find in conversation…" value={query}
        onChange={(event) => { setQuery(event.target.value); setFindIndex(0); }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter" && matches.length) {
            stepFind(event.shiftKey ? -1 : 1);
          }
        }} />
      <small role="status" aria-label={match ? `Match ${index + 1} of ${matches.length}` : "No matches"}>{query && `${match ? index + 1 : 0} / ${matches.length}`}</small>
      <IconButton label="Previous match" disabled={!matches.length} onClick={() => stepFind(-1)}><ChevronUp size={15} /></IconButton>
      <IconButton label="Next match" disabled={!matches.length} onClick={() => stepFind(1)}><ChevronDown size={15} /></IconButton>
      <IconButton label="Close conversation search" onClick={closeFind}><X size={16} /></IconButton>
    </div>}
    <div className="conversation" ref={scroll} onScroll={(event) => {
      const element = event.currentTarget;
      stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 110;
      setAway(!stick.current);
      if (stick.current) readingPositions.delete(threadId);
      else readingPositions.set(threadId, element.scrollTop);
    }}>
      {!visibleTurns.length ? (
        <div className="empty-thread">
          {opening ? <LoaderCircle className="spin" size={24} /> : <BatonMark />}
          <h2>{opening ? "Opening thread…" : "What are we working on?"}</h2>
          {!opening && <>
            {projectLabel && <div className="empty-project">{projectLabel}{branch && <span className="branch">{branch}</span>}</div>}
            <div className="route-hints" role="group" aria-label="Route a message">
              {providerIds.map((provider) => <Button key={provider} data-provider={provider}
                onClick={() => onRoute(provider, "@" + providerMention[provider])}>
                <i className="provider-color-dot" />@{providerMention[provider]}
              </Button>)}
            </div>
            <p className="empty-shortcuts"><kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl+"}K</kbd> Command Palette · <kbd>@</kbd> Files · <kbd>$</kbd> Skills</p>
          </>}
        </div>
      ) : <div className="timeline" ref={timeline}>
        {visibleTurns.map((turn) => (
          <TurnItem key={turn.id} turn={turn} pending={turn === pending ? pending : undefined}
            diffSelected={selectedDiff === turn.id} matched={match?.id === turn.id} interactions={interactions?.turnId === turn.id ? interactions : null}
            retryId={turn === latestLocalTurn ? retryId : undefined} findChangedTurn={findChangedTurn} {...actions} />
        ))}
      </div>}
    </div>
    {away && hasTurns && <Button className="jump-to-bottom" variant="secondary" onClick={() => {
      if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    }}><ArrowDown size={15} /> Latest reply</Button>}
    </div>
  );
});

type RenderFile = (file: FileLocation, href?: string, showDirectory?: boolean) => ReactNode;

const PromptWithFiles = memo(function PromptWithFiles({ text, renderFile }: { text: string; renderFile: RenderFile }) {
  const mentions = useMemo(() => messageFileMentions(text).map((mention) => {
    const line = text[mention.start + 1] !== '"' ? /:(\d+(?::\d+)?)$/.exec(mention.query) : null;
    const file = line ? { path: mention.query.slice(0, line.index), line: line[1] } : { path: mention.query };
    return { ...mention, file, href: line ? projectFileHref(file.path) + line[0] : undefined };
  }), [text]);
  const uniquePathsByName = new Map<string | undefined, Set<string>>();
  for (const { file } of mentions) {
    const name = file.path.split("/").at(-1);
    const paths = uniquePathsByName.get(name) ?? new Set<string>();
    paths.add(file.path);
    uniquePathsByName.set(name, paths);
  }
  let end = 0;
  return <>{mentions.map(({ start, end: nextEnd, file, href }) => {
    const preceding = text.slice(end, start);
    end = nextEnd;
    const paths = uniquePathsByName.get(file.path.split("/").at(-1));
    return <Fragment key={start}>{preceding}{renderFile(file, href, (paths?.size ?? 0) > 1)}</Fragment>;
  })}{text.slice(end)}</>;
});

const visibleChangedFiles = 4;
function TurnChanges({ turn, showDiff, defaultOpen, onOpenChange }: {
  turn: Turn;
  showDiff: ConversationProps["showDiff"];
  defaultOpen?: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const hidden = turn.changes.length - visibleChangedFiles;
  return <Collapsible className="turn-files" defaultOpen={defaultOpen ?? true} onOpenChange={onOpenChange}
    label={<><GitCompareArrows size={15} aria-hidden="true" />
      <span>Changed {turn.changes.length} {turn.changes.length === 1 ? "file" : "files"}</span>
      <Stat {...totals(turn.changes)} /></>}>
    <div className="turn-file-list">
      {(showAll ? turn.changes : turn.changes.slice(0, visibleChangedFiles)).map((file) =>
        <ChangedFileRow key={file.path} file={file} threadId={turn.threadId} select={() => showDiff(turn.id, file.path)} />)}
    </div>
    {hidden > 0 && <Button variant="ghost" className="turn-files-more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
      {showAll ? "Show fewer files" : `Show ${hidden} more ${hidden === 1 ? "file" : "files"}`}
    </Button>}
  </Collapsible>;
}

const TurnItem = memo(function TurnItem({ turn, pending, diffSelected, matched, disclosures, interactions, respond, showDiff, retryId,
  retryCodex, retryTurn, rerun, previewVariant, compareVariants, rollback, branchLocked, workspacePath, findChangedTurn }: Omit<
  ConversationProps, "threadId" | "turns" | "selectedDiff" | "opening" | "readingPositions" | "findOpen" | "closeFind"
> & { turn: Turn; diffSelected: boolean; matched: boolean; retryId?: string; findChangedTurn: (path: string, branch?: string) => string | undefined }) {
  function disclosure(key: string) {
    const id = `${turn.threadId}:${turn.id}:${key}`;
    return { defaultOpen: disclosures.get(id), onOpenChange: (open: boolean) => disclosures.set(id, open) };
  }
  const activeLabel = interactions?.activity;
  const trackedActivity = turn.activities.findLast((activity) => activity.label === activeLabel);
  const { id, threadId, gitBranch, changes } = turn;
  const renderFile = useCallback<RenderFile>((file, href, showDirectory) => {
    const path = relativeProjectPath(file.path, workspacePath);
    const changed = changes.find((change) => change.path === path);
    const name = path.split("/").at(-1);
    const sameName = name && changes.some(({ path: other }) => other !== path && other.split("/").at(-1) === name);
    return <FileChip file={file} href={href} threadId={threadId} workspacePath={workspacePath} deleted={changed?.status === "D"}
      showDirectory={showDirectory || !!sameName}
      viewDiff={changed ? () => showDiff(id, path) : undefined}
      findViewDiff={() => {
        const target = findChangedTurn(path, gitBranch);
        return target ? () => showDiff(target, path) : undefined;
      }} />;
  }, [changes, findChangedTurn, gitBranch, id, showDiff, threadId, workspacePath]);
  const replyComponents = useMemo<Components>(() => ({
    ...markdownComponents,
    a: ({ node: _node, ...props }) => {
      const file = props.href && isProjectFileLink(props.href) ? projectFileLocation(props.href) : undefined;
      return file?.path ? renderFile(file, props.href) : <DesktopLink {...props} threadId={threadId} />;
    },
  }), [renderFile, threadId]);

  return (
    <article className="turn" data-turn-id={turn.id} data-search-match={matched || undefined} aria-label={`${providerName[turn.provider]} turn`}>
      <div className="message-user">
        {(!!turn.images?.length || !!turn.attachments?.length || (!!pending?.filePreviews.length)) &&
          <div className="message-attachments" role="group" aria-label="Attachments">
            {turn.images?.map(({ id, name }) => <ImageAttachment key={id} src={apiUrl(`/images/${id}`)} name={name} loading="lazy" />)}
            {turn.attachments?.map(({ id, name }) => <FileAttachmentCard key={id} name={name} href={apiUrl(`/attachments/${id}`)} />)}
            {pending?.filePreviews.map(({ name, src }, index) => src
              ? <ImageAttachment key={src} src={src} name={name} />
              : <FileAttachmentCard key={index} name={name} />)}
          </div>}
        {turn.prompt && <div className="bubble"><PromptWithFiles text={turn.prompt} renderFile={renderFile} /></div>}
        <div className="user-meta"><time dateTime={new Date(turn.createdAt).toISOString()}>{clock.format(turn.createdAt)}</time>
          {turn.prompt && <CopyButton text={turn.prompt} label="Copy message" />}</div>
      </div>
      <div className="message-assistant">
        <div className="assistant-content">
          {turn.variants && <div className="variant-strip" role="group" aria-label="Turn variants">
            {turn.variants.map((variant) => <Button key={variant.id} variant="ghost" data-provider={variant.provider}
              aria-pressed={variant.id === turn.id} disabled={branchLocked}
              onClick={() => previewVariant(variant.id, variant.applied)}>
              <i className="provider-color-dot" aria-label={providerName[variant.provider]} />{variant.modelLabel}
              <Stat {...variant} />{variant.applied && <Check className="applied-variant" size={13} aria-label="Applied" />}{variant.status === "completed" ? "" : ` · ${variant.status}`}
            </Button>)}
            {turn.variants.filter(({ canCompare }) => canCompare).length > 1 &&
              <Button className="variant-compare" variant="ghost" onClick={() => compareVariants(turn)}><GitCompareArrows size={14} />Compare</Button>}
          </div>}
          <div className="assistant-header">
            <div className="identity"><ProviderMark provider={turn.provider} />
              <strong>{providerName[turn.provider]}</strong>
              <span className="identity-model">{turn.modelLabel}</span>
              {(!pending || pending.preparing) && <TurnTime start={turn.createdAt} end={turn.completedAt} running={turn.status === "running"} />}
              {turn.external && <span className="synced">Synced from native client</span>}</div>
            {!!turn.changes.length && <button className="inline-diff" onClick={() => showDiff(turn.id)}
              aria-label={`View changes from ${providerName[turn.provider]}`} aria-pressed={diffSelected}>
              <GitCompareArrows size={14} /><Stat {...totals(turn.changes)} />
            </button>}
          </div>
          {!!turn.reasoning && <Collapsible {...disclosure("thinking")} className="activity activity-group" label={<>• Thinking</>}>
            <div className="thinking markdown"><ReplyMarkdown streaming={turn.status === "running"} components={replyComponents} prefix={`thinking-${turn.id}-`} text={turn.reasoning} /></div>
          </Collapsible>}
          {turn.activities.length > 0 && (
            <Collapsible {...disclosure("steps")} className="activity activity-group"
              label={<>{turn.status === "running" ? <i className="working-dot running-state" /> : <Wrench size={14} />}<span>{turn.status === "running" && trackedActivity &&
                <span className="current-step">{trackedActivity.label} · </span>}
                {turn.activities.length} {turn.activities.length === 1 ? "step" : "steps"}</span></>}>
              <div className="activities">{turn.activities.map((activity, index) => {
                const Icon = activityIcon[activity.kind];
                const paths = stepFilePaths(activity);
                const label = paths.length ? activity.kind === "file_change" ? "Edit" : activity.kind === "command" ? "Command" : "Read" : activity.label;
                const files = paths.length ? <div className="step-files">{paths.map((path) =>
                  <Fragment key={path}>{/^file:\/\//i.test(path) ? renderFile(projectFileLocation(path), path) : renderFile({ path })}</Fragment>)}</div> : undefined;
                const key = activity.commandId ?? (activity.activityId ? "call:" + activity.activityId : String(index));
                return activity.detail || activity.commandId ? (
                  <Collapsible {...disclosure(key)} className="activity" key={key} aside={files}
                    label={<><Icon size={14} /><span>{label}</span></>}>
                    {activity.commandId ? <>
                      {files && <pre>{activity.label}</pre>}
                      <CommandLog turnId={turn.id} commandId={activity.commandId} />
                    </> : <pre>{activity.detail}</pre>}
                  </Collapsible>
                ) : <div className="activity" key={key}><Icon size={14} /><span>{label}</span>{files}</div>;
              })}</div>
            </Collapsible>
          )}
          {turnReplySections(turn).map(({ answer, steer }, index) => <Fragment key={index}>
            {answer.trim() && <div className="markdown"><ReplyMarkdown streaming={turn.status === "running"} components={replyComponents} prefix={`answer-${turn.id}-${index}-`} text={answer} /></div>}
            {steer && <div className="steered-message">
              <div className="bubble"><PromptWithFiles text={steer.prompt} renderFile={renderFile} /></div>
              <div className="user-meta"><span>Steered ·</span>
                <time dateTime={new Date(steer.createdAt).toISOString()}>{clock.format(steer.createdAt)}</time>
                <CopyButton text={steer.prompt} label="Copy steered message" />
              </div>
            </div>}
          </Fragment>)}
          {turn.status === "running" && <div className="turn-state" role="status">
            <span className="working-dot" aria-hidden="true" />
            <span className="turn-state-label">
              {pending ? (pending.preparing ? "Preparing checkpoint…" : "Sending…") : (!trackedActivity && activeLabel) || "Working…"}
            </span>
          </div>}
          {interactions?.turnId === turn.id && interactions.requests.map((request) => (
            <RequestCard key={request.requestId} request={request} respond={(payload) => respond(turn.id, request.requestId, payload)} />
          ))}
          {retryId ? <div className="request-card">
            <div className="request-title">Codex couldn't resume this conversation</div>
            <p className="handoff-note">Baton can restore the archived Codex chat and retry your message.</p>
            <div className="request-actions">
              <Button disabled={!retryCodex} onClick={() => retryCodex?.(turn, retryId)}>Restore and retry in Baton</Button>
            </div>
          </div> : turn.status !== "running" && turn.error && <div className="turn-error">{turn.error}</div>}
          {!!turn.changes.length && <TurnChanges turn={turn} showDiff={showDiff} {...disclosure("changed-files")} />}
          {turn.status !== "running" && <div className="turn-actions">
            {turn.answer && <CopyButton text={turn.answer} label="Copy reply" />}
            {turn.canRerun && <Button variant="ghost" disabled={branchLocked} onClick={() => rerun(turn)}>Edit and rerun</Button>}
            {turn.canRerun && retryTurn && (turn.status === "failed" || turn.status === "interrupted") &&
              <Button variant="ghost" disabled={branchLocked} onClick={() => retryTurn(turn)}>Retry</Button>}
            {turn.canRerun && rollback && <Button variant="ghost" disabled={branchLocked} onClick={() => rollback(turn)}>Roll back</Button>}
          </div>}
        </div>
      </div>
    </article>
  );
});
