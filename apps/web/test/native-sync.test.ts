import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, CodexDriver, formatTurnPrompt, NativeSessionActiveWriterError, NativeSessionUnavailableError, type HarnessDriver, type HarnessSession, type HistoryItem, type NativeTranscriptTurn } from "@baton/harness";
import type { NativeSessionRecord, NativeSyncResult, Opened, Provider, StreamMessage, Thread, Turn } from "../src/types.ts";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";

test("Codex sync restores message boundaries in older replies and imports new replies with paragraphs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-codex-sync-"));
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const { project, thread } = store.openProject({ name: "Fixture", path: directory, branch: "main" });
  const session: NativeSessionRecord = {
    threadId: thread.id, provider: "codex", profile: "fixture", nativeSessionId: "native", throughTurnId: null,
  };
  const parts = ["I will investigate.", "Found it.", "Fixed.\n\n- Verified"];
  const oldAnswer = parts.join("");
  const answer = parts.join("\n\n");
  const steer = { id: randomUUID(), prompt: "Use the smaller solution", createdAt: Date.now() };
  const keys = ["linked", "unlinked", "imported", "new"];
  const existingIds: string[] = [];
  for (const key of keys.slice(0, 2)) {
    const turn: Turn = {
      id: randomUUID(), parentId: existingIds.at(-1) ?? null, threadId: thread.id,
      provider: "codex", model: "", modelLabel: "Fixture", prompt: key,
      answer: key === "linked" ? answer : oldAnswer, status: "completed",
      ...(key === "linked" && { steers: [steer] }),
      activities: [], changes: [], error: null, createdAt: Date.now(), completedAt: Date.now(),
    };
    assert.equal(store.start(turn, project.id), true);
    store.finish(turn, session, { wirePrompt: key === "linked" ? key + "\n" + steer.prompt : key, nativeKey: key === "linked" ? key : undefined });
    existingIds.push(turn.id);
  }
  assert.equal(store.mergeNativeHistory(session, [{ key: "imported", prompt: "imported", answer: oldAnswer }]), 1);
  const imported = store.turns(thread.id).at(-1)!;
  const data = keys.map((key) => ({
    id: key, status: "completed", items: [
      { type: "userMessage", content: [{ type: "text", text: key }] },
      { type: "agentMessage", phase: "commentary", text: parts[0] },
      ...(key === "linked" ? [{ type: "userMessage", content: [{ type: "text", text: steer.prompt }] }] : []),
      { type: "agentMessage", phase: "commentary", text: parts[1] },
      { type: "agentMessage", phase: "final_answer", text: parts[2] },
    ],
  }));
  const driver = new CodexDriver([process.execPath, "-e", `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialized") return;
      const result = method === "thread/turns/list" ? { data: ${JSON.stringify(data)} } : {};
      console.log(JSON.stringify({ id, result }));
    });
  `]);
  const history = await driver.readNativeHistory(directory, session.nativeSessionId);
  assert.deepEqual(history.map((turn) => turn.answer), keys.map(() => answer));
  assert.equal(store.mergeNativeHistory(session, history), keys.length);
  const turns = store.turns(thread.id);
  assert.deepEqual(turns.map((turn) => turn.answer), keys.map(() => answer));
  assert.deepEqual(turns[0].steers, [{ ...steer, answerOffset: parts[0].length }]);
  assert.deepEqual(turns.slice(0, 3).map((turn) => turn.id), [...existingIds, imported.id]);
  assert.equal(store.nativeSession(thread.id, "codex", session.profile)?.throughTurnId, existingIds[1]);
  assert.equal(store.mergeNativeHistory(session, history), 0);
});

