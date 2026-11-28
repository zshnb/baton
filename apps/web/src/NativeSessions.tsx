import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Copy, X } from "lucide-react";
import { api } from "./client.ts";
import { ProviderMark, providerName } from "./Conversation.tsx";
import { useModal } from "./dialog.ts";
import type { NativeSessionLink } from "./types.ts";

export function NativeSessions({ threadId, close }: { threadId: string; close: () => void }) {
  const dialog = useModal(close);
  const [links, setLinks] = useState<NativeSessionLink[]>();
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void api<NativeSessionLink[]>(`/threads/${threadId}/native-sessions`, {}).then((result) => {
      if (!cancelled) setLinks(result);
    }).catch((failure: unknown) => {
      if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { cancelled = true; };
  }, [threadId]);

  return <dialog className="open-dialog native-dialog" aria-labelledby="native-title" {...dialog}>
    <div className="dialog-header">
      <h2 id="native-title">Native sessions</h2>
      <button type="button" className="icon-button" aria-label="Close native sessions" onClick={() => dialog.ref.current?.close()}><X size={18} /></button>
    </div>
    {links?.length ? <>
      <p>Continue in the native client and finish there before returning to Baton.</p>
      {links.map((link) => <section className="native-session" key={link.provider}>
        <header>
          <ProviderMark provider={link.provider} small />
          <strong>{providerName[link.provider]}</strong>
          {link.desktopUrl && <a className="button" href={link.desktopUrl} target="_blank" rel="noreferrer">
            <ArrowUpRight size={13} aria-hidden="true" /> Open in Codex
          </a>}
          <button type="button" className="button" aria-label={`Copy ${providerName[link.provider]} resume command`}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link.resumeCommand);
                setCopied(link.provider);
                setError("");
              } catch { setError("Could not copy the command. You can select it below."); }
            }}>{copied === link.provider ? <Check size={13} /> : <Copy size={13} />}
            {copied === link.provider ? "Copied" : "Copy command"}</button>
        </header>
        <div className="native-id">{link.nativeSessionId}</div>
        <code>{link.resumeCommand}</code>
        {link.profileNote && <p>{link.profileNote}</p>}
      </section>)}
    </> : links ? <p>Send a message to a provider to create its native session.</p>
      : !error && <p role="status">Loading native sessions…</p>}
    {error && <div className="dialog-error" role="alert">{error}</div>}
  </dialog>;
}
