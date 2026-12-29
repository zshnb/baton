import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApi } from "../server/api.ts";
import { SkillManager, SkillManagerError } from "../server/skill-manager.ts";
import type { SkillsManageResponse } from "../src/types.ts";

async function writeSkill(root: string, dirName: string, name = dirName, description = `Description for ${name}`) {
  const dir = join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nInstructions.\n`);
  return dir;
}

test("SkillManager manages shared ~/.agents/skills with auto-load for Codex/Pi and symlinks for others", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-skill-mgr-"));
  const home = join(root, "home");
  const batonDir = join(root, "baton");
  const project = join(root, "project");
  const externalRepo = join(root, "external-skills");
  t.after(() => rm(root, { recursive: true, force: true }));

  const defaultShared = join(home, ".agents/skills");
  await writeSkill(defaultShared, "alpha", "alpha", "Shared alpha");
  const linkedSource = await writeSkill(externalRepo, "beta", "beta", "External symlinked beta");
  await symlink(linkedSource, join(defaultShared, "beta"), "dir");

  // Existing independent copy in Antigravity + provider-only skill in Claude + project shadow for alpha.
  await writeSkill(join(batonDir, "provider-data/antigravity/config/skills"), "alpha", "alpha", "Old copy");
  const claudeOnly = await writeSkill(join(batonDir, "provider-data/claude/skills"), "claude-only", "claude-only", "Only in claude");
  await writeSkill(join(project, ".agents/skills"), "alpha", "alpha", "Project override");

  let customShared: string | null = null;
  const manager = new SkillManager(batonDir, () => customShared, { home });

  const initial = await manager.list(project);
  assert.equal(initial.sharedDir, defaultShared);
  assert.deepEqual(initial.autoProviders, ["codex", "pi"]);
  assert.deepEqual(initial.skills.map((s) => s.dirName), ["alpha", "beta"]);

  const alpha = initial.skills.find((s) => s.dirName === "alpha")!;
  assert.equal(alpha.providers.codex, "auto");
  assert.equal(alpha.providers.pi, "auto");
  assert.equal(alpha.providers.antigravity, "copied");
  assert.equal(alpha.providers.claude, "off");
  assert.equal(alpha.providers.deepseek, "off");
  assert.ok(alpha.shadowedBy.some((s) => s.scope === "project" && s.provider === "codex"));
  assert.ok(alpha.shadowedBy.some((s) => s.scope === "provider" && s.provider === "antigravity"));

  const beta = initial.skills.find((s) => s.dirName === "beta")!;
  assert.equal(beta.symlinkTarget, linkedSource);

  // Refuses toggling auto-loaded providers when using ~/.agents/skills.
  await assert.rejects(() => manager.toggle("alpha", "codex", false), (err: unknown) => err instanceof SkillManagerError && err.status === 400);
  // Refuses overwriting an independent copy unless replaceCopy is explicitly true.
  await assert.rejects(() => manager.toggle("alpha", "antigravity", true, false), (err: unknown) => err instanceof SkillManagerError && err.status === 409);

  // Toggling on creates a symlink; replacing copy turns the independent folder into a symlink.
  await manager.toggle("alpha", "claude", true);
  assert.ok((await lstat(join(batonDir, "provider-data/claude/skills/alpha"))).isSymbolicLink());
  await manager.toggle("alpha", "antigravity", true, true);
  assert.ok((await lstat(join(batonDir, "provider-data/antigravity/config/skills/alpha"))).isSymbolicLink());

  // Bulk sync links missing skills for DeepSeek.
  const synced = await manager.syncProvider("deepseek", "link-missing");
  assert.deepEqual(synced, { linked: 2, replaced: 0, skipped: 0 });

  // Adopt provider-only skill into shared directory and replace original with a symlink.
  await manager.adoptSkill(claudeOnly, "claude");
  assert.ok((await lstat(join(defaultShared, "claude-only"))).isDirectory());
  assert.ok((await lstat(claudeOnly)).isSymbolicLink());

  // Import a local skill via symlink and auto-link to claude.
  const gammaSource = await writeSkill(externalRepo, "gamma", "gamma", "Imported gamma");
  const imported = await manager.importSkill(gammaSource, "link", ["claude"]);
  assert.deepEqual(imported, { dirName: "gamma", name: "gamma" });
  assert.ok((await lstat(join(defaultShared, "gamma"))).isSymbolicLink());
  assert.ok((await lstat(join(batonDir, "provider-data/claude/skills/gamma"))).isSymbolicLink());

  // Deleting a symlinked shared skill removes the shared & provider symlinks WITHOUT deleting external source!
  await manager.deleteSkill("gamma");
  assert.equal(await lstat(join(defaultShared, "gamma")).catch(() => null), null);
  assert.equal(await lstat(join(batonDir, "provider-data/claude/skills/gamma")).catch(() => null), null);
  assert.ok(await readFile(join(gammaSource, "SKILL.md"), "utf8"));

  // Preview reads valid SKILL.md and rejects paths outside skill roots.
  const preview = await manager.readPreview(join(defaultShared, "beta/SKILL.md"), project);
  assert.match(preview.content, /External symlinked beta/);
  await assert.rejects(() => manager.readPreview(join(root, "outside.md"), project), (err: unknown) => err instanceof SkillManagerError && (err.status === 403 || err.status === 404));

  // Switching to a custom shared directory turns Codex & Pi into symlink-managed toggles too.
  customShared = join(root, "custom-shared");
  await writeSkill(customShared, "delta", "delta", "Custom delta");
  const customList = await manager.list();
  assert.deepEqual(customList.autoProviders, []);
  await manager.toggle("delta", "codex", true);
  const codexLink = join(batonDir, "provider-data/codex/skills/delta");
  assert.ok((await lstat(codexLink)).isSymbolicLink());
  assert.equal(await readlink(codexLink), join(customShared, "delta"));
});

test("skills management HTTP API enforces localRequest and persists sharedDir", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "baton-skill-api-"));
  const customShared = join(dir, "shared-skills");
  await writeSkill(customShared, "hello", "hello", "Hello skill");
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

  // Rejects missing X-Baton header.
  assert.equal((await fetch(`${base}/skills/manage`)).status, 403);

  const post = (path: string, payload: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-baton": "1" }, body: JSON.stringify(payload),
  });
  assert.equal((await post("/skills/settings", { sharedDir: customShared })).status, 200);
  const listed = await (await fetch(`${base}/skills/manage`, { headers: { "x-baton": "1" } })).json() as SkillsManageResponse;
  assert.equal(listed.sharedDir, customShared);
  assert.equal(listed.skills.length, 1);
  assert.equal(listed.skills[0].name, "hello");

  assert.equal((await post("/skills/toggle", { dirName: "hello", provider: "antigravity", enabled: true })).status, 200);
  assert.equal((await post("/skills/toggle", { dirName: "../escape", provider: "antigravity", enabled: true })).status, 400);
});
