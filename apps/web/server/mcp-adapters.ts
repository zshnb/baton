import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { providerIds, type McpServerConfig, type Provider } from "../src/types.ts";
import { providerDirectory } from "./providers.ts";

export const SECRET_MASK = "••••••••";
const publicHeaderKeys = new Set([
  "accept", "app", "content-type", "user-agent",
  "x-nmem-tool-set", "x-nowledge-tool-schema-profile", "x-nmem-space-protocol",
]);

function isSafeNonSecretValue(key: string, value: string, kind: "env" | "header"): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(trimmed)) return true;
  if (trimmed.startsWith("!")) return true;
  if (kind === "header" && publicHeaderKeys.has(key.toLowerCase())) return true;
  return false;
}

export function maskMcpConfig(config: McpServerConfig): McpServerConfig {
  if (config.transport === "stdio") {
    const env = config.env
      ? Object.fromEntries(Object.entries(config.env).map(([k, v]) => [k, isSafeNonSecretValue(k, v, "env") ? v : SECRET_MASK]))
      : undefined;
    return { ...config, ...(env ? { env } : {}) };
  }
  const headers = config.headers
    ? Object.fromEntries(Object.entries(config.headers).map(([k, v]) => [k, isSafeNonSecretValue(k, v, "header") ? v : SECRET_MASK]))
    : undefined;
  return { ...config, ...(headers ? { headers } : {}) };
}

export function mergeMaskedSecrets(incoming: McpServerConfig, previous?: McpServerConfig | null): McpServerConfig {
  if (!previous || incoming.transport !== previous.transport) {
    if (incoming.transport === "stdio" && incoming.env) {
      const cleaned = Object.fromEntries(Object.entries(incoming.env).filter(([, v]) => v !== SECRET_MASK));
      return { ...incoming, ...(Object.keys(cleaned).length ? { env: cleaned } : { env: undefined }) };
    }
    if (incoming.transport === "http" && incoming.headers) {
      const cleaned = Object.fromEntries(Object.entries(incoming.headers).filter(([, v]) => v !== SECRET_MASK));
      return { ...incoming, ...(Object.keys(cleaned).length ? { headers: cleaned } : { headers: undefined }) };
    }
    return incoming;
  }
  if (incoming.transport === "stdio" && previous.transport === "stdio" && incoming.env) {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(incoming.env)) {
      if (v === SECRET_MASK) {
        if (previous.env && k in previous.env) merged[k] = previous.env[k];
      } else {
        merged[k] = v;
      }
    }
    return { ...incoming, env: Object.keys(merged).length ? merged : undefined };
  }
  if (incoming.transport === "http" && previous.transport === "http" && incoming.headers) {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(incoming.headers)) {
      if (v === SECRET_MASK) {
        if (previous.headers && k in previous.headers) merged[k] = previous.headers[k];
      } else {
        merged[k] = v;
      }
    }
    return { ...incoming, headers: Object.keys(merged).length ? merged : undefined };
  }
  return incoming;
}

function sortedRecord<T>(record?: Record<string, T>): Record<string, T> | undefined {
  if (!record) return undefined;
  const entries = Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableJson(v)]),
    );
  }
  return value;
}

export function normalizeMcpConfig(config: McpServerConfig): McpServerConfig {
  const extras = sortedRecord(config.extras);
  const timeoutSeconds = typeof config.timeoutSeconds === "number" && Number.isFinite(config.timeoutSeconds) && config.timeoutSeconds > 0
    ? Math.round(config.timeoutSeconds)
    : undefined;
  if (config.transport === "stdio") {
    const args = config.args?.length ? [...config.args] : undefined;
    const env = sortedRecord(config.env);
    const cwd = config.cwd?.trim() || undefined;
    return {
      transport: "stdio",
      command: config.command.trim(),
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
      ...(extras ? { extras } : {}),
    };
  }
  const headers = sortedRecord(config.headers);
  const bearerTokenEnvVar = config.bearerTokenEnvVar?.trim() || undefined;
  return {
    transport: "http",
    url: config.url.trim(),
    ...(headers ? { headers } : {}),
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    ...(timeoutSeconds ? { timeoutSeconds } : {}),
    ...(extras ? { extras } : {}),
  };
}

