import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, CodexDriver, NativeSessionUnavailableError } from "../src/index.ts";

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

test("Codex reopens the requested native thread with Baton approval policy", async () => {
  const driver = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
      if (method === "initialized") return;
      if (method !== "initialize") {
        assert.equal(method, "thread/resume");
        assert.equal(params.threadId, "native-codex-thread");
        assert.equal(params.excludeTurns, true);
        assert.equal(params.approvalsReviewer, "user");
        console.log(JSON.stringify({ id, result: { thread: { id: params.threadId } } }));
      }
    });
  `]);
  const session = await driver.openSession(process.cwd(), "native-codex-thread");
  try { assert.equal(session.nativeSessionId, "native-codex-thread"); }
  finally { await session.close(); }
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
