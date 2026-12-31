import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Store } from "../server/store.ts";

test("the desktop service gates requests, checks updates, persists appearance and exits with the parent pipe", { timeout: 8_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "baton-desktop-test-"));
  const web = join(root, "web");
  const nvm = join(root, "nvm");
  const cliBin = join(nvm, "versions", "node", "v24.9.0", "bin");
  const oldBin = join(root, "old");
  await mkdir(cliBin, { recursive: true });
  await mkdir(oldBin);
  await writeFile(join(oldBin, "node"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  await writeFile(join(cliBin, "dsh"), "#!/usr/bin/env node\nprocess.exit(42);\n", { mode: 0o700 });
  await mkdir(join(web, "assets"), { recursive: true });
  await writeFile(join(web, "index.html"), '<meta name="color-scheme" content="light dark" /><title>Baton</title>');
  await writeFile(join(web, "assets", "sample.js"), "export {};");
  await writeFile(join(web, "assets", "sample.wasm"), Buffer.from([0, 97, 115, 109]));
  const releases = "https://github.com/zshnb/baton/releases";
  const releasePage = `${releases}/tag/v1.10.0`;
  const asset = `Baton-1.10.0-macos-${process.arch}.dmg`;
  const download = `${releases}/download/v1.10.0/${asset}`;
  const releaseFixture = join(root, "releases.mjs");
  await writeFile(releaseFixture, `
    let requests = 0;
    globalThis.fetch = async (url, options) => {
      if (url === "https://api.github.com/repos/zshnb/baton/releases/latest") {
        return requests++ === 0
          ? Response.json({ tag_name: "v1.10.0", body: "Release notes", assets: [{ name: ${JSON.stringify(asset)}, state: "uploaded" }] })
          : new Response(null, { status: 403 });
      }
      if (url === ${JSON.stringify(`${releases}/latest`)} && options.method === "HEAD" && options.redirect === "manual") {
        return Response.redirect(${JSON.stringify(releasePage)});
      }
      if (url.endsWith("/latest.json")) return new Response(null, { status: 404 });
      if (url.endsWith("/CHANGELOG.md")) return new Response("Updated Baton");
      if (url === ${JSON.stringify(download)} && options.method === "HEAD") return new Response(null, { status: 200 });
      throw new Error("Unexpected request: " + url);
    };
  `);
  async function run(check: (origin: string, prefix: string, theme: string | null) => Promise<void>) {
    const child = spawn(process.execPath, ["--import", releaseFixture, fileURLToPath(new URL("../server/desktop.ts", import.meta.url)), web], {
      env: { ...process.env, HOME: root, BATON_DATA_DIR: join(root, "data"), NVM_DIR: nvm, PATH: oldBin },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    const stdout = createInterface({ input: child.stdout });
    try {
      const [line] = await Promise.race([
        once(stdout, "line"),
        exited.then(() => { throw new Error("Desktop service exited before starting."); }),
      ]);
      const { port, secret, theme } = JSON.parse(line) as { port: number; secret: string; theme: string | null };
      assert.match(secret, /^[a-f0-9]{48}$/);
      const origin = `http://127.0.0.1:${port}`;
      await check(origin, `${origin}/${secret}`, theme);
      child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
      await assert.rejects(fetch(`${origin}/${secret}/api`));
    } finally {
      stdout.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  }

  const setTheme = (prefix: string, theme: string) => fetch(`${prefix}/api/appearance`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify({ theme }),
  });
  try {
    await run(async (origin, prefix, theme) => {
      assert.equal(theme, null);
      assert.equal((await fetch(`${origin}/api`)).status, 404);
      assert.equal((await fetch(`${origin}/wrong/api`)).status, 404);
      const checkUpdate = async (version: string) => {
        const response = await fetch(`${prefix}/api/desktop-release?version=${version}`);
        assert.equal(response.status, 200);
        return response.json();
      };
      const release = { version: "1.10.0", url: releasePage, downloadUrl: download };
      assert.deepEqual(await checkUpdate("1.9.0"), { ...release, notes: "Release notes" });
      assert.deepEqual(await checkUpdate("1.9.0"), { ...release, notes: "Updated Baton" });
      assert.equal(await checkUpdate("1.10.0"), null);
      const page = await fetch(`${prefix}/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:/);
      assert.match(page.headers.get("content-security-policy") ?? "", /img-src 'self' blob: https:/);
      assert.ok(page.headers.get("content-security-policy")?.includes(`frame-src ${prefix}/artifact-preview`));
      assert.match(await page.text(), /content="light dark" data-desktop/);
      assert.equal((await fetch(`${origin}/artifact-preview`)).status, 404);
      const runner = await fetch(`${prefix}/artifact-preview`);
      assert.equal(runner.status, 200);
      assert.equal(runner.headers.get("referrer-policy"), "no-referrer");
      assert.match(runner.headers.get("content-security-policy") ?? "", /^default-src 'none'; .*frame-src blob:; frame-ancestors 'self'$/);
      assert.match(await runner.text(), /sandbox="allow-scripts" referrerpolicy="no-referrer"/);
      const asset = await fetch(`${prefix}/assets/sample.js`);
      assert.match(asset.headers.get("content-type") ?? "", /javascript/);
      assert.equal(await asset.text(), "export {};");
      const wasm = await fetch(`${prefix}/assets/sample.wasm`);
      assert.equal(wasm.headers.get("content-type"), "application/wasm");
      assert.deepEqual(new Uint8Array(await wasm.arrayBuffer()), Uint8Array.of(0, 97, 115, 109));
      const workspace = await fetch(`${prefix}/api`);
      assert.deepEqual(await workspace.json(), { projects: [], threads: [] });
      const deepseek = await fetch(`${prefix}/api/providers/deepseek/status`);
      assert.equal((await deepseek.json()).error, "dsh exited (42)");
      assert.equal((await setTheme(origin, "dark")).status, 404);
      assert.equal((await setTheme(prefix, "auto")).status, 400);
      assert.deepEqual(await (await setTheme(prefix, "dark")).json(), { theme: "dark" });
      const store = new Store(join(root, "data"));
      const { thread } = store.openProject({ name: "Test project", path: await realpath(oldBin), branch: "main" });
      store.close();
      const reveal = (file: { path: string } | { href: string }, local = true) => fetch(`${prefix}/api/reveal-file`, {
        method: "POST", headers: { "Content-Type": "application/json", ...(local && { "X-Baton": "1" }) },
        body: JSON.stringify({ threadId: thread.id, file }),
      });
      assert.equal((await reveal({ path: "missing.txt" }, false)).status, 403);
      assert.equal((await reveal({ path: "missing.txt" })).status, 404);
      assert.equal((await reveal({ href: "https://example.com" })).status, 400);
      assert.equal((await reveal({ path: join(root, "web") })).status, 404);
    });
    await run(async (_, prefix, theme) => {
      assert.equal(theme, "dark");
      assert.match(await (await fetch(`${prefix}/`)).text(), /content="dark" data-desktop/);
      assert.deepEqual(await (await setTheme(prefix, "system")).json(), { theme: "system" });
      assert.match(await (await fetch(`${prefix}/`)).text(), /content="light dark" data-desktop/);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
