import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AntigravityDriver, CodexDriver } from "@baton/harness";
import { z } from "zod";
import type { Provider, ProviderSettings } from "../src/types.ts";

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

export function configuredDriver(provider: Provider, settings: ProviderSettings) {
  if (provider === "codex") {
    return new CodexDriver([settings.executable || "codex", "app-server", "--stdio"], settings.home || undefined);
  }
  return new AntigravityDriver([
    settings.executable || "agy", "acp",
    "--gemini-dir", settings.home || process.env.BATON_GEMINI_DIR || join(homedir(), ".gemini"),
    "--app-data-dir", settings.appDataDir || process.env.BATON_AGY_APP_DATA_DIR || "antigravity-cli",
    "--sandbox",
  ]);
}
