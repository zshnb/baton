import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AntigravityDriver, CodexDriver, NativeSessionActiveWriterError, NativeSessionReferencedError, NativeSessionUnavailableError } from "../src/index.ts";

test("Codex deletion tolerates a missing rollout and identifies forks and active writers", async () => {
  const nativeId = randomUUID();
  const referencedId = randomUUID();
  const busyId = randomUUID();
  const driver = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }));
      assert.equal(method, "thread/delete");
      assert.ok(${JSON.stringify([nativeId, referencedId, busyId])}.includes(params.threadId));
      const message = params.threadId === ${JSON.stringify(referencedId)}
        ? "cannot delete thread " + params.threadId + ": forked history still references it"
        : params.threadId === ${JSON.stringify(busyId)} ? "thread " + params.threadId + " already has an active writer"
        : "no rollout found for thread id " + params.threadId;
      console.log(JSON.stringify({ id, error: { code: -32600, message } }));
    });
  `]);
  await driver.deleteNativeSession(process.cwd(), nativeId);
  await assert.rejects(driver.deleteNativeSession(process.cwd(), referencedId), NativeSessionReferencedError);
  await assert.rejects(driver.deleteNativeSession(process.cwd(), busyId), NativeSessionActiveWriterError);
});

test("Antigravity deletes only the linked local transcript, summary, search index and artifacts", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "baton-agy-delete-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const id = randomUUID();
  const otherId = randomUUID();
  const index = join(profile, "conversation_summaries.db");
  const transcript = (id: string) => join(profile, "conversations", `${id}.db`);
  const artifact = join(profile, "brain", id);
  const annotation = join(profile, "annotations", `${id}.pbtxt`);
  await mkdir(join(profile, "conversations"));
  await mkdir(artifact, { recursive: true });
  await mkdir(join(profile, "annotations"));
  await writeFile(annotation, "title: \"Fixture\"");
  await writeFile(join(artifact, "artifact.md"), "Fixture");
  using summaries = new DatabaseSync(index);
  summaries.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY);
  `);
  for (const nativeId of [id, otherId]) {
    using db = new DatabaseSync(transcript(nativeId));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY);");
    for (const table of ["conversation_summaries", "conversations_fts", "conversation_parents"]) {
      summaries.prepare(`INSERT INTO ${table} VALUES (?)`).run(nativeId);
    }
  }
  const driver = new AntigravityDriver([process.execPath], profile);
  await assert.rejects(driver.deleteNativeSession(profile, "../unrelated"), /valid conversation ID/);
  await driver.deleteNativeSession(profile, id);
  await driver.deleteNativeSession(profile, id);
  for (const path of [transcript(id), artifact, annotation]) await assert.rejects(access(path), { code: "ENOENT" });
  await access(transcript(otherId));
  for (const table of ["conversation_summaries", "conversations_fts", "conversation_parents"]) {
    assert.deepEqual(summaries.prepare(`SELECT conversation_id FROM ${table}`).all().map((row) => row.conversation_id), [otherId]);
  }
});

