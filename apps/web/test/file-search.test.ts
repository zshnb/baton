import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { indexFiles, matchFiles, ProjectFileSearch } from "../server/file-search.ts";
import { activeFileMention, insertFileMention, isProviderMentionAtCursor, replaceProviderMention, routePrompt } from "../src/mentions.ts";

test("ranks file and path matches and limits results deterministically", () => {
  const files = indexFiles([
    "lib/app/config.ts", "src/App.tsx", "src/App.test.tsx", "test/MyApp.tsx", "src/Composer.tsx",
    "src/Composer.tsx", "docs/Cafe\u0301.md", "docs/说明.md",
  ]);
  assert.deepEqual(matchFiles(files, "APP", 3), ["src/App.tsx", "src/App.test.tsx", "test/MyApp.tsx"]);
  assert.deepEqual(matchFiles(files, "./src/cmp"), ["src/Composer.tsx"]);
  assert.deepEqual(matchFiles(files, "café"), ["docs/Cafe\u0301.md"]);
  assert.deepEqual(matchFiles(files, "说明"), ["docs/说明.md"]);
});

test("lists tracked and visible untracked files and filters missing files and external symlinks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-file-search-"));
  try {
    const root = join(await realpath(directory), "repo");
    await mkdir(root);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "--quiet", "--template=", "-b", "main");
    await writeFile(join(root, ".gitignore"), "ignored-guide.md\n");
    for (const name of ["tracked-guide.md", "deleted-guide.md", "guide with spaces.md", "ignored-guide.md"]) {
      await writeFile(join(root, name), "");
    }
    await writeFile(join(directory, "external.md"), "");
    await symlink(join(directory, "external.md"), join(root, "linked-guide.md"));
    git("add", "tracked-guide.md", "deleted-guide.md", "linked-guide.md");
    await rm(join(root, "deleted-guide.md"));

    const search = new ProjectFileSearch();
    const [all, spaces] = await Promise.all([search.search(root, "guide"), search.search(root, "guide with")]);
    assert.deepEqual(all, ["guide with spaces.md", "tracked-guide.md"]);
    assert.deepEqual(spaces, ["guide with spaces.md"]);
    await writeFile(join(root, "new-guide.md"), "");
    search.invalidate(root);
    assert.deepEqual(await search.search(root, "new-guide"), ["new-guide.md"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("replaces only the mention at the caret and keeps provider routing distinct", () => {
  const draft = "Please check (@compx) tomorrow";
  const mention = activeFileMention(draft, draft.indexOf("x"));
  assert.ok(mention);
  assert.equal(mention.query, "comp");
  const result = insertFileMention(draft, mention, "src/Composer.tsx");
  assert.equal(result.draft, "Please check (@src/Composer.tsx) tomorrow");
  assert.equal(result.draft[result.cursor], ")");

  const quoted = 'Review @"guide with" next';
  const spaced = activeFileMention(quoted, quoted.lastIndexOf('"'));
  assert.ok(spaced);
  assert.equal(spaced.query, "guide with");
  assert.equal(insertFileMention(quoted, spaced, "docs/Guide with spaces.md").draft, 'Review @"docs/Guide with spaces.md" next');
  assert.equal(activeFileMention("me@example", 10), undefined);
  assert.equal(activeFileMention(" @codex", 7), undefined);
  assert.deepEqual(routePrompt("@agy Review @src/Composer.tsx"), { provider: "antigravity", prompt: "Review @src/Composer.tsx" });
  assert.deepEqual(routePrompt("@pi Inspect @src/App.tsx"), { provider: "pi", prompt: "Inspect @src/App.tsx" });
  assert.equal(routePrompt(insertFileMention("@", { start: 0, end: 1, query: "" }, "codex").draft).provider, undefined);
  assert.equal(isProviderMentionAtCursor(" @claude ", 9), true);
  assert.equal(isProviderMentionAtCursor("@pi ", 4), true);
  assert.equal(isProviderMentionAtCursor("@agy check this", 5), true);
  assert.equal(isProviderMentionAtCursor("@agy check this", 6), false);
  assert.equal(isProviderMentionAtCursor("@codex.md", 6), false);
  assert.equal(isProviderMentionAtCursor("Ask @codex", 10), false);
  assert.equal(replaceProviderMention("  @Codex\nReview @notes.md", "antigravity"), "  @agy\nReview @notes.md");
  assert.equal(replaceProviderMention("@codex review", "pi"), "@pi review");
  assert.equal(replaceProviderMention("@codex.md", "antigravity"), "@codex.md");
});
