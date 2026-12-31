import { ConversationNavigator, type JumpRef } from "./ConversationNavigator.tsx";
import { ArtifactPreview } from "./ArtifactPreview.tsx";
import { SelectionQuote } from "./SelectionQuote.tsx";
import { splitPrompt, type DraftQuote } from "./quotes.ts";
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useDeferredValue, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Component, createContext, useContext, type ReactNode } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import { ArrowDown, ArrowRight, Check, ChevronDown, ChevronUp, X, CircleHelp, Copy, FileCode2, GitCompareArrows, ImageOff, ListChecks, LoaderCircle, Moon, Pi, RefreshCcw, RotateCw, ShieldAlert, Terminal, Undo2, Wrench } from "lucide-react";
import { Button, IconButton, Input, RadioChoices, Select } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { FileContextMenu } from "./components/ui/FileContextMenu.tsx";
import { ChangedFileRow, FileAttachmentCard, FileChip, type FileLocation } from "./components/ui/FilePresentation.tsx";
import { ImageViewer, type ViewerImage } from "./components/ui/ImageViewer.tsx";
import { Collapsible } from "./components/ui/Overlays.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { apiUrl, streamCommandOutput, threadImageUrl } from "./client.ts";
import type { CommandOutput, Interaction, NativeSessionSummary, Provider, Turn } from "./types.ts";
import { providerIds, providerName } from "./types.ts";
import { timelineSessionMeta } from "./native-sessions.ts";
import { Stat, totals } from "./diff-stats.tsx";
import { imageMimeTypeForName, isDisplayImagePath } from "./images.ts";
import { conversationMarkdown } from "./markdown.ts";
import { isHttpUrl, isHttpsImageUrl, isProjectFileLink, isWorkspaceFilePath, projectFileHref, projectFileLocation, relativeProjectPath } from "./links.ts";
import { messageFileMentions, providerMention } from "./mentions.ts";
import { stepFilePaths } from "./activity-files.ts";
import { turnReplySections } from "./turn-reply.ts";
import { progressWarning, type TurnProgress } from "./turn-progress.ts";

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
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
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
        void send({ answers: Object.fromEntries(Object.entries(answers).filter(([, values]) => values.length)) });
      }}>
        {request.questions.map((question) => {
          const id = `question-${request.requestId}-${question.id}`;
          const values = answers[question.id] ?? [];
          const value = values[0] ?? "";
          const setValues = (next: string[]) => setAnswers((previous) => ({ ...previous, [question.id]: next }));
          const onChange = (answer: string) => setValues(answer ? [answer] : []);
          const options = !question.allowText ? question.options?.map(({ id, label }) => ({ value: id, label })) : undefined;
          const Choice = (options?.length ?? 0) > 4 ? Select : RadioChoices;
          return <div key={question.id} className="question-field">
            {options?.length ? <>
              <span id={id}>{question.text}</span>
              {question.multiple ? <div role="group" aria-labelledby={id} style={{ display: "grid", gap: 4 }}>
                {options.map(({ value, label }) => <label key={value}>
                  <input type="checkbox" checked={values.includes(value)} disabled={busy}
                    onChange={(event) => setValues(event.target.checked
                      ? [...values, value] : values.filter((item) => item !== value))} /> {label}
                </label>)}
              </div> : <Choice label={question.text} labelledBy={id} value={value || null} options={options} disabled={busy}
                onChange={onChange} placeholder="Choose an option" />}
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
const InsideLink = createContext(false);

type HastNode = { type?: string; tagName?: string; children?: unknown[] };
function hasImageChild(node?: HastNode): boolean {
  if (!node?.children) return false;
  for (const child of node.children) {
    if (!child || typeof child !== "object") continue;
    const element = child as HastNode;
    if (element.type === "element" && element.tagName === "img") return true;
    if (hasImageChild(element)) return true;
  }
  return false;
}

function remoteImageName(url: string): string {
  try {
    const segment = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return segment ? decodeURIComponent(segment) : "Image";
  } catch {
    return "Image";
  }
}

function buildLocalViewerImage(options: {
  src: string;
  path: string;
  threadId: string;
  turnId: string;
  workspacePath?: string;
  alt?: string;
  title?: string;
}): ViewerImage {
  const inProject = isWorkspaceFilePath(options.path, options.workspacePath);
  const displayPath = inProject ? relativeProjectPath(options.path, options.workspacePath) : options.path;
  const name = displayPath.split("/").at(-1) || options.alt || "Image";
  return {
    src: threadImageUrl(options.threadId, options.src, options.turnId),
    name,
    alt: options.alt || options.title,
    mimeType: imageMimeTypeForName(displayPath),
    copyPath: displayPath,
    projectFile: { threadId: options.threadId, path: displayPath },
  };
}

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

function useDiagram(source: string | null) {
  const [result, setResult] = useState<{ source: string; url: string | null }>();
  useEffect(() => {
    setResult(undefined);
    if (source === null) return;
    let cancelled = false;
    let url: string | undefined;
    void (async () => {
      try {
        const { renderDiagram } = await import("./mermaid.ts");
        if (cancelled) return;
        const blob = await renderDiagram(source);
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        const image = new Image();
        image.src = url;
        await image.decode();
        if (cancelled) return;
        setResult({ source, url });
      } catch {
        if (!cancelled) setResult({ source, url: null });
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source]);
  return result?.source === source ? result?.url : undefined;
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
  const [showSource, setShowSource] = useState(false);
  const isMermaid = language.toLowerCase() === "mermaid";
  const diagram = useDiagram(isMermaid && visible && !streaming && source.length <= 50_000 ? source : null);
  const preview = diagram && !showSource;
  const long = source.split("\n").length > 24;
  const fallback = <pre tabIndex={0} aria-label={`${language} code`}>{children}</pre>;
  return <div className="code-card" data-language={language} ref={element}>
    <div className="code-heading"><span>{language}</span>
      {diagram && <Button variant="ghost" onClick={() => setShowSource(!showSource)}>
        {showSource ? "Diagram" : "Source"}
      </Button>}
      {diagram === null && <span role="status">Unable to render diagram</span>}
      {!preview && long && <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Collapse" : "Expand"}
      </Button>}
      <CopyButton text={source} label="Copy code" showLabel />
    </div>
    {preview ? <div className="diagram-preview" tabIndex={0}>
      <img src={diagram} alt="Mermaid diagram" />
    </div> : <div className={long && !expanded ? "code-viewport clipped" : "code-viewport"}>
      {visible && !streaming && !isMermaid && language !== "Code" && source.length <= 80_000
        ? <HighlightCode key={language} fallback={fallback}><Suspense fallback={fallback}>
          <CodePreview source={source} language={language.toLowerCase()} />
        </Suspense></HighlightCode> : fallback}
    </div>}
  </div>;
}

function ImageThumbnail({ src, name, loading, onOpen, onError }: {
  src: string; name: string; loading?: "lazy"; onOpen: () => void; onError?: () => void;
}) {
  return (
    <button type="button" className="attachment-preview" onClick={onOpen} aria-label={`Preview ${name}`}>
      <img src={src} alt={name} loading={loading} onError={onError} />
    </button>
  );
}

function MarkdownImage({ src, alt, title, threadId, turnId, workspacePath, registerImage, openGallery, findViewDiff }: {
  src?: string;
  alt?: string;
  title?: string;
  threadId: string;
  turnId: string;
  workspacePath?: string;
  registerImage: (key: string, image: ViewerImage | null) => void;
  openGallery: (key: string, fallback: ViewerImage) => void;
  findViewDiff: (path: string) => (() => void) | undefined;
}) {
  const streaming = useContext(StreamingMarkdown);
  const insideLink = useContext(InsideLink);
  const galleryKey = useId();
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [retry, setRetry] = useState(0);
  const imageRef = useRef<HTMLImageElement>(null);
  const wasStreaming = useRef(streaming);

  const trimmed = src?.trim() ?? "";
  const isRemote = isHttpsImageUrl(trimmed);
  const isLocal = !isRemote && isProjectFileLink(trimmed);
  const isPlainHttp = !isRemote && !isLocal && isHttpUrl(trimmed);

  const resolved = useMemo(() => {
    if (isRemote) {
      const url = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
      const name = remoteImageName(url);
      const viewer: ViewerImage = { src: url, name, alt: alt || title, externalUrl: url };
      return { kind: "remote" as const, url, name, viewer, deferLoad: false, inProject: false, displayPath: url };
    }
    if (isLocal) {
      const { path } = projectFileLocation(trimmed);
      if (!path) return null;
      const inProject = isWorkspaceFilePath(path, workspacePath);
      const displayPath = inProject ? relativeProjectPath(path, workspacePath) : path;
      const viewer = buildLocalViewerImage({ src: trimmed, path, threadId, turnId, workspacePath, alt, title });
      const deferLoad = streaming && !isDisplayImagePath(path);
      return { kind: "local" as const, url: viewer.src, name: viewer.name, viewer, deferLoad, inProject, displayPath };
    }
    return null;
  }, [alt, isLocal, isRemote, streaming, threadId, title, trimmed, turnId, workspacePath]);

  const url = resolved?.url ?? "";
  useEffect(() => {
    setStatus("loading");
    setRetry(0);
  }, [url]);

  useEffect(() => {
    const finishedStreaming = wasStreaming.current && !streaming;
    wasStreaming.current = streaming;
    if (finishedStreaming && status === "error") {
      setStatus("loading");
      setRetry((value) => value + 1);
    }
  }, [streaming, status]);

  useLayoutEffect(() => {
    const element = imageRef.current;
    if (!element || !element.complete) return;
    if (element.naturalWidth > 0) setStatus("loaded");
  }, [url, retry]);

  useEffect(() => {
    if (!resolved || insideLink || status !== "loaded") {
      registerImage(galleryKey, null);
      return;
    }
    registerImage(galleryKey, resolved.viewer);
    return () => registerImage(galleryKey, null);
  }, [galleryKey, insideLink, registerImage, resolved, status]);

  if (isPlainHttp) {
    if (insideLink) return <span>{alt || trimmed}</span>;
    return <span className="markdown-image">
      <span className="markdown-image-fallback">
        <ImageOff size={14} aria-hidden="true" />
        <DesktopLink href={trimmed} threadId={threadId}>{alt || trimmed}</DesktopLink>
      </span>
    </span>;
  }

  if (!resolved) return <span>{alt || "Image"}</span>;

  const { name, viewer, deferLoad, inProject, displayPath, kind } = resolved;
  const label = alt || name;

  if (insideLink) {
    if (deferLoad || (status === "error" && !streaming)) return <span>{label}</span>;
    return <img
      key={`${url}#${retry}`}
      ref={imageRef}
      className="markdown-image-inline"
      src={url}
      alt={label}
      title={title}
      referrerPolicy={kind === "remote" ? "no-referrer" : undefined}
      loading="lazy"
      onLoad={() => setStatus("loaded")}
      onError={() => setStatus("error")}
    />;
  }

  if (deferLoad || (status === "error" && streaming)) {
    return <span className="markdown-image">
      <span className="markdown-image-placeholder" role="status">
        <LoaderCircle size={13} className="spin" aria-hidden="true" />
        <span>{label}</span>
      </span>
    </span>;
  }

  if (status === "error") {
    const fallback = <span className="markdown-image-fallback">
      <ImageOff size={14} aria-hidden="true" />
      <span className="markdown-image-fallback-text">{alt && alt !== name ? `${alt} (${name})` : name}</span>
      {kind === "remote" && <DesktopLink href={url} threadId={threadId}>Open</DesktopLink>}
      <Button variant="ghost" className="markdown-image-retry" onClick={() => { setStatus("loading"); setRetry((value) => value + 1); }}>
        <RotateCw size={12} aria-hidden="true" /> Retry
      </Button>
    </span>;
    return <span className="markdown-image">
      {kind === "local"
        ? <FileContextMenu threadId={threadId} workspacePath={workspacePath}
          file={{ path: displayPath }} findViewDiff={inProject ? () => findViewDiff(displayPath) : undefined}>
          {fallback}
        </FileContextMenu>
        : fallback}
    </span>;
  }

  const trigger = <button type="button" className={status === "loading" ? "markdown-image-trigger loading" : "markdown-image-trigger"}
    onClick={() => openGallery(galleryKey, viewer)} aria-label={`Preview ${label}`}>
    <img
      key={`${url}#${retry}`}
      ref={imageRef}
      className="markdown-image-img"
      src={url}
      alt={label}
      title={title}
      referrerPolicy={kind === "remote" ? "no-referrer" : undefined}
      loading="lazy"
      onLoad={() => setStatus("loaded")}
      onError={() => setStatus("error")}
    />
  </button>;

  const caption = title || (alt && alt !== name ? alt : undefined);
  return <span className="markdown-image">
    {status === "loading" && <span className="markdown-image-placeholder" role="status">
      <LoaderCircle size={13} className="spin" aria-hidden="true" />
      <span>{label}</span>
    </span>}
    {kind === "local"
      ? <FileContextMenu threadId={threadId} workspacePath={workspacePath}
        file={{ path: displayPath }} previewImage={() => openGallery(galleryKey, viewer)}
        findViewDiff={inProject ? () => findViewDiff(displayPath) : undefined}>
        {trigger}
      </FileContextMenu>
      : trigger}
    {status === "loaded" && caption && <span className="markdown-image-caption">{caption}</span>}
  </span>;
}

function TurnTime({ start, end, running, progress, waiting }: {
  start: number; end: number | null; running: boolean; progress?: TurnProgress; waiting: boolean;
}) {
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
  const last = running && progress ? new Date(progress.lastActivity) : null;
  const idle = last ? Math.max(0, Math.floor((now - last.getTime()) / 1000)) : 0;
  const warning = running && progress && progressWarning(progress, now, waiting);
  return <><time className="turn-time" title="Elapsed time" dateTime={`PT${elapsed}S`}>
    {hours ? `${hours}h ` : ""}{hours || minutes ? `${minutes}m ` : ""}{seconds}s
  </time>
    {last && <time className="turn-time" title={last.toLocaleTimeString()} dateTime={last.toISOString()}>
      Last activity {idle < 5 ? "just now" : idle < 60 ? `${idle}s ago` : `${Math.floor(idle / 60)}m ago`}
    </time>}
    {warning && <span role="status" className="progress-warning">{warning}</span>}
  </>;
}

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
  nativeSessions?: readonly NativeSessionSummary[];
  pending?: PendingTurn;
  selectedDiff: string | null;
  interactions: { turnId: string; requests: Interaction[]; activity?: string; progress?: TurnProgress } | null;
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

export const Conversation = memo(function Conversation({ threadId, turns, nativeSessions = [], pending, selectedDiff, comparedTurnId, interactions, opening, readingPositions, findOpen, closeFind, projectLabel, branch, onRoute, onScrolledChange, jumpRef, addQuote, ...actions }: ConversationProps & {
  comparedTurnId?: string;
  jumpRef: JumpRef;
  addQuote?: (quote: DraftQuote) => void;
  projectLabel?: string;
  branch?: string;
  onRoute: (provider: Provider, mention: string) => void;
  onScrolledChange: (scrolled: boolean) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(!readingPositions.has(threadId));
  const restored = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const wasScrolled = useRef<boolean | undefined>(undefined);
  const syncTopbar = useCallback((scrollTop: number) => {
    const scrolled = scrollTop > 8;
    if (wasScrolled.current === scrolled) return;
    wasScrolled.current = scrolled;
    onScrolledChange(scrolled);
  }, [onScrolledChange]);
  const pauseAutoScroll = useCallback(() => { stick.current = false; }, []);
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
    const element = scroll.current;
    if (!element) return;
    if (opening) {
      syncTopbar(element.scrollTop);
      return;
    }
    if (!restored.current) {
      restored.current = true;
      element.scrollTop = readingPositions.get(threadId) ?? element.scrollHeight;
      setAway(!stick.current);
    }
    if (pending) stick.current = true;
    if (stick.current) element.scrollTop = element.scrollHeight;
    syncTopbar(element.scrollTop);
  }, [opening, turns, pending, interactions, threadId, readingPositions, syncTopbar]);
  const hasTurns = visibleTurns.length > 0;
  const sessionMeta = useMemo(
    () => timelineSessionMeta(visibleTurns, nativeSessions),
    [visibleTurns, nativeSessions],
  );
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
    scroll.current?.querySelector(`[data-turn-id="${CSS.escape(match.id)}"]`)?.scrollIntoView({ block: "start" });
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
      syncTopbar(element.scrollTop);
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
        {visibleTurns.map((turn, index) => (
          <TurnItem key={turn.id} turn={turn} pending={turn === pending ? pending : undefined}
            comparisonOpen={comparedTurnId === turn.id}
            previousProvider={visibleTurns[index - 1]?.provider}
            previousModel={visibleTurns[index - 1]?.modelLabel}
            sessionNumber={sessionMeta[index]?.sessionNumber}
            multiSession={!!sessionMeta[index]?.multiSession}
            switchedSession={!!sessionMeta[index]?.switchedSession}
            diffSelected={selectedDiff === turn.id} searchQuery={match?.id === turn.id ? query.trim().toLowerCase() : ""}
            pauseAutoScroll={pauseAutoScroll} interactions={interactions?.turnId === turn.id ? interactions : null}
            retryId={turn === latestLocalTurn ? retryId : undefined} findChangedTurn={findChangedTurn} {...actions} />
        ))}
      </div>}
    </div>
    <ConversationNavigator scroll={scroll} turns={visibleTurns} pause={pauseAutoScroll} jumpRef={jumpRef}
      waiting={interactions?.requests.length ? interactions.turnId : undefined} />
    {addQuote && <SelectionQuote scroll={scroll} add={addQuote} />}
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

function PromptQuote({ text, searchQuery, pause }: { text: string; searchQuery: string; pause: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current!;
    const observer = new ResizeObserver(() => setLong(element.scrollHeight > 3 * parseFloat(getComputedStyle(element).lineHeight) + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (searchQuery && text.toLowerCase().includes(searchQuery)) setExpanded(true);
  }, [searchQuery, text]);
  return <blockquote className="prompt-quote">
    <div ref={ref} style={expanded ? undefined : { maxHeight: "3lh", overflow: "hidden" }}>{text}</div>
    {long && <Button variant="ghost" className="prompt-toggle" aria-expanded={expanded}
      onClick={() => { pause(); setExpanded(!expanded); }}>{expanded ? "Collapse quote" : "Expand quote"}</Button>}
  </blockquote>;
}

const promptPreviewLines = 8;
type PromptContentProps = {
  text: string;
  renderFile: RenderFile;
  searchQuery: string;
  pauseAutoScroll: () => void;
};

function PromptBody({ text, renderFile, searchQuery, pauseAutoScroll }: PromptContentProps) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const collapsedToggle = useRef<HTMLButtonElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const element = content.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflows(entry.contentRect.height > promptPreviewLines * lineHeight + 0.5);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (overflows && searchQuery && text.toLowerCase().includes(searchQuery)) setExpanded(true);
  }, [overflows, searchQuery, text]);
  useLayoutEffect(() => {
    if (expanded) return;
    collapsedToggle.current?.scrollIntoView({ block: "nearest" });
    collapsedToggle.current = null;
  }, [expanded]);

  return <>
    <div id={id} className="prompt-viewport" data-clipped={(overflows && !expanded) || undefined}
      style={expanded ? undefined : { maxHeight: `${promptPreviewLines}lh`, overflow: "clip" }}
      onFocusCapture={(event) => {
        if (!overflows || expanded || event.target.getBoundingClientRect().bottom <= event.currentTarget.getBoundingClientRect().bottom) return;
        pauseAutoScroll();
        setExpanded(true);
      }}>
      <div ref={content}><PromptWithFiles text={text} renderFile={renderFile} /></div>
    </div>
    {overflows && <Button variant="ghost" className="prompt-toggle" aria-controls={id} aria-expanded={expanded}
      onClick={(event) => {
        pauseAutoScroll();
        if (expanded) collapsedToggle.current = event.currentTarget;
        setExpanded(!expanded);
      }}>
      {expanded ? "Collapse message" : "Expand message"}
      {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
    </Button>}
  </>;
}

const PromptBubble = memo(function PromptBubble({ text, ...props }: PromptContentProps) {
  const { quotes, body } = splitPrompt(text);
  return <div className="bubble">
    {quotes.map((quote, index) => <div className="prompt-quote-group" key={index}>
      <PromptQuote text={quote.text} searchQuery={props.searchQuery} pause={props.pauseAutoScroll} />
      {quote.reply && <div className="prompt-quote-reply"><PromptBody text={quote.reply} {...props} /></div>}
    </div>)}
    {body && <PromptBody text={body} {...props} />}
  </div>;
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

const TurnItem = memo(function TurnItem({ turn, pending, previousProvider, previousModel, sessionNumber, multiSession, switchedSession, diffSelected, comparisonOpen, searchQuery, pauseAutoScroll, disclosures, interactions, respond, showDiff, retryId,
  retryCodex, retryTurn, rerun, previewVariant, compareVariants, rollback, branchLocked, workspacePath, findChangedTurn }: Omit<
  ConversationProps, "threadId" | "turns" | "selectedDiff" | "opening" | "readingPositions" | "findOpen" | "closeFind"
> & { turn: Turn; previousProvider?: Provider; previousModel?: string; sessionNumber?: number; multiSession: boolean; switchedSession: boolean;
  diffSelected: boolean; comparisonOpen: boolean; searchQuery: string; pauseAutoScroll: () => void; retryId?: string;
  findChangedTurn: (path: string, branch?: string) => string | undefined;
}) {
  function disclosure(key: string) {
    const id = `${turn.threadId}:${turn.id}:${key}`;
    return { defaultOpen: disclosures.get(id), onOpenChange: (open: boolean) => disclosures.set(id, open) };
  }
  const activeLabel = interactions?.activity;
  const [stepLimit, setStepLimit] = useState(100);
  const hiddenSteps = Math.max(0, turn.activities.length - stepLimit);
  const trackedActivity = turn.activities.findLast((activity) => activity.label === activeLabel);
  const { id, threadId, gitBranch, changes } = turn;
  const [viewer, setViewer] = useState<{ items: ViewerImage[]; index: number } | null>(null);
  const [failedAttachments, setFailedAttachments] = useState<Set<string>>(() => new Set());
  const markdownGallery = useRef(new Map<string, ViewerImage>());
  const registerMarkdownImage = useCallback((key: string, image: ViewerImage | null) => {
    if (image) markdownGallery.current.set(key, image);
    else markdownGallery.current.delete(key);
  }, []);
  const openMarkdownGallery = useCallback((key: string, fallback: ViewerImage) => {
    const entries = [...markdownGallery.current.entries()];
    const index = entries.findIndex(([entryKey]) => entryKey === key);
    if (index >= 0) setViewer({ items: entries.map(([, image]) => image), index });
    else setViewer({ items: [fallback], index: 0 });
  }, []);
  const findDiffForPath = useCallback((path: string) => {
    const changed = changes.find((change) => change.path === path);
    if (changed) return () => showDiff(id, path);
    const target = findChangedTurn(path, gitBranch);
    return target ? () => showDiff(target, path) : undefined;
  }, [changes, findChangedTurn, gitBranch, id, showDiff]);

  const attachmentImages = useMemo(() => {
    const list: { key: string; src: string; name: string; loading?: "lazy"; attachmentId?: string; viewer: ViewerImage }[] = [];
    for (const { id: imageId, name, mimeType } of turn.images ?? []) {
      const src = apiUrl(`/images/${imageId}`);
      list.push({
        key: `img:${imageId}`, src, name, loading: "lazy",
        viewer: { src, name, mimeType, downloadHref: apiUrl(`/images/${imageId}?download=1`) },
      });
    }
    for (const { id: attachmentId, name } of turn.attachments ?? []) {
      if (!isDisplayImagePath(name) || failedAttachments.has(attachmentId)) continue;
      const src = apiUrl(`/attachments/${attachmentId}/preview`);
      list.push({
        key: `att:${attachmentId}`, src, name, loading: "lazy", attachmentId,
        viewer: { src, name, mimeType: imageMimeTypeForName(name), downloadHref: apiUrl(`/attachments/${attachmentId}`) },
      });
    }
    for (const [index, { name, src }] of (pending?.filePreviews ?? []).entries()) {
      const previewKey = `pending:${index}:${src}`;
      if (!src || failedAttachments.has(previewKey)) continue;
      list.push({
        key: previewKey, src, name, attachmentId: previewKey,
        viewer: { src, name, mimeType: imageMimeTypeForName(name) },
      });
    }
    return list;
  }, [failedAttachments, pending?.filePreviews, turn.attachments, turn.images]);

  const assistantViewerImages = useMemo<ViewerImage[]>(() => (turn.assistantImages ?? []).map(({ id: imageId, name, mimeType, alt }) => ({
    src: apiUrl(`/images/${imageId}`),
    name,
    mimeType,
    alt,
    downloadHref: apiUrl(`/images/${imageId}?download=1`),
  })), [turn.assistantImages]);

  const attachmentFiles = useMemo(() => {
    const list: { key: string; name: string; href?: string }[] = [];
    for (const { id: attachmentId, name } of turn.attachments ?? []) {
      if (isDisplayImagePath(name) && !failedAttachments.has(attachmentId)) continue;
      list.push({ key: `att:${attachmentId}`, name, href: apiUrl(`/attachments/${attachmentId}`) });
    }
    for (const [index, { name, src }] of (pending?.filePreviews ?? []).entries()) {
      const previewKey = `pending:${index}:${src}`;
      if (src && !failedAttachments.has(previewKey)) continue;
      list.push({ key: `pending-file:${index}`, name });
    }
    return list;
  }, [failedAttachments, pending?.filePreviews, turn.attachments]);

  const renderFile = useCallback<RenderFile>((file, href, showDirectory) => {
    const inProject = isWorkspaceFilePath(file.path, workspacePath);
    const path = inProject ? relativeProjectPath(file.path, workspacePath) : file.path;
    const changed = inProject ? changes.find((change) => change.path === path) : undefined;
    const deleted = changed?.status === "D";
    const name = path.split("/").at(-1);
    const sameName = inProject && name && changes.some(({ path: other }) => other !== path && other.split("/").at(-1) === name);
    const previewImage = !deleted && isDisplayImagePath(file.path)
      ? () => setViewer({
        items: [buildLocalViewerImage({ src: file.path, path: file.path, threadId, turnId: id, workspacePath })],
        index: 0,
      })
      : undefined;
    return <FileChip file={file} href={href} threadId={threadId} workspacePath={workspacePath} deleted={deleted}
      showDirectory={showDirectory || !!sameName} previewImage={previewImage}
      viewDiff={changed ? () => showDiff(id, path) : undefined}
      findViewDiff={inProject ? () => {
        const target = findChangedTurn(path, gitBranch);
        return target ? () => showDiff(target, path) : undefined;
      } : undefined} />;
  }, [changes, findChangedTurn, gitBranch, id, showDiff, threadId, workspacePath]);
  const completed = turn.status === "completed";
  const replyComponents = useMemo<Components>(() => ({
    ...conversationMarkdown.components,
    pre: ({ children, node }) => {
      const code = node?.children[0];
      if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
      const language = String(code.properties.className ?? "").match(/language-([^\s,]+)/)?.[1] ?? "Code";
      const source = code.children.map((child) => child.type === "text" ? child.value : "").join("");
      if (completed && language.toLowerCase() === "artifact" && source.trim()) {
        return <ArtifactPreview key={source} source={source} />;
      }
      return <CodeCard language={language} source={source}>{children}</CodeCard>;
    },
    a: ({ node, ...props }) => {
      const file = props.href && isProjectFileLink(props.href) ? projectFileLocation(props.href) : undefined;
      if (hasImageChild(node as HastNode | undefined)) {
        if (file?.path && isDisplayImagePath(file.path)) {
          const item = buildLocalViewerImage({ src: file.path, path: file.path, threadId, turnId: id, workspacePath });
          return <button type="button" className="markdown-image-trigger" onClick={() => setViewer({ items: [item], index: 0 })}>
            <InsideLink.Provider value={true}>{props.children}</InsideLink.Provider>
          </button>;
        }
        return <DesktopLink {...props} threadId={threadId}>
          <InsideLink.Provider value={true}>{props.children}</InsideLink.Provider>
        </DesktopLink>;
      }
      return file?.path ? renderFile(file, props.href) : <DesktopLink {...props} threadId={threadId} />;
    },
    img: ({ node: _node, src, alt, title }) => (
      <MarkdownImage src={src} alt={alt} title={title} threadId={threadId} turnId={id} workspacePath={workspacePath}
        registerImage={registerMarkdownImage} openGallery={openMarkdownGallery} findViewDiff={findDiffForPath} />
    ),
  }), [completed, findDiffForPath, id, openMarkdownGallery, registerMarkdownImage, renderFile, threadId, workspacePath]);

  const dividerLabel = turn.freshSession
    ? `New ${providerName[turn.provider]} session${sessionNumber ? ` #${sessionNumber}` : ""}`
    : switchedSession && sessionNumber
      ? `Resumed ${providerName[turn.provider]} session #${sessionNumber}`
      : undefined;

  return (
    <article className="turn" data-turn-id={turn.id} data-provider={providerName[turn.provider]} data-search-match={!!searchQuery || undefined} aria-label={`${providerName[turn.provider]} turn`}>
      {dividerLabel && <div className="session-divider" data-provider={turn.provider} role="separator" aria-label={dividerLabel}>
        <span><ProviderMark provider={turn.provider} small />{dividerLabel}</span>
      </div>}
      {!dividerLabel && previousProvider && previousProvider !== turn.provider && <div className="relay-handoff">
        <span className="relay-pill">
          <span className="relay-model" title={previousModel || providerName[previousProvider]}>
            <ProviderMark provider={previousProvider} small labelled />
            <span>{previousModel || providerName[previousProvider]}</span>
          </span>
          <ArrowRight size={12} aria-hidden="true" />
          <span className="relay-model" title={turn.modelLabel || providerName[turn.provider]}>
            <ProviderMark provider={turn.provider} small labelled />
            <span>{turn.modelLabel || providerName[turn.provider]}</span>
          </span>
          <span className="relay-label">Handed off</span>
        </span>
      </div>}
      <div className="message-user" data-quote-field="prompt">
        {(!!attachmentImages.length || !!attachmentFiles.length) &&
          <div className="message-attachments" role="group" aria-label="Attachments">
            {attachmentImages.map(({ key, src, name, loading, attachmentId }, index) => (
              <ImageThumbnail key={key} src={src} name={name} loading={loading}
                onOpen={() => setViewer({ items: attachmentImages.map((entry) => entry.viewer), index })}
                onError={attachmentId ? () => setFailedAttachments((previous) => new Set(previous).add(attachmentId)) : undefined} />
            ))}
            {attachmentFiles.map(({ key, name, href }) => <FileAttachmentCard key={key} name={name} href={href} />)}
          </div>}
        {turn.prompt && <PromptBubble text={turn.prompt} renderFile={renderFile} searchQuery={searchQuery} pauseAutoScroll={pauseAutoScroll} />}
        <div className="user-meta"><time dateTime={new Date(turn.createdAt).toISOString()}>{clock.format(turn.createdAt)}</time>
          {turn.prompt && <CopyButton text={turn.prompt} label="Copy message" />}</div>
      </div>
      <div className="message-assistant">
        <div className="assistant-content">
          {turn.variants && <div className="variant-strip" role="group" aria-label="Turn variants">
            {turn.variants.map((variant) => <Button key={variant.id} variant="ghost"
              aria-pressed={variant.id === turn.id} disabled={branchLocked}
              title={variant.modelLabel || providerName[variant.provider]}
              onClick={() => previewVariant(variant.id, variant.applied)}>
              <ProviderMark provider={variant.provider} small labelled /><span className="variant-model">{variant.modelLabel || providerName[variant.provider]}</span>
              <Stat {...variant} />{variant.applied && <Check className="applied-variant" size={13} aria-label="Applied" />}
              {variant.status !== "completed" && <span className="variant-status">{variant.status}</span>}
            </Button>)}
            {turn.variants.filter(({ canCompare }) => canCompare).length > 1 &&
              <Button className="variant-compare" variant="ghost" aria-expanded={comparisonOpen}
                onClick={() => compareVariants(turn)}><GitCompareArrows size={14} />Compare</Button>}
          </div>}
          <div className="assistant-header">
            <div className="identity"><span className="provider-avatar" data-provider={turn.provider}><ProviderMark provider={turn.provider} small /></span>
              <strong>{providerName[turn.provider]}</strong>
              <span className="identity-model">{turn.modelLabel}</span>
              {multiSession && sessionNumber && <span className="session-badge">Session #{sessionNumber}</span>}
              {(!pending || pending.preparing) && <TurnTime start={turn.createdAt} end={turn.completedAt} running={turn.status === "running"}
                progress={interactions?.progress} waiting={!!interactions?.requests.length} />}
              {turn.external && <span className="synced">Synced from native client</span>}</div>
            {!!turn.changes.length && <button className="inline-diff" onClick={() => showDiff(turn.id)}
              aria-label={`View changes from ${providerName[turn.provider]}`} aria-pressed={diffSelected}>
              <GitCompareArrows size={14} /><Stat {...totals(turn.changes)} />
            </button>}
          </div>
          {!!turn.reasoning && <Collapsible {...disclosure("thinking")} className="activity activity-group"
            label={<><Moon size={13} aria-hidden="true" />Thinking</>}>
            <div className="thinking markdown"><ReplyMarkdown streaming={turn.status === "running"} components={replyComponents} prefix={`thinking-${turn.id}-`} text={turn.reasoning} /></div>
          </Collapsible>}
          {turn.activities.length > 0 && (
            <Collapsible {...disclosure("steps")} className="activity activity-group"
              label={<>
                {turn.status === "running" ? <i className="working-dot running-state" /> : <Wrench size={13} aria-hidden="true" />}
                {turn.status === "running" && trackedActivity &&
                  <span className="current-step" title={trackedActivity.label}>{trackedActivity.label}</span>}
                <span className="step-count">{turn.activities.length} {turn.activities.length === 1 ? "step" : "steps"}</span>
              </>}>
              <div className="activities">
              {hiddenSteps > 0 && <Button variant="ghost" onClick={() => setStepLimit((limit) => limit + 100)}>
                Show {Math.min(100, hiddenSteps)} earlier {hiddenSteps === 1 ? "step" : "steps"}
              </Button>}
              {turn.activities.slice(hiddenSteps).map((activity, index) => {
                const Icon = activityIcon[activity.kind];
                const paths = stepFilePaths(activity);
                const label = paths.length ? activity.kind === "file_change" ? "Edit" : activity.kind === "command" ? "Command" : "Read" : activity.label;
                const files = paths.length ? <div className="step-files">{paths.map((path) =>
                  <Fragment key={path}>{/^file:\/\//i.test(path) ? renderFile(projectFileLocation(path), path) : renderFile({ path })}</Fragment>)}</div> : undefined;
                const key = activity.commandId ?? (activity.activityId ? "call:" + activity.activityId : String(hiddenSteps + index));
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
            {answer.trim() && <div className="markdown" data-quote-field="answer"><ReplyMarkdown streaming={turn.status === "running"} components={replyComponents} prefix={`answer-${turn.id}-${index}-`} text={answer} /></div>}
            {steer && <div className="steered-message" data-quote-field="steers" data-quote-steer-offset={index}>
              <PromptBubble text={steer.prompt} renderFile={renderFile} searchQuery={searchQuery} pauseAutoScroll={pauseAutoScroll} />
              <div className="user-meta"><span>Steered ·</span>
                <time dateTime={new Date(steer.createdAt).toISOString()}>{clock.format(steer.createdAt)}</time>
                <CopyButton text={steer.prompt} label="Copy steered message" />
              </div>
            </div>}
          </Fragment>)}
          {!!assistantViewerImages.length && (
            <div className={assistantViewerImages.length > 1 ? "assistant-images assistant-images-grid" : "assistant-images"}
              role="group" aria-label="Generated images">
              {assistantViewerImages.map((image, index) => (
                <button key={image.src} type="button" className="assistant-image-card"
                  onClick={() => setViewer({ items: assistantViewerImages, index })}
                  aria-label={`Preview ${image.alt || image.name}`}>
                  <img src={image.src} alt={image.alt || image.name} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {turn.status === "running" && <div className="turn-state" role="status">
            <span className="working-dot" aria-hidden="true" />
            <span className="turn-state-label">
              {interactions?.requests.some((request) => request.kind === "question") ? "Waiting for your answer…"
                : pending ? (pending.preparing ? "Preparing checkpoint…" : "Sending…") : (!trackedActivity && activeLabel) || "Working…"}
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
            {turn.canRerun && <Button variant="ghost" disabled={branchLocked} onClick={() => rerun(turn)}>
              <RefreshCcw size={13} aria-hidden="true" />Edit and rerun</Button>}
            {turn.canRerun && retryTurn && (turn.status === "failed" || turn.status === "interrupted") &&
              <Button variant="ghost" disabled={branchLocked} onClick={() => retryTurn(turn)}>Retry</Button>}
            {turn.canRerun && rollback && <Button variant="ghost" disabled={branchLocked} onClick={() => rollback(turn)}>
              <Undo2 size={13} aria-hidden="true" />Roll back</Button>}
          </div>}
        </div>
      </div>
      {viewer && <ImageViewer items={viewer.items} initialIndex={viewer.index} close={() => setViewer(null)} />}
    </article>
  );
});
