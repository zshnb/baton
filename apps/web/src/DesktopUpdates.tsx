/// <reference types="vite/client" />
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import Markdown from "react-markdown";
import { api } from "./client.ts";
import { Button } from "./components/ui/Controls.tsx";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { replyMarkdown } from "./markdown.ts";
import type { PublicRelease } from "./types.ts";

type Phase = "idle" | "checking" | "current" | "available" | "downloading" | "installing" | "installed" | "restarting";
type Release = Omit<PublicRelease, "url"> & { url?: string };
const signedUpdates = import.meta.env.VITE_BATON_UPDATER_ENABLED === "true";

export async function checkUpdateAvailable(): Promise<boolean> {
  if (signedUpdates) {
    const update = await check({ timeout: 15_000 });
    await update?.close();
    return !!update;
  }
  const version = await getVersion();
  return !!(await api<PublicRelease | null>(`/desktop-release?version=${encodeURIComponent(version)}`));
}

export function DesktopUpdates({ activeRuns, onInstalling, checkOnMount }: {
  activeRuns: boolean;
  checkOnMount?: boolean;
  onInstalling: (installing: boolean) => void;
}) {
  const update = useRef<Update | null>(null);
  const mounted = useRef(false);
  const busy = useRef(false);
  const [version, setVersion] = useState("");
  const [release, setRelease] = useState<Release>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState<number>();
  const [error, setError] = useState("");

  useEffect(() => {
    mounted.current = true;
    void getVersion().then((value) => {
      if (mounted.current) setVersion(value);
    }, () => {});
    return () => {
      mounted.current = false;
      void update.current?.close().catch(() => {});
      update.current = null;
    };
  }, []);

  async function checkForUpdate() {
    if (busy.current) return;
    busy.current = true;
    setPhase("checking");
    setError("");
    try {
      let available: Release | null;
      if (signedUpdates) {
        const result = await check({ timeout: 15_000 });
        if (!mounted.current) {
          await result?.close();
          return;
        }
        update.current = result;
        if (result) setVersion(result.currentVersion);
        available = result && { version: result.version, notes: result.body?.trim() };
      } else {
        const current = version || await getVersion();
        available = await api<PublicRelease | null>(`/desktop-release?version=${encodeURIComponent(current)}`);
        if (!mounted.current) return;
        setVersion(current);
      }
      setRelease(available ?? undefined);
      setPhase(available ? "available" : "current");
    } catch (failure) {
      if (mounted.current) {
        setPhase("idle");
        setError(`Could not check for updates. ${failure}`);
      }
    } finally {
      busy.current = false;
    }
  }

  const checkWhenOpened = useEffectEvent(() => { if (checkOnMount) void checkForUpdate(); });
  useEffect(() => { checkWhenOpened(); }, []);

  async function installAndRestart() {
    const candidate = update.current;
    if (busy.current || activeRuns || (!candidate && phase !== "installed")) return;
    busy.current = true;
    onInstalling(true);
    setError("");
    try {
      if (candidate) {
        setPercent(undefined);
        setPhase("downloading");
        let total = 0;
        let received = 0;
        await candidate.downloadAndInstall((event) => {
          switch (event.event) {
            case "Started": total = event.data.contentLength ?? 0; break;
            case "Progress":
              received += event.data.chunkLength;
              if (total) setPercent(Math.min(100, Math.floor(received * 100 / total)));
              break;
            case "Finished": setPhase("installing"); break;
          }
        }, { timeout: 300_000 });
        update.current = null;
        await candidate.close().catch(() => {});
      }
      setPhase("restarting");
      await relaunch();
    } catch (failure) {
      const installFailed = !!update.current;
      setPhase(installFailed ? "available" : "installed");
      setError(`${installFailed ? "Could not install the update." : "Could not restart Baton."} ${failure}`);
      busy.current = false;
      onInstalling(false);
    }
  }

  const status = {
    idle: "", checking: "Checking for updates…", current: "Baton is up to date.",
    available: `Baton ${release?.version} is available.`,
    downloading: "Downloading the update…", installing: "Verifying and installing the update…",
    installed: "Update installed. Restart Baton to finish.", restarting: "Restarting Baton…",
  }[phase];
  const canCheck = phase === "idle" || phase === "checking" || phase === "current";
  const installing = phase === "downloading" || phase === "installing" || phase === "restarting";

  return <>
    <section className="settings-card" aria-labelledby="desktop-version-heading">
      <div className="settings-card-head">
        <h3 id="desktop-version-heading">Baton{version && ` ${version}`}</h3>
        {canCheck
          ? <Button loading={phase === "checking"} onClick={() => void checkForUpdate()}>Check for Updates</Button>
          : release?.url
            ? <DesktopLink className="button primary" href={release.downloadUrl ?? release.url}>
              {release.downloadUrl ? "Download DMG" : "View Release"} <ArrowUpRight size={14} aria-hidden="true" />
            </DesktopLink>
            : <Button variant="primary" loading={installing} disabled={activeRuns} onClick={() => void installAndRestart()}>
              {phase === "installed" ? "Restart Baton" : "Install and Restart"}
            </Button>}
      </div>
      <p className="settings-help" role="status">{status}</p>
      {release?.url && release.downloadUrl && <p className="settings-help">Open the DMG to install this version.</p>}
      {phase === "downloading" && <progress className="settings-update-progress" aria-label="Update download" max={100} value={percent} />}
      {signedUpdates && activeRuns && (phase === "available" || phase === "installed") &&
        <p className="settings-help">Wait for active sessions to finish before restarting Baton.</p>}
      {error && <p className="provider-error" role="alert">{error}</p>}
      <DesktopLink className="settings-release-link" href={release?.url ?? "https://github.com/zshnb/baton/releases"}>
        GitHub Releases <ArrowUpRight size={13} aria-hidden="true" />
      </DesktopLink>
    </section>
    {release?.notes && <section className="settings-card" aria-labelledby="desktop-release-notes-heading">
      <h3 id="desktop-release-notes-heading">Release Notes</h3>
      <div className="markdown settings-release-notes"><Markdown {...replyMarkdown}>{release.notes}</Markdown></div>
    </section>}
  </>;
}
