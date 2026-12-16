import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Change } from "../src/types.ts";

const exec = promisify(execFile);
const gitEnv = { ...process.env };
for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_EXTERNAL_DIFF"]) {
  delete gitEnv[key];
}

const gitTimeout = 30_000;

function git(cwd: string, args: string[], env = gitEnv, maxBuffer = 512 * 1024): Promise<string> {
  return exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, maxBuffer, timeout: gitTimeout })
    .then(({ stdout }) => stdout);
}

function gitBuffer(cwd: string, args: string[], maxBuffer: number): Promise<Buffer> {
  return exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: gitEnv, maxBuffer, timeout: 30_000, encoding: "buffer",
  }).then(({ stdout }) => stdout);
}

export type CheckpointFileResult =
  | { status: "ok"; data: Buffer }
  | { status: "missing" | "symlink" | "too_large" };

export async function readCheckpointFile(
  cwd: string,
  ref: string,
  relPath: string,
  maxBytes: number,
): Promise<CheckpointFileResult> {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) return { status: "missing" };
  let listing: string;
  try {
    listing = await git(cwd, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", relPath]);
  } catch {
    return { status: "missing" };
  }
  const entry = listing.split("\0").find(Boolean);
  if (!entry) return { status: "missing" };
  const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(entry);
  if (!match || match[4] !== relPath) return { status: "missing" };
  const [, mode, type, oid] = match;
  if (mode === "120000") return { status: "symlink" };
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) return { status: "missing" };
  const size = Number((await git(cwd, ["cat-file", "-s", oid])).trim());
  if (!Number.isFinite(size) || size > maxBytes) return { status: "too_large" };
  const data = await gitBuffer(cwd, ["cat-file", "blob", oid], maxBytes + 1024);
  return data.length > maxBytes ? { status: "too_large" } : { status: "ok", data };
}