test("Codex creates new Baton threads in the existing project with the same directory", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "baton-codex-project-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const alias = join(scratch, "workspace-alias");
  const root = await realpath(process.cwd());
  await symlink(root, alias, "junction");
  const driver = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      let result = {};
      if (method === "project/list") {
        result = params.cursor
          ? { data: [{ id: "matching-project", roots: [{ path: ${JSON.stringify(alias)} }] }], nextCursor: null }
          : { data: [{ id: "other-project", roots: [{ path: process.cwd() + "-other" }] }], nextCursor: "page-2" };
      }
      if (method === "thread/start") {
        assert.equal(params.projectId, "matching-project");
        assert.equal(params.cwd, ${JSON.stringify(root)});
        assert.equal(params.ephemeral, false);
        result = { thread: { id: "new-native-codex-thread" } };
      }
      console.log(JSON.stringify({ id, result }));
    });
  `]);
  const session = await driver.openSession(alias);
  try { assert.equal(session.nativeSessionId, "new-native-codex-thread"); }
  finally { await session.close(); }
});

test("Codex resumes the same native thread with the chosen permission mode", async () => {
  for (const mode of ["auto", "full-access"] as const) {
    const driver = new CodexDriver([process.execPath, "-e", `
      const assert = require("node:assert/strict");
      const full = ${mode === "full-access"};
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialized") return;
        if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }));
        assert.equal(method, "thread/resume");
        assert.equal(params.threadId, "native-codex-thread");
        assert.equal(params.excludeTurns, true);
        assert.equal(params.sandbox, full ? "danger-full-access" : "workspace-write");
        assert.equal(params.approvalPolicy, full ? "never" : "on-request");
        assert.equal(params.approvalsReviewer, full ? undefined : "user");
        console.log(JSON.stringify({ id, result: { thread: { id: params.threadId } } }));
      });
    `]);
    const session = await driver.openSession(process.cwd(), "native-codex-thread", mode);
    try { assert.equal(session.nativeSessionId, "native-codex-thread"); }
    finally { await session.close(); }
  }
});

test("Codex restores an archived thread only on explicit retry", async () => {
  const driver = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    let archived = true;
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }));
      assert.equal(params.threadId, "original");
      if (method === "thread/resume" && archived) {
        return console.log(JSON.stringify({ id, error: { code: -32600, message: "session original is archived. Restore it first." } }));
      }
      assert.equal(method, archived ? "thread/unarchive" : "thread/resume");
      archived = false;
      console.log(JSON.stringify({ id, result: { thread: { id: "original" } } }));
    });
  `]);
  await assert.rejects(driver.openSession(process.cwd(), "original"), /is archived/);
  const session = await driver.openSession(process.cwd(), "original", "auto", { restoreArchived: true });
  try { assert.equal(session.nativeSessionId, "original"); }
  finally { await session.close(); }
});

