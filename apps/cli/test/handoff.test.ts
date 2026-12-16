import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AntigravityDriver, CodexDriver } from "@baton/harness";
import { runHandoff } from "../src/handoff.ts";

test("replays bidirectional approvals, questions, MCP history pulls on cold and warm sessions", { timeout: 5_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "baton-replay-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fixture = (name: string) => fileURLToPath(new URL(`../../../packages/harness/test/${name}`, import.meta.url));
  const agy = new AntigravityDriver([process.execPath, fixture("replay.mjs"), fixture("fixtures/antigravity.json")]);
  const codex = new CodexDriver([process.execPath, fixture("replay.mjs"), fixture("fixtures/codex.json")]);
  const counts = { approvals: 0, questions: 0, changes: 0 };
  const commandOutput: string[] = [];
  const nativeIds: string[] = [];
  const lines = ["producer=antigravity", "reviewer=codex", "finisher=antigravity"];
  await runHandoff({
    cwd,
    drivers: { antigravity: agy, codex },
    signal: t.signal,
    models: { antigravity: "gemini-test-high", codex: "codex-test" },
    onEvent(event, session) {
      if (event.kind === "approval") {
        counts.approvals++;
        assert.ok(event.canAllow);
        assert.notEqual(event.title, "Baton history fixture");
        if (event.title === "Other MCP server") assert.match(event.detail ?? "", /other_server/);
        else if (session.nativeSessionId === "agy-session") assert.match(event.detail ?? "", /producer=antigravity/);
        assert.throws(() => session.respondApproval("stale", "allow"), /no longer pending/);
        session.respondApproval(event.requestId, "allow");
        assert.throws(() => session.respondApproval(event.requestId, "allow"), /no longer pending/);
      }
      if (event.kind === "question") {
        counts.questions++;
        const [question] = event.questions;
        assert.throws(() => session.respondUserInput(event.requestId, { [question.id]: ["invalid"] }), /Invalid answer/);
        if (question.id === "q1") {
          assert.equal(event.questions[2].multiple, true);
          session.respondUserInput(event.requestId, { q1: ["1"], q2: ["1", "2"] });
        } else session.respondUserInput(event.requestId, { [question.id]: [question.options![0].id] });
      }
      if (event.kind === "assistant_text") assert.ok(!event.text.includes("irrelevant"));
      if (event.kind === "command_output") commandOutput.push(event.text);
      if ("label" in event) assert.notEqual(event.label, "Baton history fixture");
      if (event.kind === "file_change") counts.changes++;
      if (event.kind === "done") nativeIds.push(session.nativeSessionId);
    },
    async checkpoint(index) {
      assert.equal(await readFile(join(cwd, "baton-poc.txt"), "utf8"), lines.slice(0, index + 1).join("\n") + "\n");
      return { changes: [{ path: "baton-poc.txt", additions: 1, deletions: 0, binary: false, patch: "" }] };
    },
  });
  assert.deepEqual(nativeIds, ["agy-session", "codex-thread", "agy-session"]);
  assert.deepEqual(counts, { approvals: 3, questions: 4, changes: 1 });
  assert.deepEqual(commandOutput, ["done"]);
});
