import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { HarnessDriver, HarnessSession } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { SkillSearch } from "../server/skills.ts";
import { activeSkillMention, extractSkillMentions, insertSkillMention } from "../src/mentions.ts";
import type { Opened, Provider, Skill, StreamMessage, Thread } from "../src/types.ts";

async function writeSkill(root: string, folder: string, header: string) {
  const path = join(root, folder, "SKILL.md");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `---\n${header}\n---\nSkill instructions\n`);
  return path;
}

test("completes dollar references at the caret and extracts the same skill names for sending", () => {
  const draft = "@codex 请用 ($rev-old) 检查";
  const mention = activeSkillMention(draft, draft.indexOf("-old"));
  assert.deepEqual(mention, { start: 11, end: 19, query: "rev" });
  assert.deepEqual(insertSkillMention(draft, mention!, "review"), { draft: "@codex 请用 ($review) 检查", cursor: 18 });
  assert.deepEqual(insertSkillMention("$", activeSkillMention("$", 1)!, "review"), { draft: "$review ", cursor: 8 });
  assert.deepEqual(insertSkillMention("$review work", activeSkillMention("$review work", 7)!, "review"),
    { draft: "$review work", cursor: 8 });
  assert.deepEqual(extractSkillMentions("选择 ($review), $review.\n$3d-model $release.v2 $100.50 foo$bar"), ["review", "3d-model", "release.v2"]);
  for (const text of ["$100", "$100.50", "foo$bar", "path/$review", "$$review"]) {
    assert.equal(activeSkillMention(text, text.length), undefined);
  }
});

test("scans provider-specific roots with symlinks, scope precedence, frontmatter and cache invalidation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-skill-search-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  const storage = join(directory, "data");
  const project = join(directory, "project");
  const projectSkills = join(project, ".agents/skills");
  const native = join(home, ".codex/skills");
  const configured = join(home, "custom-codex");
  const selected = await writeSkill(projectSkills, "group/review", 'name: "review"\ndescription: >-\n  Verify changes\n  and assumptions.');
  await writeSkill(native, "review", "name: review\ndescription: Lower precedence");
  await writeSkill(native, "review-code", "name: review-code\nshort_description: Scan code");
  await writeSkill(native, "pre-review", "name: pre-review");
  await writeSkill(native, "check", "description: A review of changes");
  await writeSkill(native, "rvevie-w", "description: Fuzzy match");
  await writeSkill(native, ".hidden/hidden", "name: hidden");
  await writeSkill(native, "node_modules/ignored", "name: ignored");
  const installed = await writeSkill(join(configured, "skills"), "custom", "name: custom");
  await writeSkill(join(storage, "provider-data/codex/skills/.system"), "system-skill", "name: system-skill");
  await writeSkill(join(home, ".claude/skills"), "claude-only", "name: claude-only");
  await writeSkill(join(home, ".gemini/config/skills"), "agy-only", "name: agy-only");
  await writeSkill(join(home, ".dsh/skills"), "dsh-only", "name: dsh-only");
  await writeSkill(join(home, ".pi/agent/skills"), "pi-only", "name: pi-only");
  await writeSkill(join(project, ".pi/skills"), "pi-project", "name: pi-project");
  await writeSkill(join(home, ".agents/skills"), "shared", "name: shared");
  await symlink(dirname(selected), join(projectSkills, "linked"), "dir");
  await symlink(projectSkills, join(projectSkills, "loop"), "dir");
  const search = new SkillSearch(storage, { home, env: { CODEX_HOME: configured } });
  assert.deepEqual((await search.search("codex", project, "review")).map(({ name }) => name),
    ["review", "review-code", "pre-review", "check", "rvevie-w"]);
  const [review, custom] = await search.resolve("codex", project, "$review $REVIEW $custom $unknown");
  assert.deepEqual(review, { name: "review", scope: "project", description: "Verify changes and assumptions.", path: selected });
  assert.equal(custom.path, installed);
  assert.equal((await search.search("codex", project, "scan code"))[0]?.name, "review-code");
  assert.equal((await search.search("codex", project, "system-skill"))[0]?.scope, "system");
  assert.deepEqual(await search.search("codex", project, "hidden"), []);
  for (const [provider, name] of [["claude", "claude-only"], ["antigravity", "agy-only"], ["deepseek", "dsh-only"], ["pi", "pi-only"]] as const) {
    assert.equal((await search.search(provider, undefined, name))[0]?.scope, "native");
    assert.equal((await search.search(provider, undefined, "shared"))[0]?.scope, "user");
    assert.deepEqual(await search.search(provider, undefined, "review-code"), []);
  }
  assert.equal((await search.search("pi", project, "pi-project"))[0]?.scope, "project");
  await writeSkill(projectSkills, "new", "name: newly-added");
  assert.deepEqual(await search.search("codex", project, "newly-added"), []);
  search.invalidate(project);
  assert.equal((await search.search("codex", project, "newly-added"))[0]?.name, "newly-added");
});

