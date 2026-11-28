import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, appendFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { HarnessDriver, HarnessSession, HistoryItem } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import type { LoginState, NativeSessionLink, Opened, Provider, ProviderSettings, ProvidersResponse, StreamMessage, Turn } from "../src/types.ts";

const exec = promisify(execFile);

test("streams edits and resumes both providers after restarting Baton without replaying their own turns", { timeout: 15_000 }, async () => {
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
  const seen: HistoryItem[][] = [];
  const inline: string[] = [];
  const sessions: { provider: Provider; requested?: string; id: string }[] = [];
  const loginStarted = Promise.withResolvers<void>();
  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async signIn(_cwd, { signal, publishUrl }) {
      publishUrl("https://auth.openai.com/oauth/authorize?state=test");
      loginStarted.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    async openSession(cwd, requested) {
      const id = requested ?? `${kind}-${sessions.length + 1}`;
      sessions.push({ provider: kind, requested, id });
      let approval = Promise.withResolvers<boolean>();
      const session: HarnessSession = {
        nativeSessionId: id,
        async setModel() {},
        async *startTurn(input) {
          if (input.inlineContext) inline.push(input.inlineContext);
          yield { kind: "command", label: "Check workspace", data: { output: "Workspace ready" } };
          if (kind === "antigravity") {
            approval = Promise.withResolvers<boolean>();
            yield { kind: "approval", requestId: "approve", title: "Append test line", canAllow: true };
            if (!await approval.promise) throw new Error("Approval denied");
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
        respondUserInput() {},
        async interrupt() { approval.resolve(false); },
        async close() { approval.resolve(false); },
      };
      if (kind === "codex") session.injectHistory = async (items) => { seen.push(items); };
      return session;
    },
  });
  const options = { directory: storage, drivers: { codex: driver("codex"), antigravity: driver("antigravity") } };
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
    const opened = await request("/api/projects", { folder: repo });
    assert.equal(opened.status, 200);
    const { project, thread } = await opened.json() as Opened;
    assert.equal(project.path, await realpath(repo));
    const initial = await (await fetch(url + "/api/providers")).json() as ProvidersResponse;
    assert.equal(initial.codex.settings.enabled, true);
    const disabled: ProviderSettings = { ...initial.codex.settings, enabled: false, home: directory };
    assert.equal((await request("/api/providers/codex/settings", disabled)).status, 200);
    const unavailable = await (await fetch(url + "/api/models?project=" + project.id)).json();
    assert.equal(unavailable.codex.enabled, false);
    assert.equal((await request("/api/turns", {
      threadId: thread.id, provider: "codex", modelLabel: "Test", prompt: "Disabled",
    })).status, 409);
    const configured = { ...disabled, enabled: true };
    assert.equal((await request("/api/providers/codex/settings", configured)).status, 200);
    const login = await (await request("/api/providers/codex/login", {})).json() as LoginState;
    assert.equal(login.status, "waiting");
    await loginStarted.promise;
    const waiting = await (await fetch(url + "/api/providers/codex/login")).json() as LoginState;
    assert.deepEqual(waiting, { status: "waiting", url: "https://auth.openai.com/oauth/authorize?state=test" });
    assert.equal((await request("/api/providers/codex/settings", disabled)).status, 409);
    const cancelled = await (await request("/api/providers/codex/cancel-login", {})).json() as LoginState;
    assert.deepEqual(cancelled, { status: "cancelled" });

    async function run(provider: Provider): Promise<Turn> {
      const result = await request("/api/turns", { threadId: thread.id, provider, modelLabel: "Test", prompt: `${provider} test` });
      assert.equal(result.status, 200);
      assert.ok(result.body);
      const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
      let id = "";
      let finished: Turn | undefined;
      let pending = "";
      const events: StreamMessage["type"][] = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (pending + value).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            const event = JSON.parse(line) as StreamMessage;
            events.push(event.type);
            if (event.type === "turn") id = event.turn.id;
            if (event.type === "interaction") {
              const approval = await request(`/api/turns/${id}/respond`, { requestId: event.interaction.requestId, decision: "allow" });
              assert.equal(approval.status, 200);
            }
            if (event.type === "finished") finished = event.turn;
          }
        }
      } finally {
        await reader.cancel();
      }
      assert.ok(finished);
      assert.deepEqual(events, ["history", "turn", ...(provider === "antigravity" ? ["interaction", "resolved"] : []), "text", "text", "finished"]);
      assert.deepEqual(finished.activities, [
        { kind: "command", label: "Check workspace", detail: '{"output":"Workspace ready"}' },
        { kind: "tool", label: "Saved edit", detail: '{"file":"example.txt"}' },
      ]);
      return finished;
    }

    const first = await run("antigravity");
    const second = await run("codex");
    await service.close();
    service = createApi(options);
    const third = await run("antigravity");
    const fourth = await run("codex");
    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    assert.equal(second.parentId, first.id);
    assert.equal(third.parentId, second.id);
    assert.equal(first.changes[0].additions, 1);
    assert.match(first.changes[0].patch, /^\+antigravity$/m);
    assert.match(second.changes[0].patch, /^\+codex$/m);
    assert.doesNotMatch(first.changes[0].patch, /^\+unstaged user work$/m);
    assert.equal(await git("ls-files", "--stage"), staged);
    assert.equal(seen.length, 2);
    for (const batch of seen) {
      assert.deepEqual(batch.filter(({ role }) => role === "assistant"), [
        { role: "assistant", text: "antigravity wrote a line" },
      ]);
    }
    assert.equal(inline.length, 1);
    assert.match(inline[0], /codex wrote a line/);
    assert.doesNotMatch(inline[0], /antigravity wrote a line/);
    assert.deepEqual(sessions, [
      { provider: "antigravity", requested: undefined, id: "antigravity-1" },
      { provider: "codex", requested: undefined, id: "codex-2" },
      { provider: "antigravity", requested: "antigravity-1", id: "antigravity-1" },
      { provider: "codex", requested: "codex-2", id: "codex-2" },
    ]);
    const responseLinks = await request(`/api/threads/${thread.id}/native-sessions`, {});
    assert.equal(responseLinks.status, 200);
    const links = await responseLinks.json() as NativeSessionLink[];
    assert.equal(links[0].nativeSessionId, "codex-2");
    assert.ok(links[0].resumeCommand.includes(`repo'"'"'s trailing space `));
    assert.match(links[0].resumeCommand, /codex resume 'codex-2'$/);
    assert.match(links[1].resumeCommand, /agy --conversation='antigravity-1'$/);
    const reopened = new Store(storage);
    assert.deepEqual(reopened.turns(thread.id), [first, second, third, fourth]);
    assert.deepEqual(reopened.providerSettings("codex"), configured);
    reopened.close();
  } finally {
    await service.close();
    const closed = once(server, "close");
    server.close();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
