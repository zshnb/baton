import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import { turnReplySections } from "../src/turn-reply.ts";
import type { CommandOutputFrame, Opened, StreamMessage, Turn } from "../src/types.ts";

async function* messages<T>(response: Response): AsyncGenerator<T> {
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const lines = (pending + next.value).split("\n");
      pending = lines.pop()!;
      for (const line of lines) yield JSON.parse(line) as T;
    }
  } finally {
    await reader.cancel();
  }
}

test("streams Codex message boundaries, thinking and command output and steers the active native turn", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-live-turn-"));
  const codex = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    const send = (frame) => console.log(JSON.stringify(frame));
    const notify = (method, params) => send({ method, params: { threadId: "thread", turnId: "turn", ...params } });
    const command = { type: "commandExecution", id: "command", command: "printf test" };
    const tool = { type: "mcpToolCall", id: "tool", tool: "Lookup" };
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "thread/start") return send({ id, result: { thread: { id: "thread" } } });
      if (method === "project/list") return send({ id, result: { data: [] } });
      if (method === "initialize") return send({ id, result: {} });
      if (method === "turn/start") {
        assert.equal(params.input[0].text, "Do the work with $baton-fixture");
        assert.deepEqual(params.input[1], { type: "skill", name: "baton-fixture",
          path: require("node:path").join(process.cwd(), ".agents/skills/baton-fixture/SKILL.md") });
        send({ id, result: { turn: { id: "turn" } } });
        notify("turn/started", { turn: { id: "turn" } });
        notify("item/agentMessage/delta", { itemId: "first-progress", delta: "I will " });
        notify("item/agentMessage/delta", { itemId: "first-progress", delta: "investigate." });
        notify("item/agentMessage/delta", { itemId: "empty", delta: "" });
        notify("item/started", { item: command });
        notify("item/started", { item: tool });
        notify("item/started", { item: { ...tool, id: "other-tool" } });
        notify("item/commandExecution/outputDelta", { itemId: "command", delta: "live output" });
        notify("item/reasoning/textDelta", { itemId: "thought", delta: "raw reasoning" });
        notify("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 0, delta: "First thought." });
        return;
      }
      assert.equal(method, "turn/steer");
      assert.equal(params.threadId, "thread");
      assert.equal(params.expectedTurnId, "turn");
      assert.equal(params.input[0].type, "text");
      if (params.input[0].text === "Reject this") {
        notify("item/commandExecution/outputDelta", { itemId: "command", delta: " more output" });
        return send({ id, error: { code: -32600, message: "Rejected by fixture" } });
      }
      if (params.input[0].text === "Use the smaller solution") {
        notify("item/agentMessage/delta", { itemId: "second-progress", delta: "Found it." });
        setTimeout(() => send({ id, result: { turnId: "turn" } }), 25);
        return;
      }
      assert.equal(params.input[0].text, "Verify it with $baton-fixture");
      assert.deepEqual(params.input[1], { type: "skill", name: "baton-fixture",
        path: require("node:path").join(process.cwd(), ".agents/skills/baton-fixture/SKILL.md") });
      send({ id, result: { turnId: "turn" } });
      notify("item/commandExecution/outputDelta", { itemId: "command", delta: "x".repeat(17000) + "final output" });
      notify("item/completed", { item: { ...command, aggregatedOutput: "native output payload", exitCode: 0 } });
      notify("item/completed", { item: { ...tool, status: "completed" } });
      notify("item/completed", { item: { ...tool, id: "other-tool", status: "completed" } });
      notify("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 1, delta: "Second thought." });
      notify("item/agentMessage/delta", { itemId: "answer", delta: "Done.\\n\\n- Verified" });
      notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    });
  `]);
  const service = createApi({ directory, drivers: {
    codex, antigravity: new AntigravityDriver(), claude: new ClaudeDriver(), deepseek: new DeepSeekDriver([join(directory, "unused-dsh")]),
  } });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, body: unknown) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(body),
  });
  try {
    const scratch = await post("/scratch", {});
    assert.equal(scratch.status, 200);
    const { project, thread } = await scratch.json() as Opened;
    t.after(() => rm(project.path, { recursive: true, force: true }));
    const skill = join(project.path, ".agents/skills/baton-fixture");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: baton-fixture\n---\n");
    const events = messages<StreamMessage>(await post("/turns", {
      threadId: thread.id, provider: "codex", modelLabel: "Test", prompt: "Do the work with $baton-fixture",
    }));
    let turnId = "";
    let startedAt = 0;
    let streamedAnswer = "";
    for (let next = await events.next(); !next.done; next = await events.next()) {
      const event = next.value;
      if (event.type === "preparing") startedAt = event.startedAt;
      if (event.type === "turn") {
        assert.equal(event.turn.createdAt, startedAt);
        turnId = event.turn.id;
      }
      if (event.type === "text") streamedAnswer += event.text;
      if (event.type === "reasoning") {
        assert.equal(event.text, "First thought.");
        break;
      }
    }
    assert.ok(turnId);
    const route = `/turns/${turnId}`;
    const outputUrl = url + route + "/command-output?command=command";
    assert.equal((await fetch(outputUrl)).status, 403);
    const output = messages<CommandOutputFrame>(await fetch(outputUrl, { headers: { "X-Baton": "1" } }));
    assert.deepEqual((await output.next()).value, { mode: "replace", text: "live output", truncated: false, finished: false });
    assert.equal((await post(route + "/steer", { prompt: " " })).status, 400);
    assert.equal((await post(route + "/steer", { prompt: "Reject this" })).status, 409);
    assert.deepEqual((await output.next()).value, { mode: "append", text: " more output", truncated: false, finished: false });
    assert.equal((await post(route + "/steer", { prompt: "Use the smaller solution" })).status, 200);
    let finished: Turn | undefined;
    const tailEvents: StreamMessage[] = [];
    for (let next = await events.next(); !next.done; next = await events.next()) {
      const event = next.value;
      tailEvents.push(event);
      if (event.type === "text") streamedAnswer += event.text;
      if (event.type === "steer") break;
    }
    assert.equal(streamedAnswer, "I will investigate.\n\nFound it.");
    assert.equal((await post(route + "/steer", { prompt: "Verify it with $baton-fixture" })).status, 200);
    for await (const event of events) {
      tailEvents.push(event);
      if (event.type === "text") streamedAnswer += event.text;
      if (event.type === "finished") finished = event.turn;
    }
    assert.ok(finished);
    assert.ok(finished.completedAt && finished.completedAt >= startedAt);
    assert.equal(streamedAnswer, "I will investigate.\n\nFound it.\n\nDone.\n\n- Verified");
    assert.equal(finished.answer, streamedAnswer);
    assert.equal(finished.reasoning, "First thought.\n\nSecond thought.");
    const steers = tailEvents.filter((event) => event.type === "steer").map(({ message }) => message);
    assert.deepEqual(steers.map(({ prompt, answerOffset }) => [prompt, answerOffset]), [
      ["Use the smaller solution", "I will investigate.".length],
      ["Verify it with $baton-fixture", "I will investigate.\n\nFound it.".length],
    ]);
    assert.deepEqual(finished.steers, steers);
    assert.deepEqual(turnReplySections(finished).map(({ answer, steer }) => [answer, steer?.prompt]), [
      ["I will investigate.", "Use the smaller solution"],
      ["\n\nFound it.", "Verify it with $baton-fixture"],
      ["\n\nDone.\n\n- Verified", undefined],
    ]);
    assert.equal(finished.activities.length, 3);
    const lookups = finished.activities.filter(({ label }) => label === "Lookup");
    assert.deepEqual(lookups.map(({ activityId, detail }) => [activityId, JSON.parse(detail!).status]), [
      ["tool", "completed"], ["other-tool", "completed"],
    ]);
    assert.doesNotMatch(JSON.stringify(finished), /live output|final output|native output payload|raw reasoning/);
    const finalTail = (await output.next()).value;
    assert.ok(finalTail?.mode === "replace" && finalTail.finished && finalTail.truncated && finalTail.text.endsWith("final output"));
    assert.equal((await output.next()).done, true);
    assert.equal((await post(route + "/steer", { prompt: "Too late" })).status, 404);
    const store = new Store(directory);
    try {
      assert.deepEqual(store.turns(thread.id), [finished]);
      const legacyActivities = finished.activities.flatMap(({ activityId, ...activity }) => activityId
        ? [{ ...activity, detail: JSON.stringify({ phase: "started", id: activityId }) }, activity]
        : [activity]);
      store.finish({ ...finished, activities: legacyActivities });
      assert.deepEqual(store.turn(finished.id)?.activities, finished.activities.map(({ activityId: _, ...activity }) => activity));
    } finally {
      store.close();
    }
  } finally {
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