test("Codex identifies an active writer and can fork through a completed turn", async () => {
  const driver = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const send = (body) => console.log(JSON.stringify({ id, ...body }));
      if (method === "initialized") return;
      if (method === "initialize") return send({ result: {} });
      if (method === "thread/turns/list") {
        assert.equal(params.threadId, "fork");
        assert.equal(params.limit, 1);
        return send({ result: { data: [{ id: "completed-turn", status: "completed" }] } });
      }
      assert.equal(params.threadId, "original");
      if (method === "thread/resume") {
        return send({ error: { code: -32600, message: "thread original already has an active writer" } });
      }
      assert.equal(method, "thread/fork");
      assert.equal(params.sandbox, "workspace-write");
      assert.equal(params.approvalPolicy, "on-request");
      assert.equal(params.ephemeral, false);
      const { lastTurnId } = params;
      if (lastTurnId === "unsupported") return send({ error: { code: -32601, message: "Unsupported method" } });
      assert.ok(["completed-turn", "ignored-cutoff"].includes(lastTurnId));
      send({ result: { thread: { id: "fork" } } });
    });
  `]);
  await assert.rejects(driver.openSession(process.cwd(), "original"), NativeSessionActiveWriterError);
  const session = await driver.forkSession(process.cwd(), "original", "completed-turn", "auto");
  assert.ok(session);
  try { assert.equal(session.nativeSessionId, "fork"); }
  finally { await session.close(); }
  assert.equal(await driver.forkSession(process.cwd(), "original", "unsupported", "auto"), undefined);
  assert.equal(await driver.forkSession(process.cwd(), "original", "ignored-cutoff", "auto"), undefined);
});

test("Antigravity resumes through ACP and uses load only when needed", async () => {
  for (const mode of ["resume", "load", "missing"]) {
    const driver = new AntigravityDriver([process.execPath, "-e", `
      const assert = require("node:assert/strict");
      const mode = ${JSON.stringify(mode)};
      let ready = false;
      let attemptedResume = false;
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        let result = {};
        let error;
        if (method === "initialize") {
          result = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: mode === "load" ? {} : { resume: {} } } };
        } else {
          assert.equal(params.sessionId, "native-agy-session");
          if (method === "session/resume") {
            assert.notEqual(mode, "load");
            attemptedResume = true;
            if (mode === "missing") error = { code: -32603, message: "Failed to read session; retry, or load it with session/load" };
            else ready = true;
          } else if (method === "session/load") {
            assert.ok(mode === "load" || (mode === "missing" && attemptedResume));
            if (mode === "missing") error = { code: -32002, message: "Session not found" };
            else ready = true;
          } else {
            assert.equal(method, "session/set_mode");
            assert.equal(params.modeId, "default");
            assert.equal(ready, true);
          }
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }));
      });
    `]);
    if (mode === "missing") {
      await assert.rejects(driver.openSession(process.cwd(), "native-agy-session"), NativeSessionUnavailableError);
    } else {
      const session = await driver.openSession(process.cwd(), "native-agy-session");
      try { assert.equal(session.nativeSessionId, "native-agy-session"); }
      finally { await session.close(); }
    }
  }
});

test("Antigravity keeps long approvals manual in Auto and opens Full Access with native flags", { timeout: 5_000 }, async () => {
  const rawInput = { Path: "style.css", Content: "x".repeat(9_000) };
  for (const mode of ["auto", "full-access"] as const) {
    const driver = new AntigravityDriver([process.execPath, "-e", `
      const assert = require("node:assert/strict");
      const full = ${mode === "full-access"};
      assert.equal(process.argv.includes("--sandbox"), !full);
      assert.equal(process.argv.includes("--dangerously-skip-permissions"), full);
      const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
      let turnId;
      let currentModeId = full ? "auto" : "default";
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params, result } = JSON.parse(line);
        if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
        if (method === "session/new") send({ id, result: { sessionId: "test", modes: {
          currentModeId, availableModes: [{ id: "default" }, { id: "auto" }],
        } } });
        if (method === "session/set_mode") {
          currentModeId = params.modeId;
          send({ id, result: {} });
        }
        if (method === "session/prompt") {
          assert.equal(currentModeId, full ? "default" : "auto");
          send({ method: "session/update", params: {
            sessionId: "test", update: { sessionUpdate: "usage_update", used: 12_000, size: 100_000 },
          } });
          if (full) return send({ id, result: { stopReason: "end_turn" } });
          turnId = id;
          for (const offered of [true, false]) send({ id: offered ? 100 : 101, method: "session/request_permission", params: {
            sessionId: "test", toolCall: { toolCallId: String(offered), rawInput: ${JSON.stringify(rawInput)} },
            options: [{ kind: "reject_once", name: "Deny", optionId: "deny" },
              ...(offered ? [{ kind: "allow_once", name: "Allow once", optionId: "once" }] : [])],
          } });
        }
        if (id === 100 || id === 101) {
          assert.equal(result.outcome.optionId, id === 100 ? "once" : "deny");
          if (id === 101) send({ id: turnId, result: { stopReason: "end_turn" } });
        }
      });
    `, "--", "--sandbox"]);
    const session = await driver.openSession(process.cwd(), undefined, mode);
    const approvals: boolean[] = [];
    const contextReadings: unknown[] = [];
    try {
      for await (const event of session.startTurn({ prompt: "Update styling" })) {
        if (event.kind === "context_usage") contextReadings.push(event.usage);
        if (event.kind !== "approval") continue;
        assert.deepEqual(JSON.parse(event.detail!), rawInput);
        approvals.push(event.canAllow);
        if (!event.canAllow) assert.throws(() => session.respondApproval(event.requestId, "allow"), /unavailable/);
        session.respondApproval(event.requestId, event.canAllow ? "allow" : "deny");
      }
      assert.deepEqual(approvals, mode === "auto" ? [true, false] : []);
      assert.deepEqual(contextReadings, [{ usedTokens: 12_000, contextWindow: 100_000 }]);
    } finally { await session.close(); }
  }
});
