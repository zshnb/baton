import { mkdirSync } from "node:fs";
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

export const isolatedProvider = (provider: Provider) => provider === "codex" || provider === "antigravity";

export function providerProfile(provider: Provider, settings: ProviderSettings, directory: string): string {
  if (isolatedProvider(provider)) {
    return JSON.stringify({
      home: resolve(directory, "provider-data", provider),
      appDataDir: provider === "antigravity" ? "antigravity-cli" : undefined,
    });
  }
  const home = provider === "claude"
    ? settings.home || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
    : resolve(settings.home || process.env.DSH_HOME || join(homedir(), ".dsh"));
  return JSON.stringify({ home });
}

const savedLocation = z.object({ home: z.string().min(1), appDataDir: z.string().min(1).optional() });

export function configuredDriver(provider: Provider, settings: ProviderSettings, profile: string): HarnessDriver {
  const { home, appDataDir } = savedLocation.parse(JSON.parse(profile));
  if (isolatedProvider(provider)) mkdirSync(home, { recursive: true, mode: 0o700 });
  if (provider === "codex") {
    return new CodexDriver([settings.executable || "codex", "app-server", "--stdio", "-c", `sqlite_home=${JSON.stringify(home)}`], home);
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

export function nativeLink(session: NativeSessionRecord, settings: ProviderSettings, cwd: string): NativeSessionLink | undefined {
  const { nativeSessionId, provider } = session;
  if (provider !== "claude" && provider !== "deepseek") return undefined;
  const { home } = savedLocation.parse(JSON.parse(session.profile));
  const executable = settings.executable ? shellWord(settings.executable) : providerExecutable[provider];
  const invoke = provider === "claude" ? `CLAUDE_CONFIG_DIR=${shellWord(home)} ${executable} --resume ${shellWord(nativeSessionId)}`
    : `DSH_HOME=${shellWord(home)} ${executable} --profile headless --session-id ${shellWord(nativeSessionId)} --permission-mode workspace-write -`;
  const profileNote = provider === "claude" ? "Baton resumes this session. Messages sent in the CLI stay in the Claude Code transcript."
    : "Type or paste a task after running the command, then press Ctrl+D. CLI messages stay in the DeepSeek transcript.";
  return {
    nativeSessionId, provider, resumeCommand: `cd ${shellWord(cwd)} && ${invoke}`,
    profileNote,
  };
}