// Project a canonical config to the subset a specific provider can actually represent so hashes match after round-trip.
export function projectConfigForProvider(provider: Provider, config: McpServerConfig): McpServerConfig {
  const norm = normalizeMcpConfig(config);
  if (provider === "pi") return norm;
  if (provider === "codex") {
    if (norm.transport === "stdio") {
      return normalizeMcpConfig({
        transport: "stdio", command: norm.command, args: norm.args, env: norm.env, cwd: norm.cwd, timeoutSeconds: norm.timeoutSeconds,
      });
    }
    return normalizeMcpConfig({
      transport: "http", url: norm.url, headers: norm.headers, bearerTokenEnvVar: norm.bearerTokenEnvVar, timeoutSeconds: norm.timeoutSeconds,
    });
  }
  if (provider === "antigravity") {
    if (norm.transport === "stdio") {
      return normalizeMcpConfig({
        transport: "stdio", command: norm.command, args: norm.args, env: norm.env, cwd: norm.cwd, timeoutSeconds: norm.timeoutSeconds,
      });
    }
    return normalizeMcpConfig({
      transport: "http", url: norm.url, headers: norm.headers, timeoutSeconds: norm.timeoutSeconds,
    });
  }
  if (provider === "claude") {
    if (norm.transport === "stdio") {
      return normalizeMcpConfig({
        transport: "stdio", command: norm.command, args: norm.args, env: norm.env, cwd: norm.cwd,
      });
    }
    return normalizeMcpConfig({
      transport: "http", url: norm.url, headers: norm.headers,
    });
  }
  // deepseek
  if (norm.transport === "stdio") {
    return normalizeMcpConfig({
      transport: "stdio", command: norm.command, args: norm.args, env: norm.env, cwd: norm.cwd, timeoutSeconds: norm.timeoutSeconds,
    });
  }
  return normalizeMcpConfig({
    transport: "http", url: norm.url, headers: norm.headers, timeoutSeconds: norm.timeoutSeconds,
  });
}

export function hashMcpConfig(provider: Provider, config: McpServerConfig): string {
  const projected = projectConfigForProvider(provider, config);
  return createHash("sha256").update(JSON.stringify(stableJson(projected))).digest("hex").slice(0, 24);
}

export function validateProviderMcp(provider: Provider, name: string, _config: McpServerConfig): string | undefined {
  if (provider === "deepseek" && !/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
    return "DeepSeek Harness requires server names of 1–32 characters matching [A-Za-z0-9_-].";
  }
  return undefined;
}

async function atomicWriteFile(file: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.baton-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, content, { mode });
  await rename(temp, file);
}

// --- Surgical Codex TOML section parser & writer ---

