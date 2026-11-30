import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, type HarnessDriver } from "@baton/harness";
import { z } from "zod";
import { shellWord } from "../src/shell.ts";
import type { NativeSessionLink, NativeSessionRecord, Provider, ProviderSettings } from "../src/types.ts";
import { providerExecutable, providerIds } from "../src/types.ts";

export const providerId = z.enum(providerIds);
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
  if (provider === "claude") return { home: settings.home || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") };
  if (provider === "deepseek") return { home: resolve(settings.home || process.env.DSH_HOME || join(homedir(), ".dsh")) };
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

const savedLocation = z.object({ home: z.string().min(1), appDataDir: z.string().min(1).optional() });

export function configuredDriver(provider: Provider, settings: ProviderSettings, profile?: string): HarnessDriver {
  const { home, appDataDir } = profile === undefined ? location(provider, settings) : savedLocation.parse(JSON.parse(profile));
  if (provider === "codex") {
    return new CodexDriver([settings.executable || "codex", "app-server", "--stdio"], home);
  }
  if (provider === "claude") return new ClaudeDriver([settings.executable || "claude"], home);
  if (provider === "deepseek") return new DeepSeekDriver([settings.executable || "dsh", "--profile", "acp"], home);
  if (!appDataDir) throw new Error("The Antigravity profile has no app data directory.");
  return new AntigravityDriver([
    settings.executable || "agy", "acp",
    "--gemini-dir", home, "--app-data-dir", appDataDir,
    "--sandbox",
  ], join(resolve(homedir(), home), appDataDir));
}

export function nativeLink(session: NativeSessionRecord, settings: ProviderSettings, cwd: string): NativeSessionLink {
  const { nativeSessionId, provider } = session;
  const { home, appDataDir } = provider === "claude" || provider === "deepseek"
    ? savedLocation.parse(JSON.parse(session.profile)) : location(provider, settings);
  const executable = settings.executable ? shellWord(settings.executable) : providerExecutable[provider];
  const invoke = provider === "codex"
    ? `CODEX_HOME=${shellWord(home)} ${executable} resume ${shellWord(nativeSessionId)}`
    : provider === "claude" ? `CLAUDE_CONFIG_DIR=${shellWord(home)} ${executable} --resume ${shellWord(nativeSessionId)}`
    : provider === "deepseek" ? `DSH_HOME=${shellWord(home)} ${executable} --profile headless --session-id ${shellWord(nativeSessionId)} --permission-mode workspace-write -`
    : `${executable} --conversation=${shellWord(nativeSessionId)}`;
  let profileNote: string | undefined;
  if (provider === "codex" && home !== join(homedir(), ".codex")) {
    profileNote = "Use the same Codex home in the desktop client.";
  }
  if (provider === "antigravity" && (home !== join(homedir(), ".gemini") || appDataDir !== "antigravity-cli")) {
    profileNote = "Use the same Antigravity profile in the CLI.";
  }
  if (provider === "claude") profileNote = "Baton resumes this session. Messages sent in the CLI stay in the Claude Code transcript.";
  if (provider === "deepseek") profileNote = "Type or paste a task after running the command, then press Ctrl+D. CLI messages stay in the DeepSeek transcript.";
  return {
    nativeSessionId, provider, resumeCommand: `cd ${shellWord(cwd)} && ${invoke}`,
    desktopUrl: provider === "codex" && z.uuid().safeParse(nativeSessionId).success
      ? `codex://threads/${nativeSessionId}` : undefined,
    profileNote,
  };
}
