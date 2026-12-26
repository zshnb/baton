import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NativeSessionActiveWriterError, NativeSessionReferencedError } from "@baton/harness";
import type { HarnessDriver, HarnessSession, HistoryMcpConfig } from "@baton/harness";
import { historyRequest } from "./history-client.ts";
import { createApi } from "../server/api.ts";
import { checkpointTree, changesBetween, gitCheckouts, snapshot } from "../server/git.ts";
import { providerProfile } from "../server/providers.ts";
import { Store } from "../server/store.ts";
import type { Change, Opened, Provider, StreamMessage, ThreadView, VariantDiff, WorkspaceChange } from "../src/types.ts";

test("M3 reruns at the original base, previews without writing, and applies the selected branch tip", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-turn-tree-"));
  const forks: { source: string; turn: string }[] = [];
  const forkSources = new Map<string, string>();
  const externallyOpen = new Set<string>();
  const starts: { id: string; prompt: string; before: string; context?: string; history?: string[] }[] = [];
  const closed = new Set<string>();
  const deleted: string[] = [];
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  function session(cwd: string, id: string = randomUUID(), mcp?: HistoryMcpConfig): HarnessSession {
    return {
      nativeSessionId: id,
      async setModel() {},
      async *startTurn({ prompt, handoffNotice }) {
        const file = join(cwd, "workspace.txt");
        const before = await readFile(file, "utf8").catch(() => "");
        let history: string[] | undefined;
        if (mcp && prompt === "Follow up") {
          const result = await historyRequest(mcp, "tools/call", {
            name: "get_turns", arguments: { fields: ["prompt"] },
          });
          history = JSON.parse(result.content[0].text).turns.map(({ prompt }: { prompt: string }) => prompt);
        }
        starts.push({ id, prompt, before, context: handoffNotice, history });
        if (prompt === "Hold") { held.resolve(); await release.promise; }
        await writeFile(file, before + prompt + "\n");
        if (prompt === "Fail") throw new Error("Fixture failed.");
        yield { kind: "assistant_text", text: "Reply to " + prompt };
        yield { kind: "done", status: "completed", nativeTurnId: "native-" + prompt };
      },
      respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() { closed.add(id); },
    };
  }
  const driver = (kind: Provider): HarnessDriver => ({
    kind, async probe() { return { available: true, signedIn: true, models: [] }; },
    async openSession(cwd, id, _mode, options) {
      await historyRequest(options!.historyMcp!, "tools/list");
      return session(cwd, id, options?.historyMcp);
    },
    async forkSession(cwd, source, turn, _mode, options) {
      assert.ok(closed.has(source), "Baton must close its warm source session before forking");
      forks.push({ source, turn });
      await historyRequest(options!.historyMcp!, "tools/list");
      const fork = session(cwd, undefined, options?.historyMcp);
      forkSources.set(fork.nativeSessionId, source);
      return fork;
    },
    async deleteNativeSession(_cwd, id) {
      if (externallyOpen.has(id)) throw new NativeSessionActiveWriterError("Codex still has this thread open");
      if ([...forkSources.values()].includes(id)) throw new NativeSessionReferencedError("Forked history still references it");
      deleted.push(id);
      forkSources.delete(id);
    },
  });
  const service = createApi({ directory, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"), pi: driver("pi"),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    release.resolve();
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, body: unknown = {}) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(body),
  });
  const { thread, project } = await (await post("/scratch")).json() as Opened;
  t.after(() => rm(project.path, { recursive: true, force: true }));
  const file = join(project.path, "workspace.txt");
  const contents = () => readFile(file, "utf8");
  const view = async () => await (await fetch(`${url}/threads/${thread.id}`)).json() as ThreadView;
  async function run(prompt: string, provider: Provider = "codex", rerunOfTurnId?: string) {
    const response = await post("/turns", { threadId: thread.id, provider, modelLabel: provider, prompt, rerunOfTurnId });
    const data = await response.text();
    assert.equal(response.status, 200, data);
    const messages = data.trimEnd().split("\n").map((row) => JSON.parse(row) as StreamMessage);
    const end = messages.at(-1);
    assert.ok(end?.type === "finished", data);
    return { ...end, history: messages.find((event) => event.type === "history")?.turns };
  }
  const prefix = await run("Prefix");
  const original = await run("Original");
  const tip = await run("Original child");
  await writeFile(file, "uncommitted user work\n");
  const variant = await run("Variant", "antigravity", original.turn.id);
  assert.ok(closed.has(starts[0].id), "rerun must close the previous branch's warm session");
  assert.equal(starts.at(-1)?.before, "Prefix\n");
  assert.deepEqual(variant.view?.turns.map(({ prompt }) => prompt), ["Prefix", "Variant"]);
  assert.equal(variant.view?.turns[1].variants?.length, 2);
  assert.ok(variant.view?.backupRef);
  const saved = variant.view.backupRef;
  assert.match(saved, /^refs\/baton\/safety\//);
  const savedDiff = await changesBetween(project.path, variant.turn.afterCheckpoint!, saved);
  assert.match(savedDiff[0].patch, /uncommitted user work/);
  const followup = await run("Follow up");
  assert.deepEqual(forks, [{ source: starts[0].id, turn: "native-Prefix" }]);
  assert.match(starts.at(-1)?.context ?? "", /Since your turn #1.*\(#2\)/);
  assert.doesNotMatch(starts.at(-1)?.context ?? "", /Variant|Original/);
  assert.deepEqual(starts.at(-1)?.history, ["Prefix", "Variant"]);
  const beforePreview = await contents();
  const preview = await (await fetch(`${url}/turns/${original.turn.id}/branch`)).json() as ThreadView;
  assert.equal(preview.turns.at(-1)?.id, tip.turn.id);
  assert.equal(preview.activeLeafTurnId, followup.turn.id);
  assert.equal(await contents(), beforePreview);
  const cumulative = async (query = "") => {
    const response = await fetch(`${url}/diff?threadId=${thread.id}${query}`);
    assert.equal(response.status, 200);
    return await response.json() as Change[];
  };
  const activeChanges = await cumulative();
  assert.match(activeChanges[0].patch, /\+Prefix[\s\S]*\+Variant[\s\S]*\+Follow up/);
  const branchQuery = `&leafId=${tip.turn.id}`;
  const previewChanges = await cumulative(branchQuery);
  assert.match(previewChanges[0].patch, /\+Original child/);
  assert.doesNotMatch(previewChanges[0].patch, /\+Variant/);
  assert.deepEqual(await cumulative(branchQuery + "&file=workspace.txt"), previewChanges);
  assert.deepEqual(await cumulative("&statsOnly=1"), activeChanges.map((change) => ({ ...change, patch: "" })));
  const other = await (await post("/threads", { projectId: project.id })).json() as Opened["thread"];
  assert.equal((await fetch(`${url}/diff?threadId=${other.id}&leafId=${tip.turn.id}`)).status, 404);
  const diff = await (await fetch(`${url}/diff?left=${original.turn.id}&right=${variant.turn.id}`)).json() as VariantDiff;
  assert.equal(diff.applied, "right");
  assert.match(diff.divergence[0].patch, /-Original[\s\S]*\+Variant/);
  const holding = run("Hold");
  await held.promise;
  try {
    assert.equal((await post(`/turns/${original.turn.id}/apply`)).status, 409);
    assert.equal(await contents(), beforePreview);
  } finally { release.resolve(); }
  const heldTurn = await holding;
  const branchDisk = await contents();
  const failed = await run("Fail", "antigravity", original.turn.id);
  assert.equal(failed.turn.status, "failed");
  assert.equal((await view()).activeLeafTurnId, heldTurn.turn.id);
  assert.equal(await contents(), branchDisk);
  const rejected = await post(`/turns/${failed.turn.id}/apply`);
  assert.equal(rejected.status, 409);
  const apply = await post(`/turns/${original.turn.id}/apply`);
  assert.equal(apply.status, 200);
  assert.equal(await contents(), "Prefix\nOriginal\nOriginal child\n");
  assert.equal((await view()).activeLeafTurnId, tip.turn.id);
  const followupSession = starts.find(({ prompt }) => prompt === "Follow up")!.id;
  const survivingFork = randomUUID();
  forkSources.set(survivingFork, followupSession);
  const drop = await post(`/turns/${variant.turn.id}/delete-variant`);
  assert.equal(drop.status, 200);
  assert.equal((await drop.json() as ThreadView).retainedCodexHistory, true);
  assert.ok(!deleted.includes(followupSession));
  forkSources.delete(survivingFork);
  assert.equal(await contents(), "Prefix\nOriginal\nOriginal child\n");
  assert.ok(deleted.includes(starts.find(({ prompt }) => prompt === "Variant")!.id));
  await assert.rejects(checkpointTree(project.path, variant.turn.afterCheckpoint!));
  const rollback = await post(`/turns/${original.turn.id}/rollback`);
  assert.equal(rollback.status, 200);
  assert.equal((await view()).activeLeafTurnId, prefix.turn.id);
  assert.equal(await contents(), "Prefix\n");
  assert.ok(!deleted.includes(starts[0].id), "the surviving native prefix must not be deleted");
  const resumed = await run("After rollback");
  assert.notEqual(starts.at(-1)?.id, starts[0].id);
  assert.equal(resumed.turn.parentId, prefix.turn.id);
  assert.deepEqual(forks.at(-1), { source: starts[0].id, turn: "native-Prefix" });
  assert.equal(forks.length, 2, "continuing the initial branch after rollback must fork again");
  assert.doesNotMatch(starts.at(-1)?.context ?? "", /Prefix|Original/);

  const reopened = new Store(directory);
  reopened.setRecovery(project.id, resumed.turn.afterCheckpoint!);
  reopened.close();
  await writeFile(file, "an edit left after an interrupted workspace switch\n");
  const recovered = await run("Recovered");
  assert.equal(starts.at(-1)?.before, "Prefix\nAfter rollback\n");
  assert.ok(recovered.view?.backupRef);
  const recoveryDiff = await changesBetween(project.path, resumed.turn.afterCheckpoint!, recovered.view.backupRef);
  assert.match(recoveryDiff[0].patch, /an edit left after an interrupted workspace switch/);

  const stale = new Store(directory);
  const staleVariant = { ...prefix.turn, id: randomUUID(), status: "running" as const };
  const staleRoot = { ...staleVariant, id: randomUUID(), variantGroupId: randomUUID() };
  try {
    assert.ok(stale.start(staleVariant, project.id, { rerun: true }));
    assert.ok(stale.start(staleRoot, project.id, { rerun: true }));
  } finally { stale.close(); }
  const interrupted = await view();
  assert.equal(interrupted.turns[0].variants?.find(({ id }) => id === staleVariant.id)?.status, "interrupted");
  assert.equal(interrupted.detachedRoots?.find(({ id }) => id === staleRoot.id)?.status, "interrupted");
  const rerun = await run("Rerun with variants in history", "codex", recovered.turn.id);
  assert.equal(rerun.history?.[0].canRerun, true);
  assert.equal(rerun.history?.[0].variants?.length, 2);
  assert.equal(rerun.turn.status, "completed");

  const pendingRecovery = new Store(directory);
  pendingRecovery.setRecovery(project.id, rerun.turn.afterCheckpoint!);
  pendingRecovery.close();
  await writeFile(file, "edits to preserve before deleting\n");
  const deletion = await post(`/threads/${thread.id}/delete`);
  const result = await deletion.json() as WorkspaceChange;
  assert.equal(deletion.status, 200, JSON.stringify(result));
  const { backupRef } = result;
  assert.ok(backupRef);
  assert.equal(result.retainedCodexHistory, undefined);
  assert.ok(deleted.includes(starts[0].id));
  assert.ok(deleted.includes(followupSession));
  assert.equal(forkSources.size, 0);
  assert.match(await contents(), /Rerun with variants in history/);
  const deletionBackup = await changesBetween(project.path, await snapshot(project.path), backupRef);
  assert.match(deletionBackup[0].patch, /\+edits to preserve before deleting/);
  assert.equal((await fetch(`${url}/threads/${thread.id}`)).status, 404);

  const nativeSessionId = randomUUID();
  const externalFork = randomUUID();
  forkSources.set(externalFork, nativeSessionId);
  const sessions = new Store(directory);
  const profile = providerProfile("codex", directory);
  sessions.saveNativeSession({ threadId: other.id, provider: "codex", profile, nativeSessionId, throughTurnId: null });
  sessions.close();
  const removed = await post(`/threads/${other.id}/delete`);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { retainedCodexHistory: true });
  assert.equal((await fetch(`${url}/threads/${other.id}`)).status, 404);
  assert.equal(forkSources.get(externalFork), nativeSessionId);
  assert.ok(!deleted.includes(nativeSessionId) && !deleted.includes(externalFork));

  const openThread = await (await post("/threads", { projectId: project.id })).json() as Opened["thread"];
  const busyId = randomUUID();
  externallyOpen.add(busyId);
  const linked = new Store(directory);
  linked.saveNativeSession({ threadId: openThread.id, provider: "codex", profile, nativeSessionId: busyId, throughTurnId: null });
  linked.close();
  const removedWhileOpen = await post(`/threads/${openThread.id}/delete`);
  assert.equal(removedWhileOpen.status, 200);
  assert.deepEqual(await removedWhileOpen.json(), { retainedCodexHistory: true });
  assert.equal((await fetch(`${url}/threads/${openThread.id}`)).status, 404);
  assert.ok(!deleted.includes(busyId));
});