test("serves skills to the local app, then resolves requests server-side and preserves recorded messages", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-skill-api-"));
  const inputs = new Map<Provider, Parameters<HarnessSession["startTurn"]>[0]>();
  function driver(kind: Provider): HarnessDriver {
    return {
      kind,
      async probe() { return { available: true, signedIn: true, models: [] }; },
      async openSession() {
        return {
          nativeSessionId: randomUUID(),
          async setModel() {},
          async *startTurn(input) {
            inputs.set(kind, input);
            yield { kind: "done", status: "completed" };
          },
          respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() {},
        };
      },
    };
  }
  const service = createApi({ directory, drivers: {
    codex: driver("codex"), claude: driver("claude"), antigravity: driver("antigravity"), deepseek: driver("deepseek"), pi: driver("pi"),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api`;
  const local = { "X-Baton": "1" };
  const post = (path: string, body: unknown) => fetch(url + path, {
    method: "POST", headers: { ...local, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  t.after(async () => {
    await service.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const { project, thread } = await (await post("/scratch", {})).json() as Opened;
  t.after(() => rm(project.path, { recursive: true, force: true }));
  const name = "baton-test-" + randomUUID();
  const skill = await writeSkill(join(project.path, ".agents/skills"), name, `name: ${name}`);
  const legacyName = name + "-legacy";
  const legacySkill = await writeSkill(join(project.path, ".codex/skills"), legacyName, `name: ${legacyName}`);
  const endpoint = url + `/skills?provider=codex&projectId=${project.id}&q=${name}`;
  assert.equal((await fetch(endpoint)).status, 403);
  assert.equal((await fetch(endpoint, { headers: { ...local, Origin: "http://example.test" } })).status, 403);
  assert.equal((await fetch(url + "/skills?provider=invalid", { headers: local })).status, 400);
  assert.equal((await fetch(url + "/skills?provider=claude&projectId=" + randomUUID(), { headers: local })).status, 404);
  const listed = await (await fetch(endpoint, { headers: local })).json() as Skill[];
  assert.deepEqual(listed[0], { name, description: "", scope: "project", path: skill });

  const standalone = await (await post("/threads", {})).json() as Thread;
  const claudeSkill = await writeSkill(join(directory, "provider-data/claude/skills"), name, `name: ${name}`);
  const global = await fetch(url + `/skills?provider=claude&q=${name}`, { headers: local });
  assert.equal(global.status, 200);
  assert.deepEqual((await global.json() as Skill[]).map(({ path }) => path), [claudeSkill]);

  for (const [provider, threadId] of [["codex", thread.id], ["claude", standalone.id]] as const) {
    const prompt = provider === "codex" ? `Use $${name} and $${legacyName}.` : `Use $${name} and $missing.`;
    const result = await post("/turns", {
      threadId, provider, modelLabel: "Test", prompt, skills: [{ name, path: "/untrusted/SKILL.md" }],
    });
    assert.equal(result.status, 200);
    const events = (await result.text()).trim().split("\n").map((line) => JSON.parse(line) as StreamMessage);
    const finished = events.find((event) => event.type === "finished");
    assert.ok(finished?.type === "finished");
    assert.equal(finished.turn.status, "completed", finished.turn.error ?? undefined);
    assert.equal(finished.turn.prompt, prompt);
    const input = inputs.get(provider);
    assert.ok(input);
    if (provider === "codex") {
      assert.deepEqual(input.skills, [{ name, path: skill }, { name: legacyName, path: legacySkill }]);
      assert.ok(input.prompt.startsWith(prompt + "\n\n"));
      assert.ok(input.prompt.includes(JSON.stringify(legacySkill)));
      assert.ok(!input.prompt.includes(JSON.stringify(skill)));
    } else {
      assert.equal(input.skills, undefined);
      assert.ok(input.prompt.startsWith(prompt + "\n\n"));
      assert.ok(input.prompt.includes(JSON.stringify(claudeSkill)));
      assert.ok(!input.prompt.includes("/untrusted"));
    }
  }
});
