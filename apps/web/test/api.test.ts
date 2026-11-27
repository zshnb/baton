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
import type { LoginState, Opened, Provider, ProviderSettings, ProvidersResponse, StreamMessage, Turn } from "../src/types.ts";

const exec = promisify(execFile);

test("opens a repository, streams approval and an edit, hands context to the next provider and persists the diff", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-web-test-"));
  const repo = join(directory, "repo with a trailing space ");
  const storage = join(directory, "data");
  await mkdir(repo);
  const git = async (...args: string[]) => (await exec("git", args, { cwd: repo })).stdout;
  await git("init", "--quiet", "--template=", "-b", "main");
  await writeFile(join(repo, "example.txt"), "staged user work\n");
  await git("add", "example.txt");
  const staged = await git("ls-files", "--stage");
  await appendFile(join(repo, "example.txt"), "unstaged user work\n");
  const seen: HistoryItem[] = [];
  const inline: string[] = [];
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
    async openSession(cwd) {
      let approval = Promise.withResolvers<boolean>();
      const session: HarnessSession = {
        nativeSessionId: kind,
        async setModel() {},
        async *startTurn(input) {
          if (input.inlineContext) inline.push(input.inlineContext);
          if (kind === "antigravity") {
            approval = Promise.withResolvers<boolean>();
            yield { kind: "approval", requestId: "approve", title: "Append test line", canAllow: true };
            if (!await approval.promise) throw new Error("Approval denied");
          }
          await appendFile(join(cwd, "example.txt"), kind + "\n");
          yield { kind: "assistant_text", text: `${kind} wrote a line` };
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
      if (kind === "codex") session.injectHistory = async (items) => { seen.push(...items); };
      return session;
    },
  });
  const service = createApi({ directory: storage, drivers: { codex: driver("codex"), antigravity: driver("antigravity") } });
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
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (pending + value).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            const event = JSON.parse(line) as StreamMessage;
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
      return finished;
    }

    const first = await run("antigravity");
    const second = await run("codex");
    const third = await run("antigravity");
    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    assert.equal(second.parentId, first.id);
    assert.equal(third.parentId, second.id);
    assert.equal(first.changes[0].additions, 1);
    assert.match(first.changes[0].patch, /^\+antigravity$/m);
    assert.match(second.changes[0].patch, /^\+codex$/m);
    assert.doesNotMatch(first.changes[0].patch, /^\+unstaged user work$/m);
    assert.equal(await git("ls-files", "--stage"), staged);
    assert.ok(seen.some(({ role, text }) => role === "assistant" && text === "antigravity wrote a line"));
    assert.equal(inline.length, 1);
    assert.match(inline[0], /codex wrote a line/);
    assert.doesNotMatch(inline[0], /antigravity wrote a line/);
    const reopened = new Store(storage);
    assert.deepEqual(reopened.turns(thread.id), [first, second, third]);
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
