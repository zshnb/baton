import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the desktop service gates requests, persists appearance across launches and exits with the parent pipe", { timeout: 8_000 }, async () => {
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
  async function run(check: (origin: string, prefix: string, theme: string | null) => Promise<void>) {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../server/desktop.ts", import.meta.url)), web], {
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
      const page = await fetch(`${prefix}/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:/);
      assert.match(await page.text(), /content="light dark" data-desktop/);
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
