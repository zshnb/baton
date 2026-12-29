import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { providerExecutable, providerIds, type McpOAuthState, type McpProbeResponse, type McpProbeServerResult, type McpProviderProbeResult, type Provider } from "../src/types.ts";
import type { McpAdapters } from "./mcp-adapters.ts";
import { providerDirectory } from "./providers.ts";

const exec = promisify(execFile);
const cacheTtlMs = 60_000;
const defaultProbeTimeoutMs = 20_000;
const blockedDotEnvKeys = new Set(["PATH", "HOME", "SHELL", "USER", "TMPDIR", "NODE_OPTIONS"]);

async function readDotEnv(file: string): Promise<Record<string, string>> {
  const raw = await readFile(file, "utf8").catch(() => "");
  if (!raw) return {};
  const entries: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    if (blockedDotEnvKeys.has(key) || key.startsWith("DYLD_") || key.startsWith("LD_")) continue;
    let value = rest.trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    entries[key] = value;
  }
  return entries;
}

function requiresLogin(message?: string | null) {
  return !!message && /\b401\b|unauthorized|oauth|invalid[_ ](?:grant|token)|(?:token|credentials?) expired|auth(?:entication|orization)? required|not logged in/i.test(message);
}

function killChild(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try { child.kill("SIGTERM"); } catch { /* already exited */ }
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }, 500).unref();
}

type OAuthJob = {
  state: McpOAuthState;
  controller: AbortController;
  settled: PromiseWithResolvers<void>;
};

export class McpProbeService {
  readonly #directory: string;
  readonly #adapters: McpAdapters;
  readonly #getExecutable: (provider: Provider) => string;
  readonly #timeoutMs: number;
  readonly #revisions = new Map<Provider, number>();
  readonly #cache = new Map<Provider, { expires: number; result: McpProviderProbeResult }>();
  readonly #inflight = new Map<Provider, Promise<McpProviderProbeResult>>();
  readonly #oauthJobs = new Map<string, OAuthJob>();

  constructor(
    directory: string,
    adapters: McpAdapters,
    getExecutable: (provider: Provider) => string,
    { timeoutMs = defaultProbeTimeoutMs } = {},
  ) {
    this.#directory = directory;
    this.#adapters = adapters;
    this.#getExecutable = getExecutable;
    this.#timeoutMs = timeoutMs;
  }

