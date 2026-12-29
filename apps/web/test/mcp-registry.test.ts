import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApi } from "../server/api.ts";
import { McpAdapters, patchCodexTomlMcp, patchDeepSeekYamlMcp, SECRET_MASK } from "../server/mcp-adapters.ts";
import { McpRegistry } from "../server/mcp-registry.ts";
import { Store } from "../server/store.ts";
import type { McpServersResponse } from "../src/types.ts";

test("Codex TOML patcher preserves comments, projects, and untouched servers", () => {
  const original = `# Top comment
model_context_window = 200000

[projects."/Users/zsh/Workbench/baton"]
trust_level = "trusted"

[mcp_servers.keepme]
command = "/usr/local/bin/keep"
args = ["--flag"]

[mcp_servers.replace-me]
command = "/old/bin"

[mcp_servers.replace-me.env]
OLD = "1"
`;
  const updated = patchCodexTomlMcp(original, "replace-me", {
    transport: "http",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer token" },
    timeoutSeconds: 45,
  });
  assert.match(updated, /# Top comment/);
  assert.match(updated, /\[projects\."\/Users\/zsh\/Workbench\/baton"\]/);
  assert.match(updated, /\[mcp_servers\.keepme\]/);
  assert.doesNotMatch(updated, /\/old\/bin/);
  assert.match(updated, /\[mcp_servers\.replace-me\]\nurl = "https:\/\/example\.com\/mcp"/);
  assert.match(updated, /\[mcp_servers\.replace-me\.http_headers\]\nAuthorization = "Bearer token"/);

  const removed = patchCodexTomlMcp(updated, "replace-me", null);
  assert.match(removed, /\[mcp_servers\.keepme\]/);
  assert.doesNotMatch(removed, /replace-me/);
});

test("DeepSeek YAML patcher preserves other patch entries and updates only target MCP", () => {
  const original = `- id: custom-layer
  name: '@deepseek-ai/custom'
- insert:
    - id: other-plugin
      name: '@deepseek-ai/other'
    - id: mcp-zword
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: zword
        transport: stdio
        command: /old/zword
`;
  const updated = patchDeepSeekYamlMcp(original, "zword", {
    transport: "stdio",
    command: "/new/zword",
    args: ["--compact"],
    timeoutSeconds: 60,
  });
  assert.match(updated, /custom-layer/);
  assert.match(updated, /other-plugin/);
  assert.match(updated, /\/new\/zword/);
  assert.match(updated, /startupTimeoutMs: 60000/);

  const withHttp = patchDeepSeekYamlMcp(updated, "remote", {
    transport: "http",
    url: "https://remote.example/mcp",
    headers: { "x-api-key": "secret" },
  });
  assert.match(withHttp, /transport: streamable-http/);
  assert.match(withHttp, /url: https:\/\/remote\.example\/mcp/);
});

test("McpRegistry syncs across all 5 providers, masks secrets, detects drift, and adopts per-provider overrides", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-mcp-reg-"));
  const home = join(root, "home");
  const batonDir = join(root, "baton");
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new Store(batonDir);
  t.after(() => store.close());
  const adapters = new McpAdapters(batonDir, { home });
  const registry = new McpRegistry(store, adapters);

  // Pre-seed native jkdpy with different transports across providers (HTTP on Codex/Pi, stdio bridge on Claude/DeepSeek).
  await adapters.writeEntry("codex", "jkdpy", { transport: "http", url: "https://jkdpy.midway.run/api/mcp" });
  await adapters.writeEntry("pi", "jkdpy", { transport: "http", url: "https://jkdpy.midway.run/api/mcp" });
  await adapters.writeEntry("claude", "jkdpy", { transport: "stdio", command: "/usr/bin/node", args: ["/tmp/jkdpy.mjs"] });
  await adapters.writeEntry("deepseek", "jkdpy", { transport: "stdio", command: "/usr/bin/node", args: ["/tmp/jkdpy.mjs"] });

  // Also seed an Antigravity plugin MCP (read-only).
  const pluginDir = join(batonDir, "provider-data/antigravity/config/plugins/notion");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "mcp_config.json"), JSON.stringify({ mcpServers: { notion: { serverUrl: "https://mcp.notion.com/mcp" } } }));

  const before = await registry.list();
  assert.equal(before.servers.length, 0);
  assert.ok(before.unmanaged.some((u) => u.name === "jkdpy" && u.providers.length === 4));
  assert.ok(before.unmanaged.some((u) => u.name === "notion_notion" && u.providers[0].readonly === true));

  // Discover & import jkdpy: should keep HTTP base + stdio overrides on Claude & DeepSeek with zero drift!
  const discovered = await registry.discoverAndImport(["jkdpy"]);
  assert.deepEqual(discovered.imported, ["jkdpy"]);
  const afterAdopt = await registry.list();
  const jkdpy = afterAdopt.servers.find((s) => s.name === "jkdpy")!;
  assert.equal(jkdpy.bindings.codex.status, "synced");
  assert.equal(jkdpy.bindings.pi.status, "synced");
  assert.equal(jkdpy.bindings.claude.status, "synced");
  assert.equal(jkdpy.bindings.deepseek.status, "synced");
  assert.equal(jkdpy.bindings.antigravity.status, "disabled");
  assert.ok(
    (jkdpy.config.transport === "http" && jkdpy.bindings.claude.override?.transport === "stdio")
    || (jkdpy.config.transport === "stdio" && jkdpy.bindings.codex.override?.transport === "http"),
  );

  // Create a new central server with a secret env var and sync to all 5 providers.
  const created = await registry.create({
    name: "exa-local",
    config: {
      transport: "stdio",
      command: "/usr/local/bin/exa-mcp",
      args: ["--fast"],
      env: { EXA_API_KEY: "super-secret-value", PUBLIC_REF: "${EXTERNAL_KEY}" },
      timeoutSeconds: 60,
    },
    enabledProviders: ["codex", "antigravity", "claude", "deepseek", "pi"],
  });
  assert.deepEqual(created.drifted, []);
  assert.deepEqual(created.unsupported, []);

  // Verify secrets are masked in list() but preserved when updating another field without revealing.
  const listed = await registry.list();
  const exa = listed.servers.find((s) => s.id === created.id)!;
  assert.equal(exa.config.transport, "stdio");
  assert.equal(exa.config.env?.EXA_API_KEY, SECRET_MASK);
  assert.equal(exa.config.env?.PUBLIC_REF, "${EXTERNAL_KEY}");
  for (const p of ["codex", "antigravity", "claude", "deepseek", "pi"] as const) {
    assert.equal(exa.bindings[p].status, "synced", p);
  }
  assert.equal((await stat(adapters.targetFile("codex"))).mode & 0o777, 0o600);

  // Update args while sending back masked secret -> secret MUST remain intact!
  await registry.update(created.id, {
    config: {
      transport: "stdio",
      command: "/usr/local/bin/exa-mcp",
      args: ["--faster"],
      env: { EXA_API_KEY: SECRET_MASK, PUBLIC_REF: "${EXTERNAL_KEY}" },
    },
  });
  const revealed = registry.reveal(created.id);
  assert.equal(revealed.config.transport === "stdio" && revealed.config.env?.EXA_API_KEY, "super-secret-value");
  assert.match(await readFile(adapters.targetFile("antigravity"), "utf8"), /super-secret-value/);

  // Simulate manual out-of-band edit to Pi's mcp.json -> must detect drift and NOT overwrite on sync!
  const piFile = adapters.targetFile("pi");
  const piJson = JSON.parse(await readFile(piFile, "utf8")) as { mcpServers: Record<string, { args?: string[] }> };
  piJson.mcpServers["exa-local"].args = ["--manual-flag"];
  await writeFile(piFile, JSON.stringify(piJson, null, 2));

  const driftedList = await registry.list();
  const exaDrifted = driftedList.servers.find((s) => s.id === created.id)!;
  assert.equal(exaDrifted.bindings.pi.status, "drifted");
  const syncRes = await registry.sync({ serverId: created.id });
  assert.equal(syncRes.drifted, 1);
  assert.match(await readFile(piFile, "utf8"), /--manual-flag/);

  // Resolve drift by adopting native into Pi override, then verify synced!
  await registry.resolveDrift(created.id, "pi", "adopt-native");
  const resolvedList = await registry.list();
  const exaResolved = resolvedList.servers.find((s) => s.id === created.id)!;
  assert.equal(exaResolved.bindings.pi.status, "synced");
  assert.deepEqual(exaResolved.bindings.pi.override?.transport === "stdio" && exaResolved.bindings.pi.override.args, ["--manual-flag"]);

  // DeepSeek serverName validation rejects names > 32 chars cleanly as unsupported.
  const longRes = await registry.create({
    name: "a-very-long-mcp-server-name-exceeding-32-chars",
    config: { transport: "http", url: "https://example.com/mcp" },
    enabledProviders: ["codex", "deepseek"],
  });
  assert.deepEqual(longRes.unsupported, ["deepseek"]);
});

test("MCP HTTP API enforces localRequest and supports JSON import", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "baton-mcp-api-"));
  const service = createApi({ directory: dir });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}/api`;
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${base}/mcp/servers`)).status, 403);
  const post = (path: string, payload: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-baton": "1" }, body: JSON.stringify(payload),
  });
  const imported = await post("/mcp/import-json", {
    json: JSON.stringify({ mcpServers: { docs: { url: "https://developers.openai.com/mcp" } } }),
    enabledProviders: ["codex", "antigravity"],
  });
  assert.equal(imported.status, 200);
  const list = await (await fetch(`${base}/mcp/servers`, { headers: { "x-baton": "1" } })).json() as McpServersResponse;
  const docs = list.servers.find((s) => s.name === "docs")!;
  assert.equal(docs.bindings.codex.status, "synced");
  assert.equal(docs.bindings.antigravity.status, "synced");
  assert.equal(docs.bindings.claude.status, "disabled");
});
