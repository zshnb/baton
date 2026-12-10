import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, PiDriver, type HarnessDriver } from "@baton/harness";
import { z } from "zod";
import { shellWord } from "../src/shell.ts";
import type { NativeSessionLink, NativeSessionRecord, Provider, ProviderSettings } from "../src/types.ts";
import { providerExecutable, providerIds } from "../src/types.ts";

export const providerId = z.enum(providerIds);
const optionalPath = z.string().max(4_000).refine((path) => path === "" || (isAbsolute(path) && !path.includes("\0")));
export const providerConnection = z.object({
  enabled: z.boolean(),
  executable: optionalPath,
  googleMethod: z.enum(["oauth-personal", "oauth-business"]),
});
export const modelVisibility = z.object({
  hiddenModelIds: z.array(z.string().min(1).max(250)).max(1_000).transform((ids) => [...new Set(ids)]),
});
export const providerConfig = providerConnection.extend(modelVisibility.partial().shape);
export const defaultProviderSettings: ProviderSettings = {
  enabled: true, executable: "", googleMethod: "oauth-personal",
};

export const providerDirectory = (provider: Provider, directory: string) => resolve(directory, "provider-data", provider);

export function providerProfile(provider: Provider, directory: string): string {
  return JSON.stringify({
    home: providerDirectory(provider, directory),
    appDataDir: provider === "antigravity" ? "antigravity-cli" : undefined,
  });
}

const savedLocation = z.object({ home: z.string().min(1), appDataDir: z.string().min(1).optional() });

export function configuredDriver(provider: Provider, settings: ProviderSettings, profile: string): HarnessDriver {
  const { home, appDataDir } = savedLocation.parse(JSON.parse(profile));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (provider === "codex") {
    return new CodexDriver([settings.executable || "codex", "app-server", "--stdio", "-c", `sqlite_home=${JSON.stringify(home)}`], home);
  }
  if (provider === "claude") return new ClaudeDriver([settings.executable || "claude"], home);
  if (provider === "deepseek") return new DeepSeekDriver([settings.executable || "dsh", "--profile", "acp"], home);
  if (provider === "pi") return new PiDriver([settings.executable || "pi", "--mode", "rpc"], home);
  if (!appDataDir) throw new Error("The Antigravity profile has no app data directory.");
  return new AntigravityDriver([
    settings.executable || "agy", "acp",
    "--gemini-dir", home, "--app-data-dir", appDataDir,
    "--sandbox",
  ], join(resolve(homedir(), home), appDataDir));
}

export function nativeLink(session: NativeSessionRecord, settings: ProviderSettings, cwd: string): NativeSessionLink | undefined {
  const { nativeSessionId, provider } = session;
  if (provider !== "claude" && provider !== "deepseek" && provider !== "pi") return undefined;
  const { home } = savedLocation.parse(JSON.parse(session.profile));
  const executable = settings.executable ? shellWord(settings.executable) : providerExecutable[provider];
  const invoke = provider === "claude" ? `CLAUDE_CONFIG_DIR=${shellWord(home)} ${executable} --resume ${shellWord(nativeSessionId)}`
    : provider === "pi" ? `${executable} --session ${shellWord(join(home, "sessions", nativeSessionId))}`
    : `DSH_HOME=${shellWord(home)} ${executable} --profile headless --session-id ${shellWord(nativeSessionId)} --permission-mode workspace-write -`;
  const profileNote = provider === "claude" ? "This command uses Baton’s Claude Code profile. CLI messages stay in the native transcript."
    : provider === "pi" ? "This command opens Baton’s isolated Pi session. CLI messages stay in the native transcript."
    : "This command uses Baton’s DeepSeek profile. Enter a task and press Ctrl+D. CLI messages stay in the native transcript.";
  return {
    nativeSessionId, provider, resumeCommand: `cd ${shellWord(cwd)} && ${invoke}`,
    profileNote,
  };
}
