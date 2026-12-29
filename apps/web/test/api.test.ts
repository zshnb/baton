import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, appendFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { HarnessDriver, HarnessSession, PermissionMode } from "@baton/harness";
import { NativeSessionActiveWriterError, NativeSessionUnavailableError } from "@baton/harness";
import { historyRequest } from "./history-client.ts";
import { readMessages } from "../src/client.ts";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import type { LoginState, Opened, Provider, ProviderSettings, ProvidersResponse, StreamMessage, Thread, Turn, Workspace } from "../src/types.ts";

const exec = promisify(execFile);

test("desktop opens local preview links and local files at any path while keeping the Baton service private", async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-open-link-"));
  const workspace = join(directory, "workspace");
  const outsideDir = join(directory, "outside");
  const insideFile = join(workspace, "notes.txt");
  const outsideFile = join(outsideDir, "转写文稿.txt");
  await mkdir(workspace);
  await mkdir(outsideDir);
  await writeFile(insideFile, "inside");
  await writeFile(outsideFile, "outside");
  const opened: string[] = [];
  const openedFiles: string[] = [];
  const revealedFiles: string[] = [];
  const service = createApi({
    directory: join(directory, "data"),
    desktop: true,
    openUrl: (url) => { opened.push(url); },
    openFile: (file) => { openedFiles.push(file); },
    revealFile: (file) => { revealedFiles.push(file); },
  });
  const store = new Store(join(directory, "data"));
  const { thread } = store.openProject({ name: "Workspace", path: await realpath(workspace), branch: "main" });
  store.close();
  const server = createServer((req, res) => service.handle(req, res, () => { res.writeHead(404).end(); }));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const previewPort = address.port === 8784 ? 8785 : 8784;
    const preview = `http://127.0.0.1:${previewPort}/#cli=http%3A%2F%2F127.0.0.1%3A50012%2F__sim%2Fsession%2Fdemo%2F&scene=feed`;
    const openLink = (href: string, from = origin, threadId?: string) => fetch(`${origin}/api/open-link`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1", Origin: from },
      body: JSON.stringify({ href, ...(threadId ? { threadId } : {}) }),
    });
    const revealFile = (file: { path: string } | { href: string }, from = origin) => fetch(`${origin}/api/reveal-file`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1", Origin: from },
      body: JSON.stringify({ threadId: thread.id, file }),
    });

    for (const href of [preview, `http://localhost:${previewPort}/`, `http://[::1]:${previewPort}/`]) {
      assert.equal((await openLink(href)).status, 200, href);
    }
    for (const host of ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"]) {
      assert.equal((await openLink(`http://${host}:${address.port}/`)).status, 400, host);
    }
    assert.equal((await openLink("javascript:123")).status, 400);
    assert.equal((await openLink(preview, "http://example.test")).status, 403);
    assert.equal((await openLink("notes.txt", origin, thread.id)).status, 200);
    assert.equal((await openLink(outsideFile, origin, thread.id)).status, 200);
    assert.equal((await openLink(outsideFile)).status, 200);
    assert.equal((await openLink(outsideDir, origin, thread.id)).status, 404);
    assert.equal((await revealFile({ path: outsideFile })).status, 200);
    assert.equal((await revealFile({ href: outsideFile })).status, 200);
    assert.equal((await revealFile({ path: outsideDir })).status, 404);
    assert.deepEqual(opened, [preview, `http://localhost:${previewPort}/`, `http://[::1]:${previewPort}/`]);
    assert.deepEqual(openedFiles, [await realpath(insideFile), await realpath(outsideFile), await realpath(outsideFile)]);
    assert.deepEqual(revealedFiles, [await realpath(outsideFile), await realpath(outsideFile)]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("streams edits and resumes provider sessions after restarting Baton without replaying their own turns", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-web-test-"));
  const repo = join(directory, "repo's trailing space ");
  const storage = join(directory, "data");
  await mkdir(repo);
  const git = async (...args: string[]) => (await exec("git", args, { cwd: repo })).stdout;
  await git("init", "--quiet", "--template=", "-b", "main");
  await writeFile(join(repo, "example.txt"), "staged user work\n");
  await git("add", "example.txt");
  const staged = await git("ls-files", "--stage");
  await appendFile(join(repo, "example.txt"), "unstaged user work\n");
  const notices: string[] = [];
  const retrieved: { prompt: string; answer: string }[][] = [];
  const sessions: { provider: Provider; requested?: string; id: string; permissionMode?: PermissionMode }[] = [];
  const closedSessions: { id: string; permissionMode?: PermissionMode }[] = [];
  const deletedSessions: string[] = [];
  let deleteCodexError = true;
  const retryNativeId = randomUUID();
  let resumeError: Error | undefined;
  const loginStarted = Promise.withResolvers<void>();
  const openedUrls: string[] = [];
  let quotaReads = 0;
  const reportedModels = [{ id: "standard", label: "Standard", isDefault: true }, { id: "fast", label: "Fast" }];
  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: reportedModels }; },
    ...(kind === "codex" ? { async readQuota() {
      return { weekly: { remainingPercent: 80 - ++quotaReads } };
    } } : {}),
    async deleteNativeSession(_cwd, id) {
      if (kind === "codex" && deleteCodexError) throw new Error("Native store is busy");
      if (deletedSessions.includes(id)) throw new NativeSessionUnavailableError("Already deleted");
      deletedSessions.push(id);
    },
    async signIn(_cwd, { signal, publishUrl }) {
      publishUrl("https://auth.openai.com/oauth/authorize?state=test");
      loginStarted.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    async openSession(cwd, requested, permissionMode, options) {
      if (requested === retryNativeId && resumeError) {
        if (!options?.restoreArchived || !resumeError.message.includes("is archived.")) throw resumeError;
        resumeError = undefined;
      }
      const id = requested ?? (kind === "codex" && cwd.endsWith("/alternate repo") ? retryNativeId : `${kind}-${sessions.length + 1}`);
      sessions.push({ provider: kind, requested, id, permissionMode });
      await historyRequest(options!.historyMcp!, "tools/list");
      let approval = Promise.withResolvers<boolean>();
      const session: HarnessSession = {
        nativeSessionId: id,
        async setModel() {},
        async *startTurn(input) {
          if (kind === "claude") yield { kind: "quota", quota: {
            weekly: { remainingPercent: 62 }, fiveHour: { remainingPercent: 30, resetsAt: 1 },
          } };
          if (input.handoffNotice) {
            notices.push(input.handoffNotice);
            const result = await historyRequest(options!.historyMcp!, "tools/call", {
              name: "get_turns", arguments: { fields: ["prompt", "answer"] },
            });
            retrieved.push(JSON.parse(result.content[0].text).turns.map(({ prompt, answer }: Turn) => ({ prompt, answer })));
          }
          yield { kind: "command", label: "Check workspace", data: { output: "Workspace ready" } };
          if (kind === "antigravity" && permissionMode !== "full-access") {
            approval = Promise.withResolvers<boolean>();
            yield { kind: "approval", requestId: "approve", title: "Append test line", canAllow: true };
            if (!await approval.promise) throw new Error("Approval denied");
          } else if (kind === "antigravity") {
            for (let i = 0; i < 41; i++) yield { kind: "tool", label: "Read file", data: {} };
            yield { kind: "tool", label: "Waiting for Antigravity questions…", awaitingQuestion: true, data: {} };
            yield { kind: "question", requestId: "ask", questions: [{ id: "q1", text: "Which?", multiple: true }] };
            if (!await approval.promise) throw new Error("Missing answer");
          }
          await appendFile(join(cwd, "example.txt"), kind + "\n");
          yield { kind: "assistant_text", text: `${kind} wrote` };
          yield { kind: "tool", label: "Saved edit", data: { file: "example.txt" } };
          yield { kind: "assistant_text", text: " a line" };
          yield { kind: "done", status: "completed" };
        },
        respondApproval(id, decision) {
          assert.equal(id, "approve");
          approval.resolve(decision === "allow");
        },
        respondUserInput(id, answers) {
          assert.equal(id, "ask");
          assert.deepEqual(answers, { q1: ["1", "2"] });
          approval.resolve(true);
        },
        async interrupt() { approval.resolve(false); },
        async close() { closedSessions.push({ id, permissionMode }); approval.resolve(false); },
      };
      return session;
    },
  });
  const options = { directory: storage, openUrl: (value: string) => { openedUrls.push(value); }, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"), pi: driver("pi"),
  } };
  let service = createApi(options);
  const server = createServer((request, response) => service.handle(request, response, () => { response.writeHead(404).end(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const request = (route: string, value: unknown, headers = {}) => fetch(url + route, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1", ...headers }, body: JSON.stringify(value),
  });
  try {
    const blocked = await request("/api/projects", { folder: repo }, { Origin: "http://example.test" });
    assert.equal(blocked.status, 403);
    assert.equal((await request("/api/permissions", { permissionMode: "full-access" }, { Origin: "http://example.test" })).status, 403);
    assert.equal((await request("/api/permissions", { permissionMode: "invalid" })).status, 400);
    assert.deepEqual(await (await fetch(url + "/api/permissions")).json(), { permissionMode: "auto" });
    assert.deepEqual(await (await fetch(url + "/api/queue-mode")).json(), { queueMode: "queue" });
    assert.equal((await request("/api/queue-mode", { queueMode: "invalid" })).status, 400);
    assert.equal((await request("/api/queue-mode", { queueMode: "off" }, { Origin: "http://example.test" })).status, 403);
    const queueMode = await request("/api/queue-mode", { queueMode: "steer" });
    assert.equal(queueMode.status, 200);
    assert.deepEqual(await queueMode.json(), { queueMode: "steer" });
    assert.deepEqual(await (await fetch(url + "/api/conversation-width")).json(), { conversationWidth: "standard" });
    assert.equal((await request("/api/conversation-width", { conversationWidth: "invalid" })).status, 400);
    assert.deepEqual(await (await request("/api/conversation-width", { conversationWidth: "wide" })).json(), { conversationWidth: "wide" });
    const opened = await request("/api/projects", { folder: repo });
    assert.equal(opened.status, 200);
    const { project, thread } = await opened.json() as Opened;
    assert.equal(project.path, await realpath(repo));
    const notifications = async () => (await fetch(url + "/api/thread-notifications")).json();
    const markRead = (through: number) => request(`/api/threads/${thread.id}/read`, { through });
    assert.deepEqual(await notifications(), {});
    const files = url + "/api/projects/" + project.id + "/files?q=exm";
    assert.equal((await fetch(files)).status, 403);
    assert.deepEqual(await (await fetch(files, { headers: { "X-Baton": "1" } })).json(), ["example.txt"]);
    const initial = await (await fetch(url + "/api/providers")).json() as ProvidersResponse;
    assert.equal(initial.codex.settings.enabled, true);
    for (const provider of ["codex", "antigravity", "claude", "deepseek", "pi"] as const) {
      assert.equal(initial[provider].profileDirectory, join(storage, "provider-data", provider));
    }
    const disabled: ProviderSettings = { ...initial.codex.settings, enabled: false };
    const savedSettings = await request("/api/providers/codex/settings", { ...disabled, home: directory });
    assert.equal(savedSettings.status, 200);
    assert.deepEqual(await savedSettings.json(), disabled);
    const unavailable = await (await fetch(url + "/api/models?project=" + project.id)).json();
    assert.equal(unavailable.codex.enabled, false);
    assert.equal((await request("/api/turns", {
      threadId: thread.id, provider: "codex", modelLabel: "Test", prompt: "Disabled",
    })).status, 409);
    const projectModels = async () => (await fetch(url + "/api/models?project=" + project.id)).json();
    const visibility = { hiddenModelIds: ["standard"] };
    const modelSettings = "/api/providers/codex/model-visibility";
    const enabled = { ...disabled, enabled: true };
    const configured = { ...enabled, ...visibility };
    assert.equal((await request("/api/providers/codex/settings", enabled)).status, 200);
    assert.deepEqual((await projectModels()).codex.models, reportedModels);
    assert.deepEqual(await (await request(modelSettings, visibility)).json(), visibility);
    assert.deepEqual((await projectModels()).codex.models, [reportedModels[1]]);
    assert.deepEqual((await projectModels()).claude.models, reportedModels);
    assert.deepEqual((await (await fetch(url + "/api/providers/codex/status?project=" + project.id)).json()).models, reportedModels);
    assert.equal((await request("/api/providers/codex/settings", enabled)).status, 200);
    const login = await (await request("/api/providers/codex/login", {})).json() as LoginState;
    assert.equal(login.status, "waiting");
    await loginStarted.promise;
    const waiting = await (await fetch(url + "/api/providers/codex/login")).json() as LoginState;
    assert.deepEqual(waiting, { status: "waiting", url: "https://auth.openai.com/oauth/authorize?state=test" });
    assert.deepEqual(openedUrls, ["https://auth.openai.com/oauth/authorize?state=test"]);
    assert.equal((await request("/api/providers/codex/settings", disabled)).status, 409);
    const cancelled = await (await request("/api/providers/codex/cancel-login", {})).json() as LoginState;
    assert.deepEqual(cancelled, { status: "cancelled" });
    const quota = async (provider: Provider) => (await fetch(`${url}/api/providers/${provider}/quota`)).json();
    assert.deepEqual(await quota("codex"), { weekly: { remainingPercent: 79 } });
    assert.deepEqual(await quota("codex"), { weekly: { remainingPercent: 79 } });
    assert.deepEqual(await quota("deepseek"), {});
    assert.deepEqual(await quota("pi"), {});

    let completions = 0;
    async function run(provider: Provider): Promise<Turn> {
      const result = await request("/api/turns", { threadId: thread.id, provider, modelLabel: "Test", prompt: `${provider} test` });
      assert.equal(result.status, 200);
      assert.ok(result.body);
      const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
      let id = "";
      let finished: Turn | undefined;
      let pending = "";
      const events: StreamMessage["type"][] = [];
      const liveSteps: string[] = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (pending + value).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            const event = JSON.parse(line) as StreamMessage;
            events.push(event.type);
            if (event.type === "activity") liveSteps.push(event.label);
            if (event.type === "turn") id = event.turn.id;
            if (event.type === "interaction") {
              const pendingPath = `/api/turns/${id}/pending`;
              assert.deepEqual(await (await request(pendingPath, {})).json(), [event.interaction]);
              assert.equal((await request(`/api/threads/${thread.id}/delete`, {})).status, 409);
              assert.equal((await request(`/api/projects/${project.id}/delete`, {})).status, 409);
              const approval = await request(`/api/turns/${id}/respond`, { requestId: event.interaction.requestId, decision: "allow" });
              assert.equal(approval.status, 200);
            }
            if (event.type === "finished") {
              finished = event.turn;
              assert.equal(event.notification?.completed, ++completions);
              assert.equal(event.notification?.title, "antigravity test");
            }
          }
        }
      } finally {
        await reader.cancel();
      }
      assert.ok(finished);
      const read = completions > 1;
      assert.deepEqual(events, ["preparing", "history", "turn", ...(read ? ["activity"] : []), "activity", ...(provider === "antigravity" ? ["interaction", "resolved"] : []), "text", "activity", "text", "finished"]);
      assert.deepEqual(liveSteps, [...(read ? ["Read conversation turns"] : []), "Check workspace", "Saved edit"]);
      assert.deepEqual(finished.activities.filter(({ label }) => label !== "Read conversation turns"), [
        { kind: "command", label: "Check workspace", detail: '{"output":"Workspace ready"}' },
        { kind: "tool", label: "Saved edit", detail: '{"file":"example.txt"}' },
      ]);
      return finished;
    }

    const first = await run("antigravity");
    const second = await run("codex");
    assert.deepEqual(await quota("codex"), { weekly: { remainingPercent: 78 } });
    assert.deepEqual(await (await markRead(1)).json(), { completed: 2, read: 1 });
    await service.close();
    service = createApi(options);
    assert.deepEqual(await notifications(), { [thread.id]: { completed: 2, read: 1 } });
    assert.deepEqual(await (await fetch(url + "/api/queue-mode")).json(), { queueMode: "steer" });
    assert.deepEqual(await (await fetch(url + "/api/conversation-width")).json(), { conversationWidth: "wide" });
    const third = await run("antigravity");
    const fourth = await run("codex");
    assert.deepEqual(await (await markRead(0)).json(), { completed: 4, read: 1 });
    assert.deepEqual(await (await markRead(2)).json(), { completed: 4, read: 2 });
    assert.deepEqual(await (await markRead(2)).json(), { completed: 4, read: 2 });
    const renamed = await request(`/api/threads/${thread.id}/rename`, { title: "  My coding session  " });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).title, "My coding session");
    const bootstrap = await (await fetch(url + "/api/bootstrap")).json();
    assert.equal(bootstrap.workspace.threads.find(({ id }: { id: string }) => id === thread.id).title, "My coding session");
    assert.equal(bootstrap.queueMode, "steer");
    assert.equal(bootstrap.conversationWidth, "wide");
    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    assert.equal(second.parentId, first.id);
    assert.equal(third.parentId, second.id);
    assert.equal(first.changes[0].additions, 1);
    assert.equal(first.changes[0].patch, "");
    assert.equal(second.changes[0].patch, "");
    const patch = async (id: string) => {
      const response = await fetch(url + `/api/diff?turnId=${id}&file=example.txt`);
      assert.equal(response.status, 200);
      return (await response.json() as Turn["changes"])[0].patch;
    };
    assert.match(await patch(first.id), /^\+antigravity$/m);
    assert.match(await patch(second.id), /^\+codex$/m);
    assert.doesNotMatch(await patch(first.id), /^\+unstaged user work$/m);
    assert.equal(await git("ls-files", "--stage"), staged);
    assert.equal(notices.length, 3);
    assert.match(notices[0], /1 completed turn \(#1\)/);
    assert.match(notices[1], /Since your turn #1.*\(#2\)/);
    assert.match(notices[2], /Since your turn #2.*\(#3\)/);
    for (const notice of notices) assert.doesNotMatch(notice, /wrote a line|antigravity test|codex test/);
    assert.deepEqual(retrieved.map((batch) => batch.map(({ answer }) => answer)), [
      ["antigravity wrote a line"],
      ["antigravity wrote a line", "codex wrote a line"],
      ["antigravity wrote a line", "codex wrote a line", "antigravity wrote a line"],
    ]);
    assert.deepEqual(sessions, [
      { provider: "antigravity", requested: undefined, id: "antigravity-1", permissionMode: "auto" },
      { provider: "codex", requested: undefined, id: "codex-2", permissionMode: "auto" },
      { provider: "antigravity", requested: "antigravity-1", id: "antigravity-1", permissionMode: "auto" },
      { provider: "codex", requested: "codex-2", id: "codex-2", permissionMode: "auto" },
    ]);
    const closedBeforeRemovedRoute = closedSessions.length;
    assert.equal((await request(`/api/threads/${thread.id}/native-sessions`, {})).status, 404);
    assert.equal(closedSessions.length, closedBeforeRemovedRoute);
    const reopened = new Store(storage);
    assert.deepEqual(reopened.turns(thread.id), [first, second, third, fourth]);
    assert.deepEqual(reopened.providerSettings("codex"), configured);
    assert.deepEqual((await projectModels()).codex.models, [reportedModels[1]]);
    assert.equal((await request(modelSettings, { hiddenModelIds: [] })).status, 200);
    assert.deepEqual((await projectModels()).codex.models, reportedModels);
    assert.deepEqual(reopened.nativeSessions(thread.id).map(({ provider, profile }) => [provider, JSON.parse(profile)]), [
      ["antigravity", { home: join(storage, "provider-data", "antigravity"), appDataDir: "antigravity-cli" }],
      ["codex", { home: join(storage, "provider-data", "codex") }],
    ]);
    reopened.saveNativeSession({ threadId: thread.id, provider: "antigravity", nativeSessionId: "old-profile-session",
      profile: JSON.stringify({ home: "/old", appDataDir: "antigravity-cli" }), throughTurnId: null });
    reopened.close();

    const keep = await (await request("/api/threads", { projectId: project.id })).json() as Thread;
    const tree = await git("diff");
    const deletion = `/api/threads/${thread.id}/delete`;
    assert.equal((await request(deletion, {}, { Origin: "http://example.test" })).status, 403);
    const incomplete = await request(deletion, {});
    assert.equal(incomplete.status, 502);
    assert.match((await incomplete.json()).error, /Could not delete the codex conversation.*Native store is busy/);
    assert.equal((await fetch(`${url}/api/threads/${thread.id}`)).status, 200);
    deleteCodexError = false;
    const retries = await Promise.all([request(deletion, {}), request(deletion, {})]);
    assert.deepEqual(retries.map(({ status }) => status), [200, 200]);
    assert.equal((await request(deletion, {})).status, 200);
    assert.deepEqual(deletedSessions.sort(), ["antigravity-1", "codex-2"]);
    assert.equal((await fetch(`${url}/api/threads/${thread.id}`)).status, 404);
    assert.deepEqual(await notifications(), {});
    const workspace = await (await fetch(`${url}/api`)).json() as Workspace;
    assert.deepEqual(workspace, { projects: [project], threads: [keep] });
    assert.equal(await git("diff"), tree);

    const alternateRepo = join(directory, "alternate repo");
    await mkdir(alternateRepo);
    await exec("git", ["init", "--quiet", "--template=", "-b", "main"], { cwd: alternateRepo });
    const alternate = await (await request("/api/projects", { folder: alternateRepo })).json() as Opened;
    const switchProject = `/api/threads/${keep.id}/project`;
    const moved = await request(switchProject, { projectId: alternate.project.id });
    assert.equal(moved.status, 200);
    assert.deepEqual(await moved.json(), { ...keep, projectId: alternate.project.id });
    const created = await request("/api/threads", { projectId: project.id });
    assert.equal(created.status, 200);
    const newThread = await created.json() as Thread;
    assert.equal(newThread.projectId, project.id);

    const next = { threadId: keep.id, provider: "codex", modelLabel: "Test", prompt: "Check the new project" };
    assert.equal((await request("/api/turns", { ...next, projectId: project.id })).status, 409);
    const sent = await request("/api/turns", { ...next, projectId: alternate.project.id });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /"status":"completed"/);
    assert.equal(await readFile(join(alternateRepo, "example.txt"), "utf8"), "codex\n");
    assert.equal((await request(switchProject, { projectId: project.id })).status, 409);

    const { id: nativeId } = sessions.at(-1)!;
    for (const permissionMode of ["full-access", "auto"] as const) {
      const saved = await request("/api/permissions", { permissionMode });
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { permissionMode });
      if (permissionMode === "full-access") {
        const reopened = new Store(storage);
        assert.equal(reopened.permissionMode(), "full-access");
        reopened.close();
        const stale = await request("/api/turns", { ...next, projectId: alternate.project.id, permissionMode: "auto" });
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).code, "permission_mode_changed");
        const another = await request("/api/turns", { ...next, threadId: newThread.id, provider: "antigravity", projectId: project.id });
        assert.equal(another.status, 200);
        let turnId = "";
        let sawPending = false;
        let completed = false;
        for await (const event of readMessages<StreamMessage>(another)) {
          if (event.type === "turn") turnId = event.turn.id;
          if (event.type === "activity" && event.awaitingQuestion) {
            assert.equal(event.activity?.label, "Waiting for Antigravity questions…");
            sawPending = true;
          }
          if (event.type === "interaction") {
            assert.ok(sawPending);
            assert.deepEqual(await (await request(`/api/turns/${turnId}/pending`, {})).json(), [event.interaction]);
            assert.equal((await request(`/api/turns/${turnId}/respond`, {
              requestId: event.interaction.requestId, answers: { q1: ["1", "2"] },
            })).status, 200);
          }
          if (event.type === "finished") {
            assert.equal(event.turn.activities.length, 44);
            completed = event.turn.status === "completed";
          }
        }
        assert.ok(completed);
        assert.equal(sessions.at(-1)?.permissionMode, "full-access");
      }
      const reply = await request("/api/turns", { ...next, projectId: alternate.project.id, permissionMode });
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /"status":"completed"/);
    }
    assert.deepEqual(sessions.slice(-2), [
      { provider: "codex", requested: nativeId, id: nativeId, permissionMode: "full-access" },
      { provider: "codex", requested: nativeId, id: nativeId, permissionMode: "auto" },
    ]);
    assert.deepEqual(closedSessions.slice(-2), [
      { id: nativeId, permissionMode: "auto" }, { id: nativeId, permissionMode: "full-access" },
    ]);

    const retryPrompt = { ...next, projectId: alternate.project.id };
    await service.close();
    service = createApi(options);
    const retry = { ...retryPrompt, resumeCodexThread: retryNativeId };
    assert.equal((await request("/api/turns", { ...retry, resumeCodexThread: randomUUID() })).status, 409);
    const openedBeforeRestore = sessions.length;
    resumeError = new NativeSessionUnavailableError("Native thread is archived");
    const archived = await request("/api/turns", retry);
    assert.match(await archived.text(), /is still unavailable for retry/);
    assert.equal(sessions.length, openedBeforeRestore);

    resumeError = new Error(`thread/resume: session ${retryNativeId} is archived.`);
    const providerArchived = await request("/api/turns", retryPrompt);
    assert.match(await providerArchived.text(), /is archived/);
    assert.equal(sessions.length, openedBeforeRestore);

    const resumed = await request("/api/turns", retry);
    assert.match(await resumed.text(), /"status":"completed"/);
    assert.deepEqual(sessions.at(-1), { provider: "codex", requested: retryNativeId, id: retryNativeId, permissionMode: "auto" });

    await service.close();
    service = createApi(options);
    resumeError = new NativeSessionActiveWriterError("Active writer");
    assert.match(await (await request("/api/turns", retryPrompt)).text(), /Codex is still using this session/);
    assert.equal(sessions.length, openedBeforeRestore + 1);
    resumeError = undefined;
    assert.equal((await request(`/api/threads/${keep.id}/sync-native`, {})).status, 404);

    async function seedSharedSession(thread: Thread, provider: "claude" | "deepseek") {
      const stored = new Store(storage);
      const turn: Turn = {
        id: randomUUID(), parentId: null, threadId: thread.id, provider, model: "", modelLabel: "Old profile",
        prompt: "Earlier message in Baton", answer: "", activities: [], changes: [],
        status: "running", error: null, createdAt: Date.now(), completedAt: null,
      };
      try {
        assert.equal(stored.start(turn, thread.projectId!), true);
        stored.finish({ ...turn, status: "completed", answer: "Earlier reply", completedAt: Date.now() }, {
          threadId: thread.id, provider, profile: JSON.stringify({ home: join(directory, `shared-${provider}`) }),
          nativeSessionId: randomUUID(), throughTurnId: null,
        }, {});
      } finally { stored.close(); }
    }

    const claudeThread = await (await request("/api/threads", { projectId: alternate.project.id })).json() as Thread;
    const sendClaude = () => request("/api/turns", { ...retryPrompt, threadId: claudeThread.id, provider: "claude" });
    await seedSharedSession(claudeThread, "claude");
    assert.match(await (await sendClaude()).text(), /"status":"completed"/);
    assert.deepEqual(await quota("claude"), { weekly: { remainingPercent: 62 } });
    assert.equal(sessions.at(-1)?.requested, undefined);
    assert.doesNotMatch(notices.at(-1)!, /Earlier message in Baton/);
    assert.equal(retrieved.at(-1)?.[0]?.prompt, "Earlier message in Baton");
    const claudeId = sessions.at(-1)!.id;
    await service.close();
    service = createApi(options);
    assert.match(await (await sendClaude()).text(), /"status":"completed"/);
    assert.deepEqual(sessions.at(-1), { provider: "claude", requested: claudeId, id: claudeId, permissionMode: "auto" });
    assert.equal((await request(`/api/threads/${claudeThread.id}/delete`, {})).status, 200);
    assert.ok(!deletedSessions.includes(claudeId));

    const catalog = await (await fetch(`${url}/api/models?project=${alternate.project.id}`)).json();
    assert.equal(catalog.deepseek.signedIn, true);
    const deepseekThread = await (await request("/api/threads", { projectId: alternate.project.id })).json() as Thread;
    const sendDeepSeek = () => request("/api/turns", { ...retryPrompt, threadId: deepseekThread.id, provider: "deepseek" });
    await seedSharedSession(deepseekThread, "deepseek");
    assert.match(await (await sendDeepSeek()).text(), /"status":"completed"/);
    assert.equal(sessions.at(-1)?.requested, undefined);
    assert.doesNotMatch(notices.at(-1)!, /Earlier message in Baton/);
    assert.equal(retrieved.at(-1)?.[0]?.prompt, "Earlier message in Baton");
    const deepseekId = sessions.at(-1)!.id;
    await service.close();
    service = createApi(options);
    assert.match(await (await sendDeepSeek()).text(), /"status":"completed"/);
    assert.deepEqual(sessions.at(-1), { provider: "deepseek", requested: deepseekId, id: deepseekId, permissionMode: "auto" });
    assert.equal((await request(`/api/threads/${deepseekThread.id}/delete`, {})).status, 200);
    assert.ok(!deletedSessions.includes(deepseekId));

    const piThread = await (await request("/api/threads", { projectId: alternate.project.id })).json() as Thread;
    const sendPi = () => request("/api/turns", { ...retryPrompt, threadId: piThread.id, provider: "pi" });
    assert.match(await (await sendPi()).text(), /"status":"completed"/);
    const piId = sessions.at(-1)!.id;
    assert.equal((await request(`/api/threads/${piThread.id}/delete`, {})).status, 200);
    assert.ok(deletedSessions.includes(piId));

    const createdStandalone = await request("/api/threads", {});
    assert.equal(createdStandalone.status, 200);
    const standalone = await createdStandalone.json() as Thread;
    assert.equal(standalone.projectId, null);
    assert.ok(standalone.workspacePath);
    const { projects, threads } = await (await fetch(url + "/api")).json() as Workspace;
    assert.deepEqual(projects, [project, alternate.project]);
    assert.deepEqual(threads.find(({ id }) => id === standalone.id), standalone);
    const models = await (await fetch(url + "/api/models")).json();
    assert.equal(models.codex.enabled, true);

    const standaloneProject = `/api/threads/${standalone.id}/project`;
    const attached = await (await request(standaloneProject, { projectId: project.id })).json() as Thread;
    assert.equal(attached.projectId, project.id);
    const sendStandalone = () => request("/api/turns", {
      threadId: standalone.id, projectId: null, provider: "codex", modelLabel: "Test", prompt: "Work without a project",
    });
    assert.equal((await sendStandalone()).status, 409);
    const detached = await (await request(standaloneProject, { projectId: null })).json() as Thread;
    assert.equal(detached.projectId, null);
    assert.ok(detached.workspacePath && detached.workspacePath !== standalone.workspacePath);
    assert.match(await (await sendStandalone()).text(), /"status":"completed"/);
    assert.equal(await readFile(join(detached.workspacePath, "example.txt"), "utf8"), "codex\n");
    assert.equal((await request(standaloneProject, { projectId: project.id })).status, 409);

    const standaloneNativeId = sessions.at(-1)!.id;
    await service.close();
    service = createApi(options);
    const reopenedStandalone = await (await fetch(`${url}/api/threads/${standalone.id}`)).json() as { turns: Turn[] };
    assert.equal(reopenedStandalone.turns[0].prompt, "Work without a project");
    assert.match(await (await sendStandalone()).text(), /"status":"completed"/);
    assert.equal(sessions.at(-1)!.requested, standaloneNativeId);
    assert.equal(await readFile(join(detached.workspacePath, "example.txt"), "utf8"), "codex\ncodex\n");
    assert.equal((await request(`/api/threads/${standalone.id}/delete`, {})).status, 200);
    assert.equal((await fetch(`${url}/api/threads/${standalone.id}`)).status, 404);

    const extra = await (await request("/api/threads", { projectId: project.id })).json() as Thread;
    const deleteProject = `/api/projects/${project.id}/delete`;
    const worktree = await readFile(join(repo, "example.txt"), "utf8");
    const refs = await git("for-each-ref");
    const nativeDeletions = deletedSessions.slice();
    assert.equal((await request(deleteProject, {}, { Origin: "http://example.test" })).status, 403);
    const deleted = await request(deleteProject, {});
    assert.equal(deleted.status, 200);
    assert.deepEqual(new Set((await deleted.json()).threadIds), new Set([newThread.id, extra.id]));
    assert.equal((await request(deleteProject, {})).status, 200);
    assert.equal((await request("/api/threads", { projectId: project.id })).status, 404);
    assert.equal((await fetch(`${url}/api/threads/${newThread.id}`)).status, 404);
    const remaining = await (await fetch(`${url}/api`)).json() as Workspace;
    assert.deepEqual(remaining.projects, [alternate.project]);
    assert.deepEqual(new Set(remaining.threads.map(({ id }) => id)), new Set([keep.id, alternate.thread.id]));
    assert.deepEqual(deletedSessions, nativeDeletions);
    assert.equal(await git("for-each-ref"), refs);
    assert.equal(await git("ls-files", "--stage"), staged);
    assert.equal(await readFile(join(repo, "example.txt"), "utf8"), worktree);
    const addedAgain = await (await request("/api/projects", { folder: repo })).json() as Opened;
    assert.notEqual(addedAgain.project.id, project.id);
    assert.notEqual(addedAgain.thread.id, newThread.id);
  } finally {
    await service.close();
    const closed = once(server, "close");
    server.close();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