test("Antigravity history sync keeps interrupted retries and genuine native messages distinct", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-retry-sync-"));
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const { project, thread } = store.openProject({ name: "Fixture", path: directory, branch: "main" });
  const session: NativeSessionRecord = {
    threadId: thread.id, provider: "antigravity", profile: "fixture", nativeSessionId: "native", throughTurnId: null,
  };
  store.saveNativeSession(session);
  const prompt = "Continue the UI proposal";
  const inlineContext = 'Prior turns from the same thread (JSON):\n[{"role":"assistant","text":"Earlier reply."}]';
  const wirePrompt = formatTurnPrompt({ prompt, inlineContext });
  const append = (prompt: string, answer: string, status: Turn["status"], wire = prompt) => {
    const turn: Turn = {
      id: randomUUID(), parentId: store.turns(thread.id).at(-1)?.id ?? null, threadId: thread.id,
      provider: "antigravity", model: "", modelLabel: "Fixture", prompt, answer, status,
      activities: [], changes: [], error: null, createdAt: Date.now(), completedAt: Date.now(),
    };
    assert.equal(store.start(turn, project.id), true);
    store.finish(turn, session, { wirePrompt: wire });
    return turn.id;
  };
  append(prompt, "", "interrupted", wirePrompt);
  const completed = append(prompt, "Proposal", "completed", wirePrompt);
  append("Continue implementation", "Partial answer", "interrupted");
  assert.equal(store.nativeSession(thread.id, "antigravity", session.profile)?.throughTurnId, completed);
  append("Continue implementation", "Full answer", "completed");
  assert.equal(store.mergeNativeHistory(session, [
    { key: "position-4", prompt: "Old attemptOld native request", answer: "Native reply" },
  ]), 1);

  const driver = new AntigravityDriver([process.execPath, "-e", `
    const send = (value) => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        return;
      }
      if (method !== "session/load") throw new Error(method);
      const update = (sessionUpdate, text, messageId) => send({
        method: "session/update",
        params: { sessionId: params.sessionId, update: { sessionUpdate, messageId, content: { type: "text", text } } },
      });
      for (const [kind, text, messageId] of ${JSON.stringify([
        ["user", wirePrompt], ["thought", "Interrupted before replying"], ["user", wirePrompt], ["agent", "Proposal"],
        ["user", "Continue implementation"], ["agent", "Partial answer"],
        ["user", "Continue implementation"], ["agent", "Full answer"],
        ["user", "Old attempt"], ["user", "Old native request"], ["agent", "Native reply"],
        ["user", "Split native", "split"], ["user", " request", "split"], ["agent", "Same reply"],
        ["user", "Split native request"], ["agent", "Same reply"],
      ])}) {
        update(kind === "thought" ? "agent_thought_chunk" : kind + "_message_chunk", text, messageId);
      }
      send({ id, result: {} });
    });
  `]);
  const history = await driver.readNativeHistory(directory, session.nativeSessionId);
  assert.equal(history[0].prompt, wirePrompt);
  assert.equal(history[0].legacyCombinedPrompt, wirePrompt + wirePrompt);
  assert.equal(store.mergeNativeHistory(session, history), 2);
  assert.deepEqual(store.turns(thread.id).map(({ prompt }) => prompt), [
    prompt, prompt, "Continue implementation", "Continue implementation", "Old attemptOld native request",
    "Split native request", "Split native request",
  ]);
  assert.equal(store.mergeNativeHistory(session, history), 0);
});

