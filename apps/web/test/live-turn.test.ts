import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, PiDriver } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import { turnReplySections } from "../src/turn-reply.ts";
import type { CommandOutputFrame, Opened, StreamMessage, ThreadView, Turn } from "../src/types.ts";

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
  const nativeSessionId = "019bc000-0000-7000-8000-000000000001";
  const codexHome = join(directory, "codex");
  const codex = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    const send = (frame) => console.log(JSON.stringify(frame));
    const threadId = ${JSON.stringify(nativeSessionId)};
    const notify = (method, params) => send({ method, params: { threadId, turnId: "turn", ...params } });
    const command = { type: "commandExecution", id: "command", command: "printf test" };
    const tool = { type: "mcpToolCall", id: "tool", tool: "Lookup" };
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "thread/start") return send({ id, result: { thread: { id: threadId } } });
      if (method === "project/list") return send({ id, result: { data: [] } });
      if (method === "initialize") return send({ id, result: {} });
      if (method === "turn/start") {
        assert.match(params.input[0].text, /^\\[Baton preview capability\\]\\n/);
        assert.ok(params.input[0].text.endsWith("\\n\\nCurrent request:\\nDo the work with $baton-fixture"));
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
      assert.equal(params.threadId, threadId);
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
      notify("thread/tokenUsage/updated", { tokenUsage: {
        last: { totalTokens: 45_000 }, total: { totalTokens: 320_000 }, modelContextWindow: 200_000,
      } });
      notify("thread/tokenUsage/updated", { turnId: "old-turn", tokenUsage: {
        last: { totalTokens: 9_000 }, modelContextWindow: 200_000,
      } });
      notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    });
  `, "--"], codexHome);
  const service = createApi({ directory, drivers: {
    codex, antigravity: new AntigravityDriver(), claude: new ClaudeDriver(), deepseek: new DeepSeekDriver([join(directory, "unused-dsh")]), pi: new PiDriver([join(directory, "unused-pi")]),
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
    assert.deepEqual(finished.contextUsage, { usedTokens: 45_000, contextWindow: 200_000 });
    assert.deepEqual(tailEvents.filter(({ type }) => type === "context_usage"),
      [{ type: "context_usage", usage: finished.contextUsage }]);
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
      store.finish({ ...finished, activities: legacyActivities, contextUsage: undefined });
      assert.deepEqual(store.turn(finished.id)?.activities, finished.activities.map(({ activityId: _, ...activity }) => activity));
      const archived = join(codexHome, "archived_sessions");
      await mkdir(archived, { recursive: true });
      const usage = (used: number) => ({
        type: "token_count",
        info: { last_token_usage: { total_tokens: used }, model_context_window: 200_000 },
      });
      await writeFile(join(archived, `rollout-2026-12-10T03-14-27-${nativeSessionId}.jsonl`), [
        { type: "task_started", turn_id: "turn" },
        usage(38_000),
        usage(45_000),
        { type: "task_complete", turn_id: "turn" },
        { type: "task_started", turn_id: "later-native-turn" },
        usage(50_000),
      ].map((payload) => JSON.stringify({ type: "event_msg", payload })).join("\n"));
      const response = await fetch(url + `/threads/${thread.id}`, { headers: { "X-Baton": "1" } });
      assert.equal(response.status, 200);
      const view = await response.json() as ThreadView;
      assert.deepEqual(view.turns[0].contextUsage, finished.contextUsage);
      assert.deepEqual(store.turn(finished.id)?.contextUsage, finished.contextUsage);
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

test("streams Pi thinking, bash output and steers the active Pi turn", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-pi-live-turn-"));
  const pi = new PiDriver([process.execPath, "--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const args = process.argv.slice(1);
    const sessionDir = args[args.indexOf("--session-dir") + 1];
    const sessionFile = join(sessionDir, "live-pi.jsonl");
    const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
    const ok = (id, command, data) => send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
    for await (const line of createInterface({ input: process.stdin })) {
      const frame = JSON.parse(line);
      if (frame.type === "get_state") {
        ok(frame.id, frame.type, {
          model: { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic", reasoning: true, input: ["text", "image"] },
          thinkingLevel: "high", isStreaming: false, isCompacting: false, sessionFile, sessionId: "live-pi", pendingMessageCount: 0,
        });
      } else if (frame.type === "set_model") {
        ok(frame.id, frame.type, { id: frame.modelId, name: "Claude Sonnet 4", provider: frame.provider, reasoning: true, input: ["text", "image"] });
      } else if (frame.type === "prompt") {
        await writeFile(sessionFile, '{"type":"session","id":"live-pi"}\\n');
        ok(frame.id, frame.type, { disposition: "started" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Checking files." } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Running command." } });
        send({ type: "tool_execution_start", toolCallId: "cmd-1", toolName: "bash", args: { command: "npm test" } });
        send({ type: "tool_execution_update", toolCallId: "cmd-1", toolName: "bash", args: { command: "npm test" }, partialResult: { content: [{ type: "text", text: "step 1\\n" }] } });
      } else if (frame.type === "steer") {
        ok(frame.id, frame.type, { disposition: "queued" });
        send({ type: "tool_execution_update", toolCallId: "cmd-1", toolName: "bash", args: { command: "npm test" }, partialResult: { content: [{ type: "text", text: "step 1\\nstep 2\\n" }] } });
        send({ type: "tool_execution_end", toolCallId: "cmd-1", toolName: "bash", result: { content: [{ type: "text", text: "step 1\\nstep 2\\n" }] }, isError: false });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Steered done." } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Steered done." }] } });
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
      }
    }
  `, "--"], join(directory, "provider-data", "pi"));
  const service = createApi({ directory, drivers: {
    codex: new CodexDriver([join(directory, "unused-codex")]),
    antigravity: new AntigravityDriver([join(directory, "unused-agy")]),
    claude: new ClaudeDriver([join(directory, "unused-claude")]),
    deepseek: new DeepSeekDriver([join(directory, "unused-dsh")]),
    pi,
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
    const { project, thread } = await (await post("/scratch", {})).json() as Opened;
    t.after(() => rm(project.path, { recursive: true, force: true }));
    const turnStream = await post("/turns", {
      threadId: thread.id, provider: "pi", model: JSON.stringify(["anthropic", "claude-sonnet-4"]),
      modelLabel: "Claude Sonnet 4", prompt: "Run tests",
    });
    const events = messages<StreamMessage>(turnStream);
    let turnId = "";
    let commandId = "";
    for (let next = await events.next(); !next.done; next = await events.next()) {
      const event = next.value;
      if (event.type === "turn") turnId = event.turn.id;
      if (event.type === "command" && event.activity.commandId) {
        commandId = event.activity.commandId;
        break;
      }
    }
    assert.ok(turnId && commandId);
    const output = messages<CommandOutputFrame>(await fetch(`${url}/turns/${turnId}/command-output?command=${commandId}`, {
      headers: { "X-Baton": "1" },
    }));
    const firstChunk = (await output.next()).value;
    assert.ok(firstChunk && firstChunk.text.includes("step 1\n") && !firstChunk.finished);
    assert.equal((await post(`/turns/${turnId}/steer`, { prompt: "Wrap up" })).status, 200);
    let finished: Turn | undefined;
    for await (const event of events) {
      if (event.type === "finished") finished = event.turn;
    }
    assert.ok(finished);
    assert.equal(finished.status, "completed");
    assert.equal(finished.answer, "Running command.\n\nSteered done.");
    assert.equal(finished.reasoning, "Checking files.");
    assert.equal(finished.steers?.[0]?.prompt, "Wrap up");
    let combined = firstChunk.text;
    for await (const frame of output) combined = frame.mode === "replace" ? frame.text : combined + frame.text;
    assert.equal(combined, "step 1\nstep 2\n");
  } finally {
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
