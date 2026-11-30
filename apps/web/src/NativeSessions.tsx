import { useEffect, useState } from "react";
import { ArrowUpRight, Copy, X } from "lucide-react";
import { api } from "./client.ts";
import { ProviderMark } from "./Conversation.tsx";
import { Button, IconButton } from "./components/ui/Controls.tsx";
import { Dialog, DialogClose } from "./components/ui/Overlays.tsx";
import { useCopy } from "./components/ui/Feedback.tsx";
import { providerName, type NativeSessionLink } from "./types.ts";

export function NativeSessions({ threadId, close }: { threadId: string; close: () => void }) {
  const copy = useCopy();
  const [links, setLinks] = useState<NativeSessionLink[]>();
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

  return <Dialog className="open-dialog native-dialog" title="Native sessions" close={close}>
    <div className="dialog-header">
      <h2 id="native-title">Native sessions</h2>
      <DialogClose render={<IconButton label="Close native sessions"><X size={18} /></IconButton>} />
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
          <Button aria-label={`Copy ${providerName[link.provider]} resume command`}
            onClick={() => void copy(link.resumeCommand, "Resume command copied")}><Copy size={13} /> Copy command</Button>
        </header>
        <div className="native-id">{link.nativeSessionId}</div>
        <code>{link.resumeCommand}</code>
        {link.profileNote && <p>{link.profileNote}</p>}
      </section>)}
    </> : links ? <p>Send a message to a provider to create its native session.</p>
      : !error && <p role="status">Loading native sessions…</p>}
    {error && <div className="dialog-error" role="alert">{error}</div>}
  </Dialog>;
}
