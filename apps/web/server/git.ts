import { execFile } from "node:child_process";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Change } from "../src/types.ts";

const exec = promisify(execFile);
const gitEnv = { ...process.env };
for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_EXTERNAL_DIFF"]) {
  delete gitEnv[key];
}

function git(cwd: string, args: string[], env = gitEnv, maxBuffer = 512 * 1024): Promise<string> {
  return exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, maxBuffer, timeout: 30_000 })
    .then(({ stdout }) => stdout);
}

export async function locateProject(input: string) {
  let path: string;
  try {
    const folder = await realpath(resolve(input));
    path = await realpath((await git(folder, ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""));
  } catch {
    throw new Error("Enter a folder inside a local Git repository.");
  }
  const branch = (await git(path, ["branch", "--show-current"])).trim() || "detached HEAD";
  return { path, name: basename(path), branch };
}

export async function scratchProject() {
  const path = await mkdtemp(join(tmpdir(), "baton-scratch-"));
  try {
    await git(path, ["init", "--quiet", "--template=", "-b", "main"]);
    return await locateProject(path);
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}

export async function snapshot(cwd: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "baton-index-"));
  const index = join(directory, "index");
  const env = { ...gitEnv, GIT_INDEX_FILE: index };
  try {
    const source = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).replace(/\n$/, "");
    try {
      await cp(source, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git(cwd, ["read-tree", "--empty"], env);
    }
    await git(cwd, ["-c", "core.splitIndex=false", "add", "-A"], env);
    return (await git(cwd, ["write-tree"], env)).trim();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function changesBetween(cwd: string, before: string, after: string): Promise<Change[]> {
  if (before === after) return [];
  const base = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const stats = (await git(cwd, [...base, "--numstat", "-z", before, after, "--"], gitEnv, 4 * 1024 * 1024)).split("\0").filter(Boolean);
  const changes: Change[] = [];
  let remaining = 400_000;
  for (const entry of stats) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Git returned an invalid numstat record.");
    const [, added, removed, path] = match;
    const binary = added === "-";
    let patch = "";
    // shortcut: cap stored patch text per turn; load large patches on demand when checkpoint refs are persisted.
    if (!binary && remaining > 0 && Number(added) + Number(removed) <= 5_000) {
      try {
        const text = await git(cwd, [...base, "--unified=3", before, after, "--", path], gitEnv, 400_000);
        if (text.length <= remaining) {
          patch = text;
          remaining -= text.length;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      }
    }
    changes.push({ path, additions: Number(added) || 0, deletions: Number(removed) || 0, binary, patch });
  }
  return changes;
}