export async function isIgnoredPath(cwd: string, relPath: string): Promise<boolean> {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) return false;
  try {
    await exec("git", ["-c", "core.hooksPath=/dev/null", "--literal-pathspecs", "check-ignore", "-q", "--", relPath], {
      cwd, env: gitEnv, timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function locateProject(input: string) {
  let path: string;
  try {
    const folder = await realpath(resolve(input));
    path = await realpath((await git(folder, ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""));
  } catch {
    throw new Error("Enter a folder inside a local Git repository.");
  }
  const branch = await currentBranch(path);
  return { path, name: basename(path), branch };
}

export async function currentBranch(cwd: string): Promise<string> {
  return (await git(cwd, ["branch", "--show-current"])).trim() || "detached HEAD";
}

export async function gitCheckouts(cwd: string) {
  // The reflog records the destination before any subsequent commits on the new branch.
  const log = await git(cwd, ["reflog", "show", "--grep-reflog=^checkout: moving from ",
    "--format=%H%x09%gD%x09%gs", "--date=unix", "HEAD"], gitEnv, 4 * 1024 * 1024).catch(() => "");
  return log.split("\n").flatMap((entry) => {
    const match = /^([a-f0-9]{40,64})\tHEAD@\{(\d+)\}\tcheckout: moving from (.+) to (.+)$/.exec(entry);
    if (!match || match[3] === match[4]) return [];
    const [, commit, time, from, branch] = match;
    return [{ entry, commit, time: Number(time) * 1_000, from, branch }];
  });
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

const maxUntrackedBytes = 25 * 1024 * 1024;

async function snapshotExclusions(cwd: string, env: NodeJS.ProcessEnv) {
  // Only omit untracked files. Excluding a tracked modification would silently
  // substitute its staged contents in the checkpoint.
  const output = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], env, 32 * 1024 * 1024);
  const paths = output.split("\0").filter(Boolean);
  const excluded: string[] = [];
  for (let i = 0; i < paths.length; i += 64) {
    await Promise.all(paths.slice(i, i + 64).map(async (path) => {
      try {
        const stat = await lstat(join(cwd, path));
        if (stat.isFile() && stat.size > maxUntrackedBytes) excluded.push(`:(top,exclude,literal)${path}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }));
  }
  return excluded;
}

export async function snapshot(cwd: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "baton-index-"));
  const index = join(directory, "index");
  const env = { ...gitEnv, GIT_INDEX_FILE: index };
  try {
    const source = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).replace(/\n$/, "");
    try {
      await copyFile(source, index, constants.COPYFILE_FICLONE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git(cwd, ["read-tree", "--empty"], env);
    }
    const excluded = await snapshotExclusions(cwd, env);
    const args = ["-c", "core.splitIndex=false", "add", "-A"];
    if (excluded.length) {
      // NUL-separated pathspecs support unusual filenames and avoid argv limits.
      const file = join(directory, "pathspec");
      await writeFile(file, excluded.join("\0") + "\0");
      args.push(`--pathspec-from-file=${file}`, "--pathspec-file-nul");
    }
    await git(cwd, args, env);
    return (await git(cwd, ["write-tree"], env)).trim();
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    if (failure.killed && failure.signal === "SIGTERM") {
      throw new Error(`Git exceeded the ${gitTimeout / 1000}-second checkpoint timeout. Check for large changes or add generated files to .gitignore.`, { cause: error });
    }
    throw error;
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
  const records = (await git(cwd, [...base, "--raw", "--numstat", "-z", before, after, "--", ...(file ? [file] : [])],
    gitEnv, 8 * 1024 * 1024)).split("\0");
  const statuses = new Map<string, Change["status"]>();
  let cursor = 0;
  while (records[cursor]?.startsWith(":")) {
    const status = records[cursor].at(-1);
    if (status === "A" || status === "D" || status === "M" || status === "T") {
      statuses.set(records[cursor + 1], status === "T" ? "M" : status);
    }
    cursor += 2;
  }
  const changes: Change[] = records.slice(cursor).filter(Boolean).map((entry) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("Git returned an invalid numstat record.");
    const [, added, removed, path] = match;
    const status = statuses.get(path);
    return { path, additions: Number(added) || 0, deletions: Number(removed) || 0, binary: added === "-", patch: "", status };
  });
  if (!includePatches) return changes;
  const candidates = changes.filter((change) => !change.binary &&
    (file === change.path || change.additions + change.deletions <= 5_000));
  let remaining = 400_000;
  async function loadPatches(batch: Change[]): Promise<void> {
    if (!batch.length || (!file && remaining <= 0)) return;
    let text: string;
    try {
      text = await git(cwd, [...base, "--no-color", "--submodule=short", "--unified=3", before, after, "--",
        ...batch.map(({ path }) => path)], gitEnv, file ? 8 * 1024 * 1024 : 400_000);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      if (file) throw new Error("The file patch exceeds the 8 MB preview limit.");
      if (batch.length < 2) return;
      const half = Math.ceil(batch.length / 2);
      await loadPatches(batch.slice(0, half));
      await loadPatches(batch.slice(half));
      return;
    }
    // With renames disabled both Git outputs use tree order and emit one section per path.
    const sections = text.split(/(?=^diff --git )/m);
    if (sections.length !== batch.length && batch.length > 1) {
      for (const change of batch) await loadPatches([change]);
      return;
    }
    for (const [index, change] of batch.entries()) {
      const patch = sections[index];
      if (patch && (file || patch.length <= remaining)) {
        change.patch = patch;
        remaining -= patch.length;
      }
    }
  }
  let batch: Change[] = [];
  let argumentBytes = 0;
  for (const change of candidates) {
    const bytes = Buffer.byteLength(change.path) + 8;
    if (argumentBytes + bytes > 64_000) {
      await loadPatches(batch);
      batch = [];
      argumentBytes = 0;
    }
    batch.push(change);
    argumentBytes += bytes;
  }
  await loadPatches(batch);
  return changes;
}

export async function readPatchPage(cwd: string, before: string, after: string, files: string[], offset: number, limit: number, signal: AbortSignal) {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--no-color", "--submodule=short", "--unified=3", before, after, "--", ...files], {
    cwd, env: gitEnv, stdio: ["ignore", "pipe", "ignore"], signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const read = async () => {
    let patch = "";
    let length = 0;
    for await (const text of child.stdout.setEncoding("utf8") as AsyncIterable<string>) {
      const start = Math.max(0, offset - length);
      const end = offset + limit - length;
      if (end > start) patch += text.slice(start, end);
      length += text.length;
    }
    return { patch, length };
  };
  const [code, result] = await Promise.all([exit, read()]);
  if (code !== 0) throw new Error("Could not read the historical Git patch.");
  return result;
}
