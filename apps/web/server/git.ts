import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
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

export async function listProjectFiles(cwd: string): Promise<string[]> {
  const files = await git(cwd, ["ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-t", "-z"],
    gitEnv, 32 * 1024 * 1024);
  const removed = new Set<string>();
  const candidates: string[] = [];
  for (const entry of files.split("\0")) {
    const path = entry.slice(2);
    // Git reports deleted tracked paths with both H (cached) and R (removed).
    if (entry.startsWith("R ")) removed.add(path);
    else if (path && !path.endsWith("/")) candidates.push(path);
  }
  return candidates.filter((path) => !removed.has(path));
}

export async function scratchProject(directory?: string) {
  if (directory) await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = await mkdtemp(join(directory ?? tmpdir(), directory ? "thread-" : "baton-scratch-"));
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

export async function saveCheckpoint(cwd: string, ref: string, tree: string): Promise<string> {
  await git(cwd, ["update-ref", ref, tree]);
  return ref;
}

export function saveSafetyCheckpoint(cwd: string, tree: string): Promise<string> {
  return saveCheckpoint(cwd, `refs/baton/safety/${Date.now()}-${randomUUID()}`, tree);
}

export async function deleteCheckpoints(cwd: string, refs: ReadonlySet<string>): Promise<void> {
  for (const ref of refs) await git(cwd, ["update-ref", "-d", ref]);
}

export async function deleteThreadCheckpoints(cwd: string, threadId: string): Promise<void> {
  const refs = await git(cwd, ["for-each-ref", "--format=%(refname)", `refs/baton/checkpoints/${threadId}/`], gitEnv, 4 * 1024 * 1024);
  await deleteCheckpoints(cwd, new Set(refs.split("\n").filter(Boolean)));
}

export async function checkpointTree(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", `${ref}^{tree}`])).trim();
}

export async function restoreCheckpoint(cwd: string, from: string, target: string): Promise<void> {
  if (!/^[a-f0-9]{40,64}$/.test(from)) throw new Error("Invalid source checkpoint tree.");
  const tree = await checkpointTree(cwd, target);
  if (from === tree) return;
  const directory = await mkdtemp(join(tmpdir(), "baton-restore-"));
  const env = { ...gitEnv, GIT_INDEX_FILE: join(directory, "index") };
  try {
    // The two-tree merge checks the worktree before overwriting and leaves the user's index alone.
    await git(cwd, ["read-tree", from], env);
    await git(cwd, ["update-index", "--refresh"], env);
    const added = (await git(cwd, ["diff", "--no-renames", "--name-only", "--diff-filter=A", "-z", from, tree, "--"], env, 4 * 1024 * 1024))
      .split("\0").filter(Boolean);
    if (added.length) {
      // Git allows ignored files to be overwritten by read-tree, so check collisions explicitly.
      const ignored = (await git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], env, 4 * 1024 * 1024))
        .split("\0").filter(Boolean).map((path) => path.replace(/\/$/, "").toLowerCase());
      const blocked = added.find((name) => {
        const path = name.toLowerCase();
        return ignored.some((entry) => path === entry || path.startsWith(entry + "/") || entry.startsWith(path + "/"));
      });
      if (blocked) throw new Error(`Checkpoint would overwrite an ignored path at ${blocked}. Move it before switching branches.`);
    }
    await git(cwd, ["read-tree", "-m", "-u", from, tree], env);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function changesBetween(cwd: string, before: string, after: string, file?: string, includePatches = true): Promise<Change[]> {
  if (before === after) return [];
  const base = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const stats = (await git(cwd, [...base, "--numstat", "-z", before, after, "--", ...(file ? [file] : [])], gitEnv, 4 * 1024 * 1024)).split("\0").filter(Boolean);
  const changes: Change[] = [];
  let remaining = 400_000;
  for (const entry of stats) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Git returned an invalid numstat record.");
    const [, added, removed, path] = match;
    const binary = added === "-";
    let patch = "";
    if (includePatches && !binary && (file === path || (remaining > 0 && Number(added) + Number(removed) <= 5_000))) {
      try {
        const text = await git(cwd, [...base, "--unified=3", before, after, "--", path], gitEnv, file ? 8 * 1024 * 1024 : 400_000);
        if (file || text.length <= remaining) {
          patch = text;
          remaining -= text.length;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
        if (file) throw new Error("The file patch exceeds the 8 MB preview limit.");
      }
    }
    changes.push({ path, additions: Number(added) || 0, deletions: Number(removed) || 0, binary, patch });
  }
  return changes;
}
