import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpAdapters } from "../server/mcp-adapters.ts";
import { McpProbeService } from "../server/mcp-probe.ts";
import type { Provider } from "../src/types.ts";

async function makeMockScript(dir: string, name: string, body: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

test("McpProbeService parses live statuses across Codex, Pi, Claude, DeepSeek, and degrades cleanly on missing binaries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-mcp-probe-"));
  const home = join(root, "home");
  const batonDir = join(root, "baton");
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapters = new McpAdapters(batonDir, { home });
  await adapters.writeEntry("deepseek", "zword", { transport: "stdio", command: "/usr/bin/true" });
  await adapters.writeEntry("deepseek", "broken", { transport: "stdio", command: "/usr/bin/false" });

  const mockCodex = await makeMockScript(binDir, "codex", `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: {} }));
      if (m.method === "mcpServerStatus/list") {
        if (!m.params?.cursor) {
          console.log(JSON.stringify({ id: m.id, result: {
            data: [{ name: "codegraph", authStatus: "unsupported", tools: { codegraph_explore: {} }, resources: [], toolsError: null }],
            nextCursor: "page-2"
          }}));
        } else {
          console.log(JSON.stringify({ id: m.id, result: {
            data: [{ name: "jkdpy", authStatus: "notLoggedIn", tools: {}, resources: [], toolsError: "OAuth authorization required" }],
            nextCursor: null
          }}));
        }
      }
    });
  `);

  const mockPi = await makeMockScript(binDir, "pi", `
    if (process.argv[2] === "mcp" && process.argv[3] === "list") {
      console.log(JSON.stringify([
        { name: "zword", status: "connected", tools: [{ name: "decompile" }, { name: "xrefs" }] },
        { name: "notion", status: "needs-auth", tools: [] },
        { name: "expired", status: "error", error: "HTTP 401", tools: [] }
      ]));
      process.exit(1);
    }
    if (process.argv[2] === "mcp" && process.argv[3] === "login") {
      console.log("Open https://example.test/oauth/authorize?code=1 in your browser");
      setTimeout(() => process.exit(0), 250);
    }
  `);

  const mockClaude = await makeMockScript(binDir, "claude", `
    if (process.argv[2] === "mcp") {
      const valid = process.argv.slice(3).join(" ") === "login example"
        && process.env.CLAUDE_CONFIG_DIR.endsWith("/provider-data/claude");
      process.exit(valid ? 0 : 1);
    }
    const rl = require("node:readline").createInterface({ input: process.stdin });
    let calls = 0;
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.request?.subtype === "initialize") {
        console.log(JSON.stringify({ type: "control_response", response: { request_id: m.request_id, subtype: "success", response: {} } }));
      }
      if (m.request?.subtype === "mcp_status") {
        calls++;
        const status = calls === 1 ? "pending" : "connected";
        console.log(JSON.stringify({ type: "control_response", response: {
          request_id: m.request_id, subtype: "success",
          response: { mcpServers: [{ name: "jkdpy", status, tools: status === "connected" ? [{ name: "get_logs" }] : [] }] }
        } }));
      }
    });
  `);

  const mockDsh = await makeMockScript(binDir, "dsh", `
    const fs = require("node:fs");
    const url = require("node:url");
    const patchIdx = process.argv.indexOf("--patch");
    const patch = fs.readFileSync(process.argv[patchIdx + 1], "utf8");
    const match = patch.match(/name: (".*")/);
    (async () => {
      const mod = await import(url.pathToFileURL(JSON.parse(match[1])).href);
      mod.apply({
        tools: { list: () => ["mcp__zword__decompile", "mcp__zword__xrefs", "bash"] },
        appReady: { onReady: (fn) => void fn() },
      });
    })();
  `);

  const executables: Record<Provider, string> = {
    codex: mockCodex,
    pi: mockPi,
    claude: mockClaude,
    deepseek: mockDsh,
    antigravity: join(binDir, "missing-agy"),
  };
  await adapters.writeEntry("antigravity", "exa", { transport: "http", url: "https://mcp.exa.ai/mcp" });

  const probe = new McpProbeService(batonDir, adapters, (p) => executables[p], { timeoutMs: 8_000 });
  t.after(() => probe.close());

  const results = await probe.probe(["codex", "pi", "claude", "deepseek", "antigravity"], true);
  assert.equal(results.codex?.servers.codegraph.status, "connected");
  assert.equal(results.codex?.servers.codegraph.tools, 1);
  assert.equal(results.codex?.servers.jkdpy.status, "needs-auth");

  assert.equal(results.pi?.servers.zword.status, "connected");
  assert.deepEqual(results.pi?.servers.zword.toolNames, ["decompile", "xrefs"]);
  assert.equal(results.pi?.servers.notion.status, "needs-auth");
  assert.equal(results.pi?.servers.expired.status, "needs-auth");

  assert.equal(results.claude?.servers.jkdpy.status, "connected");
  assert.equal(results.claude?.servers.jkdpy.tools, 1);

  assert.equal(results.deepseek?.servers.zword.status, "connected");
  assert.equal(results.deepseek?.servers.zword.tools, 2);
  assert.equal(results.deepseek?.servers.broken.status, "error");

  assert.match(results.antigravity?.error ?? "", /not found/i);

  // Verify OAuth flow captures authorization URL and resolves to succeeded.
  const started = probe.startOAuth("pi", "notion");
  assert.equal(started.status, "waiting");
  assert.equal(probe.pendingOAuth()["pi:notion"].status, "waiting");
  assert.equal(probe.startOAuth("claude", "example").status, "waiting");
  for (let i = 0; i < 20; i++) {
    const st = probe.oauthStatus("pi", "notion");
    if (st.status === "succeeded") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(probe.oauthStatus("pi", "notion").status, "succeeded");
  assert.equal(probe.oauthStatus("claude", "example").status, "succeeded");
  assert.equal(probe.revision("claude"), 1);
  assert.deepEqual(probe.pendingOAuth(), {});
  assert.equal(probe.startOAuth("antigravity", "notion").status, "failed");
});
