import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AntigravityDriver, CodexDriver } from "@baton/harness";
import { z } from "zod";
import type { NativeSessionLink, NativeSessionRecord, Provider, ProviderSettings } from "../src/types.ts";

export const providerId = z.enum(["codex", "antigravity"]);
const optionalPath = z.string().max(4_000).refine((path) => path === "" || (isAbsolute(path) && !path.includes("\0")));
export const providerConfig = z.object({
  enabled: z.boolean(),
  executable: optionalPath,
  home: optionalPath,
  appDataDir: z.string().max(100).regex(/^(?:|[A-Za-z0-9_-][A-Za-z0-9_.-]*)$/),
  googleMethod: z.enum(["oauth-personal", "oauth-business"]),
});
export const defaultProviderSettings: ProviderSettings = {
  enabled: true, executable: "", home: "", appDataDir: "", googleMethod: "oauth-personal",
};

function location(provider: Provider, settings: ProviderSettings): { home: string; appDataDir?: string } {
  return provider === "codex"
    ? { home: settings.home || process.env.CODEX_HOME || join(homedir(), ".codex") }
    : {
      home: settings.home || process.env.BATON_GEMINI_DIR || join(homedir(), ".gemini"),
      appDataDir: settings.appDataDir || process.env.BATON_AGY_APP_DATA_DIR || "antigravity-cli",
    };
}

export function providerProfile(provider: Provider, settings: ProviderSettings): string {
  return JSON.stringify(location(provider, settings));
}

export function configuredDriver(provider: Provider, settings: ProviderSettings) {
  const { home, appDataDir } = location(provider, settings);
  if (provider === "codex") {
    return new CodexDriver([settings.executable || "codex", "app-server", "--stdio"], home);
  }
  return new AntigravityDriver([
    settings.executable || "agy", "acp",
    "--gemini-dir", home, "--app-data-dir", appDataDir!,
    "--sandbox",
  ]);
}

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function nativeLink(session: NativeSessionRecord, settings: ProviderSettings, cwd: string): NativeSessionLink {
  const { nativeSessionId, provider } = session;
  const { home, appDataDir } = location(provider, settings);
  const executable = settings.executable ? shellWord(settings.executable) : provider === "codex" ? "codex" : "agy";
  const invoke = provider === "codex"
    ? `CODEX_HOME=${shellWord(home)} ${executable} resume ${shellWord(nativeSessionId)}`
    : `${executable} --conversation=${shellWord(nativeSessionId)}`;
  let profileNote: string | undefined;
  if (provider === "codex" && home !== join(homedir(), ".codex")) {
    profileNote = "Use the same Codex home in the desktop client.";
  }
  if (provider === "antigravity" && (home !== join(homedir(), ".gemini") || appDataDir !== "antigravity-cli")) {
    profileNote = "Use the same Antigravity profile in the CLI.";
  }
  return {
    nativeSessionId, provider, resumeCommand: `cd ${shellWord(cwd)} && ${invoke}`,
    desktopUrl: provider === "codex" && z.uuid().safeParse(nativeSessionId).success
      ? `codex://threads/${nativeSessionId}` : undefined,
    profileNote,
  };
}
