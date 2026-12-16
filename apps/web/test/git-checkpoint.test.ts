import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { changesBetween, checkpointTree, restoreCheckpoint, saveCheckpoint, scratchProject, snapshot } from "../server/git.ts";

const exec = promisify(execFile);

test("checkpoints skip large untracked files without losing tracked edits or overwriting skipped files", async (t) => {
  const { path } = await scratchProject();
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => exec("git", args, { cwd: path });
  const large = 25 * 1024 * 1024 + 1;
  const name = "model[1]*\n.bin";
  await writeFile(join(path, "tracked"), "staged");
  await git("add", "tracked");
  await truncate(join(path, "tracked"), large);
  const base = await snapshot(path);
  assert.equal(Number((await git("cat-file", "-s", base + ":tracked")).stdout), large);
  await writeFile(join(path, name), "small");
  const old = await saveCheckpoint(path, "refs/baton/test/old", await snapshot(path));
  await truncate(join(path, name), large);
  await writeFile(join(path, "model1\n.bin"), "small");
  const current = await snapshot(path);
  assert.equal((await git("ls-tree", "--name-only", "-z", current)).stdout, "model1\n.bin\0tracked\0");
  await assert.rejects(restoreCheckpoint(path, current, old));
  await restoreCheckpoint(path, current, await saveCheckpoint(path, "refs/baton/test/base", base));
  assert.equal((await stat(join(path, name))).size, large);
  assert.equal((await git("show", ":tracked")).stdout, "staged");
  assert.equal(await snapshot(path), base);
});

test("checkpoint restore preserves the actual index and ignored files", async (t) => {
  const { path } = await scratchProject();
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => exec("git", args, { cwd: path });
  await writeFile(join(path, ".gitignore"), "ignored/\n");
  await mkdir(join(path, "ignored"));
  await writeFile(join(path, "ignored", "keep"), "keep\n");
  await writeFile(join(path, "file.txt"), "staged\n");
  await git("add", "file.txt");
  const index = (await git("ls-files", "--stage")).stdout;
  const ref = await saveCheckpoint(path, "refs/baton/test/base", await snapshot(path));
  const large = Array.from({ length: 6_000 }, (_, index) => `new line ${index}\n`).join("");
  await writeFile(join(path, "file.txt"), large);
  await writeFile(join(path, "created.txt"), "new\n");
  const edited = await snapshot(path);
  await saveCheckpoint(path, "refs/baton/test/edited", edited);
  await git("gc", "--prune=now");
  const diff = await changesBetween(path, ref, "refs/baton/test/edited");
  assert.equal(diff.find(({ path }) => path === "file.txt")?.patch, "");
  assert.match((await changesBetween(path, ref, edited, "file.txt"))[0].patch, /\+new line 5999/);
  await restoreCheckpoint(path, edited, ref);
  assert.equal(await snapshot(path), await checkpointTree(path, ref));
  assert.equal(await readFile(join(path, "file.txt"), "utf8"), "staged\n");
  await assert.rejects(readFile(join(path, "created.txt")), { code: "ENOENT" });
  assert.equal(await readFile(join(path, "ignored", "keep"), "utf8"), "keep\n");
  assert.equal((await git("ls-files", "--stage")).stdout, index);
});

test("checkpoint restore refuses an ignored path that would be overwritten", async (t) => {
  const { path } = await scratchProject();
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, "collision"), "checkpoint\n");
  const ref = await saveCheckpoint(path, "refs/baton/test/target", await snapshot(path));
  await writeFile(join(path, ".gitignore"), "collision\n");
  await writeFile(join(path, "collision"), "do not overwrite\n");
  await assert.rejects(restoreCheckpoint(path, await snapshot(path), ref));
  assert.equal(await readFile(join(path, "collision"), "utf8"), "do not overwrite\n");
});


test("batched diffs keep patch text and status associated with each path", async (t) => {
  const { path } = await scratchProject();
  t.after(() => rm(path, { recursive: true, force: true }));
  const unusual = "a\tfile\nwith newline.txt";
  await writeFile(join(path, unusual), "original text\n");
  await writeFile(join(path, "deleted.txt"), "removed text\n");
  const before = await snapshot(path);

  await writeFile(join(path, unusual), "updated text\n");
  await writeFile(join(path, "binary.bin"), Buffer.from([0, 1, 2]));
  await writeFile(join(path, "new.txt"), "added text\n");
  await rm(join(path, "deleted.txt"));
  const changes = await changesBetween(path, before, await snapshot(path));
  assert.deepEqual(changes.map(({ path, status }) => [path, status]), [
    [unusual, "M"], ["binary.bin", "A"], ["deleted.txt", "D"], ["new.txt", "A"],
  ]);
  assert.match(changes[0].patch, /^\+updated text$/m);
  assert.equal(changes[1].binary, true);
  assert.equal(changes[1].patch, "");
  assert.match(changes[2].patch, /^-removed text$/m);
  assert.match(changes[3].patch, /^\+added text$/m);
});
