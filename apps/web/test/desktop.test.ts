import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the desktop service gates assets and API behind its startup path and exits with the parent pipe", { timeout: 8_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "baton-desktop-test-"));
  const web = join(root, "web");
  await mkdir(join(web, "assets"), { recursive: true });
  await writeFile(join(web, "index.html"), "<title>Baton</title>");
  await writeFile(join(web, "assets", "sample.js"), "export {};");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server/desktop.ts", import.meta.url)), web], {
    env: { ...process.env, BATON_DATA_DIR: join(root, "data") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const stdout = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(stdout, "line"),
      exited.then(() => { throw new Error("Desktop service exited before starting."); }),
    ]);
    const { port, secret } = JSON.parse(line) as { port: number; secret: string };
    assert.match(secret, /^[a-f0-9]{48}$/);
    const origin = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${origin}/api`)).status, 404);
    assert.equal((await fetch(`${origin}/wrong/api`)).status, 404);
    const page = await fetch(`${origin}/${secret}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal(await page.text(), "<title>Baton</title>");
    const asset = await fetch(`${origin}/${secret}/assets/sample.js`);
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    assert.equal(await asset.text(), "export {};");
    const workspace = await fetch(`${origin}/${secret}/api`);
    assert.deepEqual(await workspace.json(), { projects: [], threads: [] });
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(fetch(`${origin}/${secret}/api`));
  } finally {
    stdout.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