  #executable(provider: Provider): string {
    return this.#getExecutable(provider).trim() || providerExecutable[provider];
  }

  cached(): McpProbeResponse {
    const out: McpProbeResponse = {};
    const now = Date.now();
    for (const [provider, entry] of this.#cache) {
      if (entry.expires > now) out[provider] = entry.result;
    }
    return out;
  }

  revision(provider: Provider) {
    return this.#revisions.get(provider) ?? 0;
  }

  invalidate(provider?: Provider): void {
    for (const target of provider ? [provider] : providerIds) {
      this.#revisions.set(target, this.revision(target) + 1);
      this.#cache.delete(target);
      this.#inflight.delete(target);
    }
  }

  async probe(providers: readonly Provider[] = providerIds, force = false): Promise<McpProbeResponse> {
    const results = await Promise.all(providers.map(async (provider) => [provider, await this.probeProvider(provider, force)] as const));
    return Object.fromEntries(results);
  }

  async probeProvider(provider: Provider, force = false): Promise<McpProviderProbeResult> {
    const now = Date.now();
    if (!force) {
      const hit = this.#cache.get(provider);
      if (hit && hit.expires > now) return hit.result;
    }
    const existing = this.#inflight.get(provider);
    if (existing) return existing;

    const promise = this.#runProviderProbe(provider).then((result) => {
      if (this.#inflight.get(provider) === promise) {
        this.#cache.set(provider, { expires: Date.now() + cacheTtlMs, result });
      }
      return result;
    }).finally(() => {
      if (this.#inflight.get(provider) === promise) this.#inflight.delete(provider);
    });
    this.#inflight.set(provider, promise);
    return promise;
  }

  async #runProviderProbe(provider: Provider): Promise<McpProviderProbeResult> {
    const checkedAt = Date.now();
    try {
      if (provider === "codex") return { provider, checkedAt, servers: await this.#probeCodex() };
      if (provider === "pi") return { provider, checkedAt, servers: await this.#probePi() };
      if (provider === "claude") return { provider, checkedAt, servers: await this.#probeClaude() };
      if (provider === "deepseek") return { provider, checkedAt, servers: await this.#probeDeepSeek() };
      return { provider, checkedAt, servers: await this.#probeAntigravity() };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const message = code === "ENOENT"
        ? `${this.#executable(provider)} CLI was not found.`
        : error instanceof Error ? error.message : String(error);
      return { provider, checkedAt, error: message, servers: {} };
    }
  }

  async #probeCodex(): Promise<Record<string, McpProbeServerResult>> {
    const home = providerDirectory("codex", this.#directory);
    const exe = this.#executable("codex");
    const child = spawn(exe, ["app-server", "--stdio", "-c", `sqlite_home=${JSON.stringify(home)}`], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const servers: Record<string, McpProbeServerResult> = {};
    let buffer = "";
    let stderr = "";
    let reqId = 2;

    return await new Promise<Record<string, McpProbeServerResult>>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killChild(child);
        fn();
      };
      const timer = setTimeout(() => done(() => reject(new Error("Codex MCP health check timed out."))), this.#timeoutMs);
      const send = (payload: unknown) => {
        if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(payload) + "\n");
      };

      child.on("error", (err) => done(() => reject(err)));
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("exit", (code) => {
        if (!settled) done(() => reject(new Error(stderr.trim() || `Codex exited with code ${code ?? "unknown"}.`)));
      });
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: { id?: number; result?: { data?: unknown[]; nextCursor?: string | null }; error?: { message?: string } };
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === 1) {
            send({ jsonrpc: "2.0", method: "initialized" });
            send({ jsonrpc: "2.0", id: reqId, method: "mcpServerStatus/list", params: {} });
          } else if (msg.id === reqId) {
            if (msg.error) {
              done(() => reject(new Error(msg.error?.message || "Codex rejected mcpServerStatus/list.")));
              return;
            }
            for (const raw of msg.result?.data ?? []) {
              const s = raw as {
                name?: string;
                authStatus?: string;
                tools?: Record<string, unknown>;
                resources?: unknown[];
                toolsError?: string | null;
              };
              if (!s.name) continue;
              const toolNames = Object.keys(s.tools ?? {});
              const errText = s.toolsError ?? undefined;
              const needsAuth = s.authStatus === "notLoggedIn" || (requiresLogin(errText));
              servers[s.name] = {
                name: s.name,
                status: needsAuth ? "needs-auth" : errText ? "error" : "connected",
                tools: toolNames.length,
                ...(toolNames.length ? { toolNames: toolNames.slice(0, 50) } : {}),
                ...(Array.isArray(s.resources) ? { resources: s.resources.length } : {}),
                ...(errText ? { error: errText } : {}),
                ...(s.authStatus ? { authMode: s.authStatus } : {}),
              };
            }
            if (msg.result?.nextCursor) {
              reqId++;
              send({ jsonrpc: "2.0", id: reqId, method: "mcpServerStatus/list", params: { cursor: msg.result.nextCursor } });
            } else {
              done(() => resolve(servers));
            }
          }
        }
      });

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "baton-mcp-probe", version: "0.1.0" }, capabilities: { experimentalApi: true, requestAttestation: false } },
      });
    });
  }

  async #probePi(): Promise<Record<string, McpProbeServerResult>> {
    const exe = this.#executable("pi");
    const piDotEnv = await readDotEnv(join(providerDirectory("pi", this.#directory), ".env"));
    const env = { ...process.env, ...piDotEnv };
    let stdout = "";
    try {
      const res = await exec(exe, ["mcp", "list", "--json"], { env, timeout: this.#timeoutMs, maxBuffer: 4 * 1024 * 1024 });
      stdout = res.stdout;
    } catch (error) {
      // `pi mcp list --json` exits 1 when any server needs auth or fails, while still printing valid JSON on stdout!
      const execErr = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (execErr.code === "ENOENT") throw error;
      if (execErr.stdout?.trim()) stdout = execErr.stdout;
      else throw new Error(execErr.stderr?.trim() || execErr.message);
    }
    const parsed: unknown = JSON.parse(stdout);
    const rows = Array.isArray(parsed) ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as { servers?: unknown[] }).servers))
        ? (parsed as { servers: unknown[] }).servers
        : (parsed && typeof parsed === "object" ? Object.values(parsed as Record<string, unknown>) : []);
    const servers: Record<string, McpProbeServerResult> = {};
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { name?: string; status?: string; state?: string; tools?: unknown[]; toolCount?: number; error?: string | null };
      if (!item.name) continue;
      const rawStatus = (item.status ?? item.state ?? "").toLowerCase();
      const toolNames = Array.isArray(item.tools)
        ? item.tools.map((t) => typeof t === "string" ? t : String((t as { name?: unknown })?.name ?? "")).filter(Boolean)
        : [];
      const status = rawStatus === "connected" ? "connected"
        : rawStatus.includes("auth") || rawStatus.includes("sign-in") || requiresLogin(item.error) ? "needs-auth"
        : "error";
      servers[item.name] = {
        name: item.name,
        status,
        tools: toolNames.length || (typeof item.toolCount === "number" ? item.toolCount : 0),
        ...(toolNames.length ? { toolNames: toolNames.slice(0, 50) } : {}),
        ...(item.error ? { error: item.error } : {}),
      };
    }
    return servers;
  }

  async #probeClaude(): Promise<Record<string, McpProbeServerResult>> {
    const home = providerDirectory("claude", this.#directory);
    const exe = this.#executable("claude");
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: home };
    delete env.CLAUDECODE;
    const child = spawn(exe, ["--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let pollCount = 0;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    return await new Promise<Record<string, McpProbeServerResult>>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pollTimer) clearTimeout(pollTimer);
        killChild(child);
        fn();
      };
      const timer = setTimeout(() => done(() => reject(new Error("Claude MCP health check timed out."))), this.#timeoutMs);
      const send = (payload: unknown) => {
        if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(payload) + "\n");
      };
      const askStatus = () => {
        pollCount++;
        send({ type: "control_request", request_id: `status-${pollCount}`, request: { subtype: "mcp_status" } });
      };

      child.on("error", (err) => done(() => reject(err)));
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("exit", (code) => {
        if (!settled) done(() => reject(new Error(stderr.trim() || `Claude exited with code ${code ?? "unknown"}.`)));
      });
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: { type?: string; response?: { request_id?: string; subtype?: string; response?: { mcpServers?: unknown[] }; error?: string } };
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.type !== "control_response" || !msg.response) continue;
          if (msg.response.request_id === "init") {
            pollTimer = setTimeout(askStatus, 1_500);
          } else if (msg.response.request_id?.startsWith("status-")) {
            const list = (msg.response.response?.mcpServers ?? []) as {
              name?: string; status?: string; tools?: { name?: string }[]; error?: string | null;
            }[];
            const stillPending = list.some((s) => s.status === "pending");
            if (stillPending && pollCount < 8) {
              pollTimer = setTimeout(askStatus, 1_500);
              return;
            }
            const servers: Record<string, McpProbeServerResult> = {};
            for (const s of list) {
              if (!s.name) continue;
              const rawStatus = (s.status ?? "").toLowerCase();
              const toolNames = Array.isArray(s.tools) ? s.tools.map((t) => String(t.name ?? "")).filter(Boolean) : [];
              const needsAuth = rawStatus.includes("auth") || (requiresLogin(s.error));
              servers[s.name] = {
                name: s.name,
                status: rawStatus === "connected" ? "connected" : needsAuth ? "needs-auth" : "error",
                tools: toolNames.length,
                ...(toolNames.length ? { toolNames: toolNames.slice(0, 50) } : {}),
                ...(s.error ? { error: s.error } : rawStatus === "pending" ? { error: "Timed out waiting for MCP startup." } : {}),
              };
            }
            done(() => resolve(servers));
          }
        }
      });

      send({ type: "control_request", request_id: "init", request: { subtype: "initialize" } });
    });
  }

  async #probeDeepSeek(): Promise<Record<string, McpProbeServerResult>> {
    const home = providerDirectory("deepseek", this.#directory);
    const exe = this.#executable("deepseek");
    const configured = (await this.#adapters.readProvider("deepseek")).entries;
    if (!configured.size) return {};

    const dir = await mkdtemp(join(tmpdir(), "baton-dsh-probe-"));
    const plugin = join(dir, "probe.mjs");
    const patch = join(dir, "probe.yml");
    const report = join(dir, "report.json");
    try {
      await writeFile(plugin, `import { writeFile } from "node:fs/promises";
export const inject = ["appReady", "tools"];
export function apply(ctx) {
  ctx.appReady.onReady(async () => {
    const raw = typeof ctx.tools.list === "function" ? ctx.tools.list()
      : typeof ctx.tools.getAll === "function" ? ctx.tools.getAll()
      : [];
    const names = Array.isArray(raw) ? raw.map((t) => typeof t === "string" ? t : String(t.name || t.id || "")) : [];
    await writeFile(${JSON.stringify(report)}, JSON.stringify(names));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_baton/mcp_probe_ready" }) + "\\n");
  });
}
`, { mode: 0o600 });
      await writeFile(patch, `- insert:\n    - id: baton-mcp-probe\n      name: ${JSON.stringify(plugin)}\n`, { mode: 0o600 });

      const child = spawn(exe, ["--profile", "acp", "--patch", patch], {
        env: { ...process.env, DSH_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let stdoutBuf = "";
      let ready = false;
      const toolNames = await new Promise<string[]>((resolve, reject) => {
        let settled = false;
        const done = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          killChild(child);
          fn();
        };
        const timer = setTimeout(() => done(() => reject(new Error("DeepSeek MCP health check timed out."))), this.#timeoutMs);
        child.on("error", (err) => done(() => reject(err)));
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("exit", (code) => {
          if (!settled && !ready) done(() => reject(new Error(stderr.trim() || `DeepSeek exited with code ${code ?? "unknown"}.`)));
        });
        child.stdout.on("data", (chunk) => {
          if (ready) return;
          stdoutBuf += chunk.toString();
          if (!stdoutBuf.includes("_baton/mcp_probe_ready")) return;
          ready = true;
          void readFile(report, "utf8").then(
            (text) => done(() => resolve(JSON.parse(text) as string[])),
            (err) => done(() => reject(err)),
          );
        });
      });

      const byServer = new Map<string, string[]>();
      for (const name of toolNames) {
        const match = /^mcp__(.+?)__(.+)$/.exec(name);
        if (!match) continue;
        const list = byServer.get(match[1]) ?? [];
        list.push(match[2]);
        byServer.set(match[1], list);
      }
      const servers: Record<string, McpProbeServerResult> = {};
      for (const name of configured.keys()) {
        const tools = byServer.get(name) ?? [];
        servers[name] = tools.length > 0
          ? { name, status: "connected", tools: tools.length, toolNames: tools.slice(0, 50) }
          : { name, status: "error", tools: 0, error: "MCP server registered 0 tools on DeepSeek startup." };
      }
      return servers;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async #probeAntigravity(): Promise<Record<string, McpProbeServerResult>> {
    const home = providerDirectory("antigravity", this.#directory);
    const exe = this.#executable("antigravity");
    const { entries, readonlyEntries } = await this.#adapters.readProvider("antigravity");
    const allConfigured = new Map([...entries, ...readonlyEntries]);
    if (!allConfigured.size) return {};

    const dir = await mkdtemp(join(tmpdir(), "baton-agy-probe-"));
    const logFile = join(dir, "acp.log");
    const startedAt = Date.now();
    try {
      const child = spawn(exe, [
        "acp",
        "--gemini-dir", home,
        "--app-data-dir", "antigravity-cli",
        "--sandbox",
        "--log-file", logFile,
      ], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
      let buffer = "";
      let stderr = "";
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        const done = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (waitTimer) clearTimeout(waitTimer);
          killChild(child);
          fn();
        };
        const timer = setTimeout(() => done(() => reject(new Error("Antigravity MCP health check timed out."))), this.#timeoutMs);
        const send = (payload: unknown) => {
          if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(payload) + "\n");
        };
        child.on("error", (err) => done(() => reject(err)));
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("exit", (code) => {
          if (!settled) done(() => reject(new Error(stderr.trim() || `Antigravity exited with code ${code ?? "unknown"}.`)));
        });
        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString();
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let msg: { id?: number; error?: { message?: string } };
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.id === 1) {
              send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });
            } else if (msg.id === 2) {
              waitTimer = setTimeout(() => done(() => resolve()), Math.min(6_000, Math.max(1_000, this.#timeoutMs - 4_000)));
            }
          }
        });
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "baton-mcp-probe", version: "0.1.0" }, clientCapabilities: {} } });
      });

      const mcpDir = join(home, "antigravity-cli/mcp");
      const servers: Record<string, McpProbeServerResult> = {};
      for (const [name, cfg] of allConfigured) {
        const entryDir = join(mcpDir, name);
        const st = await stat(entryDir).catch(() => undefined);
        const refreshed = !!st && st.mtimeMs >= startedAt - 2_000;
        if (refreshed) {
          const files = await readdir(entryDir).catch(() => []);
          const toolNames = files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
          servers[name] = { name, status: "connected", tools: toolNames.length, toolNames: toolNames.slice(0, 50) };
        } else if (cfg.transport === "http") {
          servers[name] = {
            name,
            status: "unavailable",
            tools: 0,
            error: "Antigravity did not report tools during startup. Check /mcp for connection and authorization details.",
          };
        } else {
          servers[name] = {
            name,
            status: "error",
            tools: 0,
            error: "Failed to initialize stdio MCP transport in Antigravity.",
          };
        }
      }
      return servers;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  #oauthKey(provider: Provider, serverName: string): string {
    return `${provider}:${serverName}`;
  }

  oauthStatus(provider: Provider, serverName: string): McpOAuthState {
    return this.#oauthJobs.get(this.#oauthKey(provider, serverName))?.state ?? { status: "idle" };
  }

  pendingOAuth() {
    return Object.fromEntries([...this.#oauthJobs]
      .filter(([, job]) => job.state.status === "waiting")
      .map(([key, job]) => [key, job.state]));
  }

  startOAuth(provider: Provider, serverName: string): McpOAuthState {
    if (provider !== "codex" && provider !== "pi" && provider !== "claude") {
      return {
        status: "failed",
        error: provider === "antigravity"
          ? "Antigravity MCP OAuth requires running `agy` in a terminal and selecting Authenticate inside `/mcp`."
          : `Automated MCP OAuth login is not supported for ${provider}.`,
      };
    }
    const key = this.#oauthKey(provider, serverName);
    const existing = this.#oauthJobs.get(key);
    if (existing?.state.status === "waiting") return existing.state;

    const job: OAuthJob = {
      state: { status: "waiting" },
      controller: new AbortController(),
      settled: Promise.withResolvers(),
    };
    this.#oauthJobs.set(key, job);

    const exe = this.#executable(provider);
    const args = ["mcp", "login", serverName];
    const env = { ...process.env };
    if (provider === "codex") env.CODEX_HOME = providerDirectory(provider, this.#directory);
    if (provider === "claude") {
      env.CLAUDE_CONFIG_DIR = providerDirectory(provider, this.#directory);
      delete env.CLAUDECODE;
    }
    if (provider === "pi") args.push("--timeout", "300");
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
    const onAbort = () => killChild(child);
    job.controller.signal.addEventListener("abort", onAbort, { once: true });

    let combined = "";
    const inspectChunk = (chunk: Buffer) => {
      combined = (combined + chunk.toString()).slice(-32_768);
      if (job.state.status === "waiting") {
        const match = /https:\/\/[^\s"'<>]+/.exec(combined);
        if (match) job.state = { status: "waiting", url: match[0] };
      }
    };
    child.stdout.on("data", inspectChunk);
    child.stderr.on("data", inspectChunk);
    child.on("error", (err) => {
      job.state = { status: "failed", error: err.message };
      job.settled.resolve();
    });
    child.on("close", (code) => {
      if (job.state.status === "failed") return;
      job.controller.signal.removeEventListener("abort", onAbort);
      if (job.controller.signal.aborted) {
        job.state = { status: "cancelled" };
      } else if (code === 0) {
        job.state = { status: "succeeded" };
        this.invalidate(provider);
      } else {
        const lastLine = combined.trim().split(/\r?\n/).filter(Boolean).at(-1);
        job.state = { status: "failed", error: lastLine || `OAuth login exited with code ${code ?? "unknown"}.` };
      }
      job.settled.resolve();
    });

    return job.state;
  }

  async cancelOAuth(provider: Provider, serverName: string): Promise<McpOAuthState> {
    const job = this.#oauthJobs.get(this.#oauthKey(provider, serverName));
    if (job?.state.status === "waiting") {
      job.controller.abort();
      await job.settled.promise;
    }
    return this.oauthStatus(provider, serverName);
  }

  async close(): Promise<void> {
    for (const job of this.#oauthJobs.values()) {
      if (job.state.status === "waiting") job.controller.abort();
    }
    await Promise.all([...this.#oauthJobs.values()].map((job) => job.settled.promise));
  }
}