function parseTomlKeyParts(header: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const s = header.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i++];
      let token = "";
      while (i < s.length && s[i] !== quote) {
        if (quote === '"' && s[i] === "\\" && i + 1 < s.length) {
          i++;
          const ch = s[i++];
          token += ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "r" ? "\r" : ch;
        } else {
          token += s[i++];
        }
      }
      if (s[i] === quote) i++;
      parts.push(token);
    } else {
      let token = "";
      while (i < s.length && s[i] !== "." && s[i] !== " " && s[i] !== "\t") token += s[i++];
      if (token) parts.push(token);
    }
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (s[i] === ".") i++;
  }
  return parts;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#") return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < input.length) cur += input[++i];
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "[" || ch === "{") { depth++; cur += ch; continue; }
    if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === delimiter && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim();
  if (!s) return undefined;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map(parseTomlValue).filter((v) => v !== undefined);
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const key = parseTomlKeyParts(pair.slice(0, eq))[0];
      if (key) obj[key] = parseTomlValue(pair.slice(eq + 1));
    }
    return obj;
  }
  return s;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function parseCodexTomlMcp(text: string): Map<string, McpServerConfig> {
  const rawEntries = new Map<string, Record<string, unknown>>();
  let currentParts: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
      currentParts = parseTomlKeyParts(line.slice(1, -1));
      if (currentParts[0] === "mcp_servers" && currentParts.length >= 2) {
        const name = currentParts[1];
        if (!rawEntries.has(name)) rawEntries.set(name, {});
      }
      continue;
    }
    if (currentParts[0] !== "mcp_servers" || currentParts.length < 2) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const keyParts = parseTomlKeyParts(line.slice(0, eq));
    const key = keyParts[0];
    if (!key) continue;
    const value = parseTomlValue(line.slice(eq + 1));
    const entry = rawEntries.get(currentParts[1])!;
    if (currentParts.length === 2) {
      entry[key] = value;
    } else if (currentParts.length === 3 && (currentParts[2] === "env" || currentParts[2] === "http_headers")) {
      const target = (entry[currentParts[2]] as Record<string, string> | undefined) ?? {};
      if (typeof value === "string") target[key] = value;
      entry[currentParts[2]] = target;
    }
  }

  const out = new Map<string, McpServerConfig>();
  for (const [name, entry] of rawEntries) {
    if (entry.enabled === false) continue;
    const timeoutSeconds = typeof entry.startup_timeout_sec === "number" ? entry.startup_timeout_sec : undefined;
    if (typeof entry.url === "string" && entry.url.trim()) {
      const headers = entry.http_headers && typeof entry.http_headers === "object"
        ? Object.fromEntries(Object.entries(entry.http_headers as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
        : undefined;
      out.set(name, normalizeMcpConfig({
        transport: "http",
        url: entry.url,
        headers,
        bearerTokenEnvVar: typeof entry.bearer_token_env_var === "string" ? entry.bearer_token_env_var : undefined,
        timeoutSeconds,
      }));
    } else if (typeof entry.command === "string" && entry.command.trim()) {
      const args = Array.isArray(entry.args) ? entry.args.filter((v): v is string => typeof v === "string") : undefined;
      const env = entry.env && typeof entry.env === "object"
        ? Object.fromEntries(Object.entries(entry.env as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
        : undefined;
      out.set(name, normalizeMcpConfig({
        transport: "stdio",
        command: entry.command,
        args,
        env,
        cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
        timeoutSeconds,
      }));
    }
  }
  return out;
}

function serializeCodexTomlSection(name: string, config: McpServerConfig): string {
  const norm = projectConfigForProvider("codex", config);
  const key = formatTomlKey(name);
  const lines = [`[mcp_servers.${key}]`];
  if (norm.transport === "stdio") {
    lines.push(`command = ${JSON.stringify(norm.command)}`);
    if (norm.args?.length) lines.push(`args = [${norm.args.map((a) => JSON.stringify(a)).join(", ")}]`);
    if (norm.cwd) lines.push(`cwd = ${JSON.stringify(norm.cwd)}`);
    if (norm.timeoutSeconds) lines.push(`startup_timeout_sec = ${norm.timeoutSeconds}`);
    if (norm.env && Object.keys(norm.env).length) {
      lines.push("", `[mcp_servers.${key}.env]`);
      for (const [k, v] of Object.entries(norm.env)) lines.push(`${formatTomlKey(k)} = ${JSON.stringify(v)}`);
    }
  } else {
    lines.push(`url = ${JSON.stringify(norm.url)}`);
    if (norm.bearerTokenEnvVar) lines.push(`bearer_token_env_var = ${JSON.stringify(norm.bearerTokenEnvVar)}`);
    if (norm.timeoutSeconds) lines.push(`startup_timeout_sec = ${norm.timeoutSeconds}`);
    if (norm.headers && Object.keys(norm.headers).length) {
      lines.push("", `[mcp_servers.${key}.http_headers]`);
      for (const [k, v] of Object.entries(norm.headers)) lines.push(`${formatTomlKey(k)} = ${JSON.stringify(v)}`);
    }
  }
  return lines.join("\n");
}

export function patchCodexTomlMcp(original: string, name: string, config: McpServerConfig | null): string {
  const lines = original ? original.split(/\r?\n/) : [];
  const kept: string[] = [];
  let skipping = false;
  for (const rawLine of lines) {
    const trimmed = stripTomlComment(rawLine).trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]") && !trimmed.startsWith("[[")) {
      const parts = parseTomlKeyParts(trimmed.slice(1, -1));
      skipping = parts[0] === "mcp_servers" && parts[1] === name;
      if (skipping) continue;
    }
    if (!skipping) kept.push(rawLine);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  if (config) {
    if (kept.length > 0) kept.push("");
    kept.push(serializeCodexTomlSection(name, config));
  }
  return kept.length ? kept.join("\n") + "\n" : "";
}

// --- JSON & YAML helpers for the other 4 providers ---

function parseJsonServerObject(raw: unknown, style: "antigravity" | "claude" | "pi"): McpServerConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.disabled === true) return undefined;
  const timeoutSeconds = typeof obj.timeoutSeconds === "number"
    ? obj.timeoutSeconds
    : typeof obj.timeout === "number" ? obj.timeout : undefined;

  const url = typeof obj.serverUrl === "string" ? obj.serverUrl
    : typeof obj.url === "string" ? obj.url : undefined;
  if (url && url.trim()) {
    const headers = obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)
      ? Object.fromEntries(Object.entries(obj.headers as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
      : undefined;
    const extras: Record<string, unknown> = {};
    if (style === "pi") {
      for (const key of ["exposure", "description", "oauth"]) {
        if (obj[key] !== undefined) extras[key] = obj[key];
      }
    }
    return normalizeMcpConfig({
      transport: "http",
      url,
      headers,
      bearerTokenEnvVar: typeof obj.bearerTokenEnvVar === "string" ? obj.bearerTokenEnvVar : undefined,
      timeoutSeconds,
      extras: Object.keys(extras).length ? extras : undefined,
    });
  }
  if (typeof obj.command === "string" && obj.command.trim()) {
    const args = Array.isArray(obj.args) ? obj.args.filter((v): v is string => typeof v === "string") : undefined;
    const env = obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
      ? Object.fromEntries(Object.entries(obj.env as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
      : undefined;
    const extras: Record<string, unknown> = {};
    if (style === "pi") {
      for (const key of ["exposure", "description"]) {
        if (obj[key] !== undefined) extras[key] = obj[key];
      }
    }
    return normalizeMcpConfig({
      transport: "stdio",
      command: obj.command,
      args,
      env,
      cwd: typeof obj.cwd === "string" ? obj.cwd : undefined,
      timeoutSeconds,
      extras: Object.keys(extras).length ? extras : undefined,
    });
  }
  return undefined;
}

function serializeJsonServerObject(config: McpServerConfig, style: "antigravity" | "claude" | "pi"): Record<string, unknown> {
  const norm = projectConfigForProvider(style, config);
  if (norm.transport === "stdio") {
    return {
      ...(style === "claude" ? { type: "stdio" } : {}),
      command: norm.command,
      ...(norm.args?.length ? { args: norm.args } : {}),
      ...(norm.cwd ? { cwd: norm.cwd } : {}),
      ...(norm.env && Object.keys(norm.env).length ? { env: norm.env } : {}),
      ...(norm.timeoutSeconds ? (style === "pi" ? { timeout: norm.timeoutSeconds } : style === "antigravity" ? { timeoutSeconds: norm.timeoutSeconds } : {}) : {}),
      ...(style === "pi" && norm.extras ? norm.extras : {}),
    };
  }
  return {
    ...(style === "claude" ? { type: "http" } : {}),
    ...(style === "antigravity" ? { serverUrl: norm.url } : { url: norm.url }),
    ...(norm.headers && Object.keys(norm.headers).length ? { headers: norm.headers } : {}),
    ...(style === "pi" && norm.bearerTokenEnvVar ? { bearerTokenEnvVar: norm.bearerTokenEnvVar } : {}),
    ...(norm.timeoutSeconds ? (style === "pi" ? { timeout: norm.timeoutSeconds } : style === "antigravity" ? { timeoutSeconds: norm.timeoutSeconds } : {}) : {}),
    ...(style === "pi" && norm.extras ? norm.extras : {}),
  };
}

function parseDeepSeekYaml(text: string): Map<string, McpServerConfig> {
  const out = new Map<string, McpServerConfig>();
  const parsed: unknown = text.trim() ? parseYaml(text) : [];
  if (!Array.isArray(parsed)) return out;
  for (const item of parsed) {
    if (!item || typeof item !== "object" || !Array.isArray((item as { insert?: unknown }).insert)) continue;
    for (const plugin of (item as { insert: unknown[] }).insert) {
      if (!plugin || typeof plugin !== "object") continue;
      const entry = plugin as { id?: unknown; name?: unknown; config?: Record<string, unknown>; disabled?: unknown };
      if (entry.name !== "@deepseek-ai/dsh-mcp-client" || entry.disabled === true || !entry.config) continue;
      const cfg = entry.config;
      const serverName = typeof cfg.serverName === "string" ? cfg.serverName.trim()
        : typeof entry.id === "string" && entry.id.startsWith("mcp-") ? entry.id.slice(4) : "";
      if (!serverName) continue;
      const timeoutSeconds = typeof cfg.startupTimeoutMs === "number" && cfg.startupTimeoutMs > 0
        ? Math.round(cfg.startupTimeoutMs / 1000) : undefined;
      if (cfg.transport === "streamable-http" || (typeof cfg.url === "string" && cfg.url.trim())) {
        const headers = cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
          ? Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
          : undefined;
        out.set(serverName, normalizeMcpConfig({
          transport: "http",
          url: String(cfg.url ?? ""),
          headers,
          timeoutSeconds,
        }));
      } else if (typeof cfg.command === "string" && cfg.command.trim()) {
        const args = Array.isArray(cfg.args) ? cfg.args.filter((v): v is string => typeof v === "string") : undefined;
        const env = cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
          ? Object.fromEntries(Object.entries(cfg.env as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
          : undefined;
        out.set(serverName, normalizeMcpConfig({
          transport: "stdio",
          command: cfg.command,
          args,
          env,
          cwd: typeof cfg.cwd === "string" ? cfg.cwd : undefined,
          timeoutSeconds,
        }));
      }
    }
  }
  return out;
}

function serializeDeepSeekPluginEntry(name: string, config: McpServerConfig): Record<string, unknown> {
  const norm = projectConfigForProvider("deepseek", config);
  const timeout = norm.timeoutSeconds ? { startupTimeoutMs: norm.timeoutSeconds * 1000 } : {};
  if (norm.transport === "stdio") {
    return {
      id: `mcp-${name}`,
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: name,
        transport: "stdio",
        command: norm.command,
        ...(norm.args?.length ? { args: norm.args } : {}),
        ...(norm.env && Object.keys(norm.env).length ? { env: norm.env } : {}),
        ...(norm.cwd ? { cwd: norm.cwd } : {}),
        ...timeout,
      },
    };
  }
  return {
    id: `mcp-${name}`,
    name: "@deepseek-ai/dsh-mcp-client",
    config: {
      serverName: name,
      transport: "streamable-http",
      url: norm.url,
      ...(norm.headers && Object.keys(norm.headers).length ? { headers: norm.headers } : {}),
      ...timeout,
    },
  };
}

export function patchDeepSeekYamlMcp(original: string, name: string, config: McpServerConfig | null): string {
  const parsed: unknown = original.trim() ? parseYaml(original) : [];
  const doc: unknown[] = Array.isArray(parsed) ? parsed : [];
  let updated = false;
  for (const item of doc) {
    if (!item || typeof item !== "object" || !Array.isArray((item as { insert?: unknown }).insert)) continue;
    const list = (item as { insert: unknown[] }).insert;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i] as { id?: unknown; name?: unknown; config?: { serverName?: unknown } } | null;
      if (!entry || entry.name !== "@deepseek-ai/dsh-mcp-client") continue;
      const matches = entry.config?.serverName === name || entry.id === `mcp-${name}`;
      if (!matches) continue;
      if (config && !updated) {
        list[i] = serializeDeepSeekPluginEntry(name, config);
        updated = true;
      } else {
        list.splice(i, 1);
      }
    }
  }
  if (config && !updated) {
    const insertBlock = doc.find((item) => item && typeof item === "object" && Array.isArray((item as { insert?: unknown }).insert)) as { insert: unknown[] } | undefined;
    const entry = serializeDeepSeekPluginEntry(name, config);
    if (insertBlock) insertBlock.insert.push(entry);
    else doc.push({ insert: [entry] });
  }
  // Drop empty insert blocks created by deleting the last entry.
  const cleaned = doc.filter((item) => !(item && typeof item === "object" && Object.keys(item).length === 1
    && Array.isArray((item as { insert?: unknown }).insert) && (item as { insert: unknown[] }).insert.length === 0));
  return cleaned.length ? stringifyYaml(cleaned) : "";
}

export function parseStandardMcpJson(raw: string): { name: string; config: McpServerConfig }[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("Invalid JSON. Paste a standard mcpServers JSON object."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object containing mcpServers.");
  }
  const obj = parsed as Record<string, unknown>;
  const map = obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
    ? obj.mcpServers as Record<string, unknown>
    : obj;
  const results: { name: string; config: McpServerConfig }[] = [];
  for (const [name, entry] of Object.entries(map)) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    const parsedEntry = parseJsonServerObject(entry, "pi");
    if (parsedEntry) results.push({ name: trimmed, config: parsedEntry });
  }
  if (!results.length) throw new Error("No valid MCP server entries found in JSON.");
  return results;
}

export class McpAdapters {
  readonly #directory: string;
  readonly #home: string;

  constructor(directory: string, { home = homedir() } = {}) {
    this.#directory = directory;
    this.#home = home;
  }

  targetFile(provider: Provider): string {
    if (provider === "pi") return join(this.#home, ".pi/agent/mcp.json");
    const profile = providerDirectory(provider, this.#directory);
    if (provider === "codex") return join(profile, "config.toml");
    if (provider === "antigravity") return join(profile, "config/mcp_config.json");
    if (provider === "claude") return join(profile, ".claude.json");
    return join(profile, "profiles/acp/cordis.patch.yml");
  }

  providerFiles(): Record<Provider, string> {
    return Object.fromEntries(providerIds.map((p) => [p, this.targetFile(p)])) as Record<Provider, string>;
  }

  async readProvider(provider: Provider): Promise<{
    entries: Map<string, McpServerConfig>;
    readonlyEntries: Map<string, McpServerConfig>;
  }> {
    const file = this.targetFile(provider);
    const readonlyEntries = new Map<string, McpServerConfig>();
    const raw = await readFile(file, "utf8").catch(() => "");

    if (provider === "codex") {
      return { entries: raw ? parseCodexTomlMcp(raw) : new Map(), readonlyEntries };
    }
    if (provider === "deepseek") {
      return { entries: raw ? parseDeepSeekYaml(raw) : new Map(), readonlyEntries };
    }

    const entries = new Map<string, McpServerConfig>();
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
        for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
          const item = parseJsonServerObject(value, provider);
          if (item) entries.set(name, item);
        }
      } catch { /* Malformed JSON is reported on write; reading degrades gracefully. */ }
    }

    if (provider === "antigravity") {
      const pluginsDir = join(providerDirectory("antigravity", this.#directory), "config/plugins");
      const pluginNames = await readdir(pluginsDir).catch(() => []);
      for (const pluginName of pluginNames) {
        const pluginConfig = await readFile(join(pluginsDir, pluginName, "mcp_config.json"), "utf8").catch(() => "");
        if (!pluginConfig.trim()) continue;
        try {
          const parsed = JSON.parse(pluginConfig) as { mcpServers?: Record<string, unknown> };
          for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
            const item = parseJsonServerObject(value, "antigravity");
            if (item) readonlyEntries.set(`${pluginName}_${name}`, item);
          }
        } catch { /* Ignore unreadable plugin configs. */ }
      }
    }

    return { entries, readonlyEntries };
  }

  async writeEntry(provider: Provider, name: string, config: McpServerConfig | null): Promise<void> {
    const file = this.targetFile(provider);
    const existing = await readFile(file, "utf8").catch(() => "");

    if (provider === "codex") {
      const next = patchCodexTomlMcp(existing, name, config);
      if (!existing && !next) return;
      await atomicWriteFile(file, next, 0o600);
      return;
    }

    if (provider === "deepseek") {
      const next = patchDeepSeekYamlMcp(existing, name, config);
      if (!existing && !next) return;
      await atomicWriteFile(file, next, 0o600);
      return;
    }

    const root: Record<string, unknown> = existing.trim() ? JSON.parse(existing) as Record<string, unknown> : {};
    const mcpServers = (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers))
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
    if (config) mcpServers[name] = serializeJsonServerObject(config, provider);
    else delete mcpServers[name];
    root.mcpServers = mcpServers;
    await atomicWriteFile(file, JSON.stringify(root, null, 2) + "\n", 0o600);
  }
}