test("Changes uses the thread's Git branch and retains edits committed after checkout", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-changes-branch-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd,
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const driver = (kind: Provider): HarnessDriver => ({
    kind, async probe() { return { available: true, signedIn: true, models: [] }; },
    async openSession(cwd) {
      return {
        nativeSessionId: randomUUID(),
        async setModel() {},
        async *startTurn({ prompt }) {
          if (prompt === "Switch and edit") git(cwd, "switch", "-c", "feature", "main");
          const path = prompt === "Old branch edit" ? "old-thread-work.txt"
            : prompt === "External switch edit" ? "external-thread-work.txt" : "feature-work.txt";
          const full = join(cwd, path);
          await writeFile(full, await readFile(full, "utf8").catch(() => "") + prompt + "\n");
          git(cwd, "add", "--", path);
          git(cwd, "commit", "-m", prompt);
          yield { kind: "done", status: "completed" };
        },
        respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() {},
      };
    },
  });
  const service = createApi({ directory, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"), pi: driver("pi"),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, body: unknown) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(body),
  });
  const opened = await post("/threads", { projectId: null });
  assert.equal(opened.status, 200);
  const thread = await opened.json() as Opened["thread"];
  assert.ok(thread.workspacePath);
  const cwd = thread.workspacePath;
  await writeFile(join(cwd, "existing.txt"), "main\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "Initial");
  git(cwd, "switch", "-c", "old");
  await writeFile(join(cwd, "existing.txt"), "unrelated old branch change\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "Old branch change");

  async function turn(prompt: string) {
    const response = await post("/turns", { threadId: thread.id, provider: "codex", modelLabel: "Test", prompt });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const final = JSON.parse(body.trimEnd().split("\n").at(-1)!) as StreamMessage;
    assert.ok(final.type === "finished", body);
    assert.equal(final.turn.status, "completed", final.turn.error ?? undefined);
    return final.turn;
  }
  async function diff(query: string) {
    const response = await fetch(`${url}/diff?${query}&statsOnly=1`);
    assert.equal(response.status, 200);
    return (await response.json() as Change[]).map(({ path, additions, deletions }) => [path, additions, deletions]);
  }
  const threadQuery = `threadId=${thread.id}`;
  await turn("Old branch edit");
  const switched = await turn("Switch and edit");
  assert.equal(switched.gitBranch, "feature");
  assert.deepEqual(switched.changes.map(({ path }) => path), ["feature-work.txt"]);
  assert.equal(await checkpointTree(cwd, switched.changesBaseCheckpoint!), git(cwd, "rev-parse", "main^{tree}").trim());
  assert.deepEqual((await changesBetween(cwd, switched.baseCheckpoint!, switched.afterCheckpoint!)).map(({ path }) => path),
    ["existing.txt", "feature-work.txt", "old-thread-work.txt"]);
  assert.deepEqual(await diff(`turnId=${switched.id}`), [["feature-work.txt", 1, 0]]);
  const followup = await turn("Feature follow-up");
  assert.deepEqual(await diff(threadQuery), [["feature-work.txt", 2, 0]]);

  // Load a row as originally saved before branch-specific stats were available.
  const checkout = (await gitCheckouts(cwd)).find(({ branch }) => branch === "feature");
  assert.ok(checkout);
  const database = new DatabaseSync(join(directory, "baton-m3.sqlite"));
  try {
    const changes = await changesBetween(cwd, switched.baseCheckpoint!, switched.afterCheckpoint!, undefined, false);
    database.prepare("UPDATE turns SET gitBranch = NULL, changesBaseCheckpoint = NULL, createdAt = ?, changes = ? WHERE id = ?")
      .run(checkout.time - 1, JSON.stringify(changes), switched.id);
  } finally { database.close(); }
  const reopened = await (await fetch(`${url}/threads/${thread.id}`)).json() as ThreadView;
  assert.deepEqual(reopened.turns.find(({ id }) => id === switched.id)?.changes.map(({ path }) => path), ["feature-work.txt"]);
  assert.deepEqual(await diff(threadQuery), [["feature-work.txt", 2, 0]]);

  git(cwd, "switch", "-c", "external", "main");
  await turn("External switch edit");
  assert.deepEqual(await diff(threadQuery), [["external-thread-work.txt", 1, 0]]);
  assert.deepEqual(await diff(`${threadQuery}&leafId=${followup.id}`), [["feature-work.txt", 2, 0]]);
});

test("freshSession opens a new native session for one provider, preserves rollback recovery, and handles failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-fresh-session-"));
  const starts: { provider: Provider; id: string; prompt: string; context?: string; history?: string[] }[] = [];
  const forks: { source: string; turn: string }[] = [];
  const closed = new Set<string>();
  const deleted: string[] = [];
  function makeSession(provider: Provider, id: string = randomUUID(), mcp?: HistoryMcpConfig): HarnessSession {
    return {
      nativeSessionId: id,
      async setModel() {},
      async *startTurn({ prompt, handoffNotice }) {
        let history: string[] | undefined;
        if (mcp && prompt === "Fresh Codex") {
          const result = await historyRequest(mcp, "tools/call", {
            name: "get_turns", arguments: { fields: ["prompt"] },
          });
          history = JSON.parse(result.content[0].text).turns.map(({ prompt }: { prompt: string }) => prompt);
        }
        starts.push({ provider, id, prompt, context: handoffNotice, history });
        if (prompt === "Fail fresh") throw new Error("Simulated fresh-session failure.");
        yield { kind: "assistant_text", text: "Reply to " + prompt };
        yield { kind: "done", status: "completed", nativeTurnId: "native-" + prompt };
      },
      respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() { closed.add(id); },
    };
  }
  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async openSession(_cwd, id, _mode, options) {
      await historyRequest(options!.historyMcp!, "tools/list");
      return makeSession(kind, id, options?.historyMcp);
    },
    async forkSession(_cwd, source, turn, _mode, options) {
      forks.push({ source, turn });
      await historyRequest(options!.historyMcp!, "tools/list");
      return makeSession(kind, undefined, options?.historyMcp);
    },
    async deleteNativeSession(_cwd, id) {
      deleted.push(id);
    },
  });
  const service = createApi({ directory, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"), pi: driver("pi"),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, body: unknown = {}) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(body),
  });
  const { thread, project } = await (await post("/scratch")).json() as Opened;
  t.after(() => rm(project.path, { recursive: true, force: true }));
  const view = async () => await (await fetch(`${url}/threads/${thread.id}`)).json() as ThreadView;
  async function run(prompt: string, options: { provider?: Provider; freshSession?: boolean; nativeSessionId?: string; rerunOfTurnId?: string } = {}) {
    const provider = options.provider ?? "codex";
    const response = await post("/turns", {
      threadId: thread.id, provider, modelLabel: provider, prompt,
      ...(options.freshSession ? { freshSession: true } : {}),
      ...(options.nativeSessionId ? { nativeSessionId: options.nativeSessionId } : {}),
      ...(options.rerunOfTurnId ? { rerunOfTurnId: options.rerunOfTurnId } : {}),
    });
    const data = await response.text();
    assert.equal(response.status, 200, data);
    const messages = data.trimEnd().split("\n").map((row) => JSON.parse(row) as StreamMessage);
    const end = messages.at(-1);
    assert.ok(end?.type === "finished", data);
    return end;
  }

  // Fresh flag on the very first turn of a provider with no prior session is ignored cleanly.
  assert.equal((await view()).activeNativeProviders, undefined);
  const first = await run("First Codex", { freshSession: true });
  assert.equal(first.turn.freshSession, undefined);
  assert.deepEqual(first.view?.activeNativeProviders, ["codex"]);
  const codexSession1 = starts.at(-1)!.id;

  // Another provider starts its own session independently.
  await run("First Agy", { provider: "antigravity" });
  const agySession1 = starts.at(-1)!.id;
  assert.deepEqual((await view()).activeNativeProviders, ["codex", "antigravity"]);

  // Explicit fresh session on Codex opens a new native session without forking and leaves Antigravity untouched.
  const freshCodex = await run("Fresh Codex", { freshSession: true });
  const freshStart = starts.at(-1)!;
  const codexSession2 = freshStart.id;
  assert.equal(freshCodex.turn.freshSession, true);
  assert.notEqual(codexSession2, codexSession1);
  assert.ok(closed.has(codexSession1), "fresh session must close the previous warm session for the same provider");
  assert.ok(!closed.has(agySession1), "fresh session must not affect other providers' warm sessions");
  assert.equal(forks.length, 0, "fresh session must skip Codex forkSession");
  assert.match(freshStart.context ?? "", /starts a fresh native session.*#1–#2/);
  assert.deepEqual(freshStart.history, ["First Codex", "First Agy"]);
  assert.equal((await view()).turns.find(({ id }) => id === freshCodex.turn.id)?.freshSession, true);

  // Subsequent turns continue on the new Codex session while Antigravity keeps its original session.
  const followCodex = await run("Continue Codex");
  assert.equal(starts.at(-1)!.id, codexSession2);
  assert.equal(followCodex.turn.freshSession, undefined);
  await run("Continue Agy", { provider: "antigravity" });
  assert.equal(starts.at(-1)!.id, agySession1);

  // ThreadView exposes selectable native sessions for each provider in chronological index order.
  const listed = (await view()).nativeSessions ?? [];
  const codexListed = listed.filter(({ provider }) => provider === "codex");
  assert.deepEqual(
    codexListed.map(({ id, index, label, turnCount, active }) => ({ id, index, label, turnCount, active })),
    [
      { id: codexSession1, index: 1, label: "First Codex", turnCount: 1, active: false },
      { id: codexSession2, index: 2, label: "Fresh Codex", turnCount: 2, active: true },
    ],
  );

  // Selecting an earlier native session resumes it with unseen-turn handoff and makes it the active default.
  const backToS1 = await run("Back to S1 explicitly", { nativeSessionId: codexSession1 });
  assert.equal(starts.at(-1)!.id, codexSession1);
  assert.equal(backToS1.turn.freshSession, undefined);
  assert.match(starts.at(-1)!.context ?? "", /Since your turn #1.*#2–#5/);
  assert.equal(backToS1.view?.turns.at(-1)?.nativeSessionId, codexSession1);
  const afterSwitchToS1 = (backToS1.view?.nativeSessions ?? []).filter(({ provider }) => provider === "codex");
  assert.deepEqual(
    afterSwitchToS1.map(({ id, turnCount, active }) => ({ id, turnCount, active })),
    [
      { id: codexSession1, turnCount: 2, active: true },
      { id: codexSession2, turnCount: 2, active: false },
    ],
  );
  // Next turn without explicit nativeSessionId continues on S1.
  await run("Stay on S1");
  assert.equal(starts.at(-1)!.id, codexSession1);

  // Switching back to S2 resumes S2 with unseen-turn handoff covering the turns run on S1.
  const backToS2 = await run("Switch back to S2", { nativeSessionId: codexSession2 });
  assert.equal(starts.at(-1)!.id, codexSession2);
  assert.match(starts.at(-1)!.context ?? "", /Since your turn #4.*#5–#7/);
  await run("Stay on S2");
  assert.equal(starts.at(-1)!.id, codexSession2);

  // Invalid nativeSessionId combinations and wrong-provider/unknown IDs are rejected.
  const conflictFresh = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "codex", prompt: "x",
    freshSession: true, nativeSessionId: codexSession1,
  });
  assert.equal(conflictFresh.status, 400);
  const conflictRerun = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "codex", prompt: "x",
    rerunOfTurnId: followCodex.turn.id, nativeSessionId: codexSession1,
  });
  assert.equal(conflictRerun.status, 400);
  const wrongProvider = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "codex", prompt: "x",
    nativeSessionId: agySession1,
  });
  assert.equal(wrongProvider.status, 409);

  // Invalid combination with retry fields is rejected.
  const invalid = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "codex", prompt: "x",
    freshSession: true, resumeCodexThread: codexSession2,
  });
  assert.equal(invalid.status, 400);

  // A failed fresh session does not hijack the active native session.
  const failedFresh = await run("Fail fresh", { freshSession: true });
  assert.equal(failedFresh.turn.status, "failed");
  assert.equal(failedFresh.turn.freshSession, true);
  const failedSessionId = starts.at(-1)!.id;
  assert.notEqual(failedSessionId, codexSession2);
  const afterFailure = await run("After failed fresh");
  assert.equal(starts.at(-1)!.id, codexSession2, "subsequent turns must stay on the last completed session");

  // Rolling back a turn inside S2 retires S2 (removing it from selectable sessions); next turn forks S2 instead of resurrecting S1.
  const partialRollback = await post(`/turns/${afterFailure.turn.id}/rollback`);
  assert.equal(partialRollback.status, 200);
  const retiredCheck = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "codex", prompt: "x",
    nativeSessionId: codexSession2,
  });
  assert.equal(retiredCheck.status, 409);
  const afterPartialView = await view();
  assert.deepEqual(
    (afterPartialView.nativeSessions ?? []).filter(({ provider }) => provider === "codex").map(({ id, active }) => ({ id, active })),
    [{ id: codexSession1, active: false }],
  );
  await run("After partial rollback");
  assert.equal(forks.length, 1);
  assert.deepEqual(forks[0], { source: codexSession2, turn: "native-Stay on S2" });
  const codexSessionForked = starts.at(-1)!.id;
  assert.notEqual(codexSessionForked, codexSession1);

  // Rolling back the fresh session turn itself removes S2 and restores S1 (retiring S1 since S1 had later rolled-back turns).
  const fullRollback = await post(`/turns/${freshCodex.turn.id}/rollback`);
  assert.equal(fullRollback.status, 200);
  assert.ok(deleted.includes(codexSession2));
  assert.ok(!deleted.includes(codexSession1));
  // Because S1 was also used on turns after freshCodex (which were rolled back), S1 was retired to avoid stale disk history;
  // Codex cleanly forks S1 at the surviving turn #1 instead of mutating or leaking rolled-back turns.
  const forksBeforeS1Fork = forks.length;
  await run("After rolling back shared S1");
  assert.equal(forks.length, forksBeforeS1Fork + 1);
  assert.deepEqual(forks.at(-1), { source: codexSession1, turn: "native-First Codex" });
  const postRollbackSession = starts.at(-1)!.id;

  // Retrying a failed fresh session via rerunOfTurnId preserves freshSession and skips forkSession.
  const secondFail = await run("Fail fresh", { freshSession: true });
  assert.equal(secondFail.turn.status, "failed");
  const forksBeforeRetry = forks.length;
  const retried = await run("Retried fresh", { rerunOfTurnId: secondFail.turn.id });
  assert.equal(retried.turn.status, "completed");
  assert.equal(retried.turn.freshSession, true);
  assert.equal(forks.length, forksBeforeRetry, "retrying a fresh-session turn must not fork the prior session");
  assert.notEqual(starts.at(-1)!.id, postRollbackSession);

  // Rolling back an unshared fresh session restores the untouched prior session directly without forking.
  const cleanRollback = await post(`/turns/${retried.turn.id}/rollback`);
  assert.equal(cleanRollback.status, 200);
  const forksBeforeCleanResume = forks.length;
  await run("Back on untouched session");
  assert.equal(forks.length, forksBeforeCleanResume);
  assert.equal(starts.at(-1)!.id, postRollbackSession);
});