test("sending continues past a Codex writer lock without replaying the message or inherited history", async (t) => {
  const storage = await mkdtemp(join(tmpdir(), "baton-fork-test-"));
  const history = new Map<string, NativeTranscriptTurn[]>();
  const started: { session: string; prompt: string; images?: number }[] = [];
  const attempts: string[] = [];
  const injected: HistoryItem[][] = [];
  let locked: string | undefined;
  let running = false;
  let unavailable = false;
  let forkSupported = true;
  let editDuringFork = false;
  function session(id: string): HarnessSession {
    const transcript = history.get(id) ?? [];
    history.set(id, transcript);
    return {
      nativeSessionId: id,
      async setModel() {},
      async injectHistory(items) { injected.push(items); },
      async *startTurn(input) {
        started.push({ session: id, prompt: input.prompt, images: input.images?.length });
        const key = randomUUID();
        const answer = "Reply to " + input.prompt;
        transcript.push({ key, prompt: input.prompt, answer });
        yield { kind: "assistant_text", text: answer };
        yield { kind: "done", status: "completed", nativeTurnId: key };
      },
      respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() {},
    };
  }
  const codex: HarnessDriver = {
    kind: "codex",
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async readNativeHistory(_cwd, id) {
      if (running) throw new Error("Finish the running turn in Codex before syncing it.");
      if (unavailable) throw new NativeSessionUnavailableError("History unavailable");
      return history.get(id)!;
    },
    async openSession(_cwd, id) {
      if (id && id === locked) throw new NativeSessionActiveWriterError("Active writer");
      return session(id ?? randomUUID());
    },
    async forkSession(cwd, id, lastTurnId) {
      attempts.push(lastTurnId);
      if (!forkSupported) return;
      if (editDuringFork) await writeFile(join(cwd, "external-edit.txt"), "An external writer changed the workspace");
      const forkId = randomUUID();
      const source = history.get(id)!;
      const boundary = source.findIndex(({ key }) => key === lastTurnId);
      assert.ok(boundary >= 0);
      history.set(forkId, source.slice(0, boundary + 1));
      return session(forkId);
    },
  };
  const service = createApi({ directory: storage, drivers: {
    codex, antigravity: { ...codex, kind: "antigravity" }, claude: { ...codex, kind: "claude" }, deepseek: { ...codex, kind: "deepseek" },
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  t.after(async () => { await service.close(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  t.after(() => rm(storage, { recursive: true, force: true }));
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const request = (path: string, payload: unknown = {}) => fetch(`http://127.0.0.1:${addr.port}/api${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-baton": "1" }, body: JSON.stringify(payload),
  });
  const { thread, project } = await (await request("/scratch")).json() as Opened;
  t.after(() => rm(project.path, { recursive: true, force: true }));
  const threadPath = `/threads/${thread.id}`;
  const send = (prompt: string, extra = {}) => request("/turns", { threadId: thread.id, provider: "codex", modelLabel: "Fixture", prompt, ...extra });
  assert.match(await (await send("Original turn")).text(), /"status":"completed"/);
  const originalId = started[0].session;
  const external = { key: randomUUID(), prompt: "External turn", answer: "External answer" };
  history.get(originalId)!.push(external);
  locked = originalId;

  running = true;
  assert.equal((await send("Blocked while running")).status, 502);
  running = false;
  unavailable = true;
  assert.match(await (await send("Blocked without history")).text(), /could not verify/);
  unavailable = false;
  editDuringFork = true;
  assert.match(await (await send("Blocked by an external edit")).text(), /workspace changed/);
  editDuringFork = false;
  assert.equal(started.length, 1);

  const images = [{ name: "pixel.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2sAAAAASUVORK5CYII=" }];
  assert.match(await (await send("Resume on send", { images })).text(), /original history/);
  assert.deepEqual(attempts, [external.key, external.key]);
  assert.equal(started.length, 2);
  const forkId = started[1].session;
  assert.notEqual(forkId, originalId);
  assert.deepEqual(started[1], { session: forkId, prompt: "Resume on send", images: 1 });
  assert.equal(injected.length, 0);
  const synced = await (await request(`${threadPath}/sync-native`)).json() as NativeSyncResult;
  assert.equal(synced.changed, 0);
  assert.equal(synced.turns.filter(({ external }) => external).length, 1);

  await (await request(`${threadPath}/native-sessions`)).text();
  locked = forkId;
  forkSupported = false;
  assert.match(await (await send("Use stored Baton history")).text(), /recent Baton history/);
  assert.equal(started.length, 3);
  assert.notEqual(started[2].session, forkId);
  assert.deepEqual(injected[0].filter(({ role }) => role === "user").map(({ text }) => text),
    ["Original turn", "External turn", "Resume on send\n[Images were attached to this message.]"]);
  assert.equal(history.get(originalId)!.length, 2);
});

test("imports external turns on focus and before send, then hands them to the other agent once", { timeout: 15_000 }, async () => {
  const storage = await mkdtemp(join(tmpdir(), "baton-sync-test-"));
  const antigravityPlan = "Antigravity plan opening\n" + "a".repeat(5_000) + "\ncrystal lake";
  const codexPlan = "Codex plan opening\n" + "b".repeat(5_000) + "\nCodex plan conclusion";
  const histories: Record<Provider, NativeTranscriptTurn[]> = { codex: [], antigravity: [], claude: [], deepseek: [] };
  const injected: HistoryItem[][] = [];
  const inline: string[] = [];
  const resumed: string[] = [];
  let codexDeleted = false;
  const deletion = { started: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
  let pendingRead: { started: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async deleteNativeSession(_cwd, id) {
      if (codexDeleted && id === "codex-native") throw new NativeSessionUnavailableError("Already deleted");
      assert.equal(id, kind === "codex" ? "codex-replacement" : "antigravity-native");
      deletion.started.resolve();
      await deletion.released.promise;
    },
    async readNativeHistory(_cwd, id) {
      if (codexDeleted && id === "codex-native") throw new NativeSessionUnavailableError("thread not loaded");
      assert.equal(id, kind === "codex" && codexDeleted ? "codex-replacement" : kind + "-native");
      if (kind === "codex" && pendingRead) {
        pendingRead.started.resolve();
        await pendingRead.released.promise;
      }
      return structuredClone(histories[kind]);
    },
    async openSession(_cwd, id) {
      if (id) resumed.push(id);
      if (codexDeleted && id === "codex-native") throw new NativeSessionUnavailableError("no rollout found for thread id");
      const replacing = kind === "codex" && codexDeleted;
      if (replacing && !id) histories.codex = [];
      return {
        nativeSessionId: replacing ? "codex-replacement" : kind + "-native",
        async setModel() {},
        injectHistory: kind === "codex" ? async (items) => { injected.push(items); } : undefined,
        async *startTurn(input) {
          if (input.inlineContext) inline.push(input.inlineContext);
          const key = String(histories[kind].length + 1);
          const answer = input.prompt === "Use the updated reply" ? codexPlan : "Reply to " + input.prompt;
          histories[kind].push({ key, prompt: formatTurnPrompt(input), answer });
          yield { kind: "assistant_text", text: answer };
          yield { kind: "done", status: "completed", nativeTurnId: kind === "codex" ? key : undefined };
        },
        respondApproval() {},
        respondUserInput() {},
        async interrupt() {},
        async close() {},
      };
    },
  });
  const service = createApi({ directory: storage, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const request = (path: string, payload: unknown) => fetch(`http://127.0.0.1:${addr.port}/api${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-baton": "1" }, body: JSON.stringify(payload),
  });
  let cwd: string | undefined;
  try {
    const { thread, project } = await (await request("/scratch", {})).json() as Opened;
    cwd = project.path;
    const sync = async () => {
      const response = await request(`/threads/${thread.id}/sync-native`, {});
      assert.equal(response.status, 200);
      return response.json() as Promise<NativeSyncResult>;
    };
    async function run(provider: Provider, prompt: string) {
      const response = await request("/turns", { threadId: thread.id, provider, modelLabel: "Fixture", prompt });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const messages = body.trim().split("\n").map((line) => JSON.parse(line) as StreamMessage);
      assert.ok(messages.some((item) => item.type === "finished" && item.turn.status === "completed"));
      return messages;
    }
    await run("codex", "Baton Codex");
    await run("antigravity", "Baton Antigravity");
    histories.codex.push({ key: "2", prompt: "External Codex prompt", answer: "opal leaf" });
    const focused = await sync();
    assert.equal(focused.changed, 1);
    assert.equal(focused.turns.filter((turn) => turn.external).length, 1);
    assert.equal((await sync()).changed, 0);
    await run("codex", "Codex after focus");
    assert.ok(resumed.includes("codex-native"));
    assert.ok(injected[0].some(({ text }) => text.includes("Baton Antigravity")));
    assert.ok(!injected[0].some(({ text }) => text.includes("opal leaf")));

    for (const key of ["2", "3"]) histories.antigravity.push({ key, prompt: "Same external prompt", answer: antigravityPlan });
    const messages = await run("codex", "Switch from the external agent");
    const preflight = messages.find((item) => item.type === "history");
    assert.ok(preflight?.type === "history");
    assert.equal(preflight.turns.filter((turn) => turn.external).length, 3);
    assert.deepEqual(injected.at(-1)?.filter(({ role }) => role === "assistant").map(({ text }) => text),
      [antigravityPlan.slice(-4_000), antigravityPlan]);
    assert.equal((await sync()).changed, 0);

    histories.antigravity[2].answer += " at dusk";
    assert.equal((await sync()).changed, 1);
    await run("codex", "Use the updated reply");
    assert.ok(injected.at(-1)?.some(({ text }) => text.endsWith("crystal lake at dusk")));
    await run("antigravity", "Switch to Antigravity");
    assert.ok(inline.at(-1)?.includes("opal leaf"));
    assert.ok(!inline.at(-1)?.includes("crystal lake"));
    const handedOff = JSON.parse(inline.at(-1)!.split("\n")[1]) as HistoryItem[];
    assert.deepEqual(handedOff.at(-1), { role: "assistant", text: codexPlan });
    const final = await sync();
    assert.equal(final.changed, 0);
    assert.equal(final.turns.filter((turn) => turn.external).length, 3);

    codexDeleted = true;
    assert.deepEqual((await sync()).turns, final.turns);
    await run("antigravity", "Continue after Codex was deleted");
    const recovered = await run("codex", "Continue in the replacement Codex session");
    assert.ok(recovered.some((message) => message.type === "finished" &&
      message.turn.activities.some(({ label }) => label === "Replaced unavailable native session")));
    assert.ok(injected.at(-1)?.some(({ text }) => text === "opal leaf"));
    assert.ok(injected.at(-1)?.some(({ text }) => text === "Continue after Codex was deleted"));
    assert.equal((await sync()).changed, 0);

    const other = await (await request("/threads", { projectId: project.id })).json() as Thread;
    const syncOther = () => request(`/threads/${other.id}/sync-native`, {});
    pendingRead = { started: Promise.withResolvers(), released: Promise.withResolvers() };
    histories.codex.push({ key: "external", prompt: "External turn during deletion", answer: "Unmerged" });
    const inProgress = sync();
    await pendingRead.started.promise;
    const busy = await syncOther();
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).code, "repository_busy");
    const deleted = request(`/threads/${thread.id}/delete`, {});
    pendingRead.released.resolve();
    assert.equal((await inProgress).changed, 1);
    assert.equal((await syncOther()).status, 200);
    await deletion.started.promise;
    const deleting = await request(`/threads/${thread.id}/sync-native`, {});
    assert.equal(deleting.status, 409);
    assert.equal((await deleting.json()).code, undefined);
    deletion.released.resolve();
    assert.equal((await deleted).status, 200);
  } finally {
    pendingRead?.released.resolve();
    deletion.released.resolve();
    await service.close();
    const closed = once(server, "close");
    server.close();
    await closed;
    if (cwd) await rm(cwd, { recursive: true, force: true });
    await rm(storage, { recursive: true, force: true });
  }
});
