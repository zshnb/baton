import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DeepSeekDriver, NativeSessionUnavailableError, type TurnEvent } from "../src/index.ts";

const flash = JSON.stringify(["deepseek-official", "deepseek-v4-flash"]);
const vision = JSON.stringify(["deepseek-official", "deepseek-flash"]);
const account = JSON.stringify(["deepseek-account", "account-model"]);
const command = [process.execPath, "--input-type=module", "-e", `
  import assert from "node:assert/strict";
  import { readFile } from "node:fs/promises";
  import { createInterface } from "node:readline";
  import { pathToFileURL } from "node:url";

  const patch = await readFile(process.argv[2], "utf8");
  const probe = patch.includes("id: storage-json");
  assert.equal(patch.includes("id: session-persistence-jsonl"), probe);
  assert.doesNotMatch(patch, /inject:/);
  const fixture = await readFile(process.env.DSH_HOME + "/fixture", "utf8");
  const flash = ${JSON.stringify(flash)};
  const vision = ${JSON.stringify(vision)};
  const account = ${JSON.stringify(account)};
  const broken = JSON.stringify(["custom", "broken"]);
  const imageSupported = patch.includes('model: "deepseek-flash"');
  const plugin = JSON.parse(patch.match(/name: (".*")/)[1]);
  const { apply } = await import(pathToFileURL(plugin));
  let preset;
  let created;
  let ready;
  let started = false;
  apply({
    appReady: { onReady(fn) { ready = fn; } },
    on(event, handler) {
      assert.equal(event, "agent/created");
      created = async () => {
        await handler({ agent: { session: { header: {} } } });
        assert.equal(preset, process.env.DSH_PERMISSION_MODE);
      };
    },
    permissionPresets: { set(_, value) { preset = value; } },
    credentials: { describe(ref) { return { configured: ref === "TEST_KEY" && ["single", "multiple"].includes(fixture) }; } },
    settings: { describe() { return [{ ns: "llm-deepseek", value: { apiKeyEnv: "TEST_KEY" } }]; } },
    llm: {
      listProviders() { return [{ id: "deepseek-official" }, { id: "deepseek-account" }, { id: "custom" }]; },
      async listModels(provider) {
        if (provider === "custom" && fixture === "multiple") return [{ id: "broken" }];
        if (provider === "deepseek-account" && fixture === "account") return [{ id: "account-model" }];
        return provider === "deepseek-official" && fixture === "multiple" ? [{ id: "deepseek-flash" }] : [];
      },
      async resolveModelInfo(provider) {
        if (provider === "custom") throw new Error("Invalid model route");
        return { reasoning: { efforts: [{ id: "max" }], defaultEffort: "max" } };
      },
    },
  });
  setTimeout(() => { started = true; ready(); }, 25);
  let currentModel = imageSupported ? vision : flash;
  let effort = "high";
  let promptId;
  function config() {
    return { configOptions: [
      { id: "model", type: "select", currentValue: currentModel, options: [
        { group: "deepseek-official", options: [
          { value: flash, name: "Flash" },
          ...(fixture === "multiple" ? [{ value: vision, name: "Vision" }, { value: broken, name: "Broken" }] : []),
          ...(fixture === "account" ? [{ value: account, name: "Account" }] : []),
        ] },
      ] },
      { id: "reasoning_effort", type: "select", currentValue: effort, options: [
        { value: effort, name: effort },
      ] },
    ] };
  }
  const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  const update = (update) => send({ method: "session/update", params: { sessionId: "native", update } });
  const reply = (id, result) => send({ id, result });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") {
      assert.equal(started, true);
      reply(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: imageSupported }, sessionCapabilities: { close: {}, resume: {} } } });
    } else if (method === "session/new") {
      assert.equal(started, true);
      assert.equal(params.cwd, process.cwd());
      await created();
      reply(id, { sessionId: "native", ...config() });
    } else if (method === "session/resume") {
      assert.equal(started, true);
      if (params.sessionId === "wrong-cwd") {
        send({ id, error: { code: -32602, message: "Invalid params: session cwd does not match: " + params.cwd } });
      } else if (params.sessionId !== "native") {
        send({ id, error: { code: -32602, message: "Invalid params: session is not resumable: " + params.sessionId } });
      } else {
        currentModel = vision;
        await created();
        reply(id, config());
      }
    } else if (method === "session/set_config_option") {
      assert.equal(probe, false);
      if (params.configId === "model") {
        currentModel = params.value;
        effort = currentModel === flash ? "high" : "max";
      } else effort = params.value;
      reply(id, config());
    } else if (method === "session/prompt") {
      promptId = id;
      if (params.prompt[0].text === "cancel this") {
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting" } });
        continue;
      }
      assert.equal(imageSupported, true);
      if (currentModel === flash) {
        send({ id, error: { code: -32602, message: 'Invalid params: model "deepseek-v4-flash" does not declare image input' } });
        continue;
      }
      assert.equal(preset, "danger-full-access");
      assert.equal(currentModel, vision);
      assert.equal(effort, "low");
      assert.deepEqual(params.prompt, [
        { type: "text", text: "prior\\n\\nCurrent request:\\nquestion" },
        { type: "image", mimeType: "image/png", data: "AQI=" },
      ]);
      const text = (kind, messageId, text) => update({ sessionUpdate: kind, messageId, content: { type: "text", text } });
      text("agent_message_chunk", "a", "First ");
      text("agent_message_chunk", "a", "message");
      text("agent_thought_chunk", "a", "Before write");
      update({ sessionUpdate: "tool_call", toolCallId: "bash", title: "bash" });
      update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "write", rawInput: { path: "example.txt", text: "x".repeat(30_000) } });
      send({ id: "approval", method: "session/request_permission", params: {
        sessionId: "native", toolCall: { toolCallId: "tool-1" },
        options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      } });
    } else if (id === "approval") {
      assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "yes" } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", messageId: "b", content: { type: "text", text: "# Answer" } });
      update({ sessionUpdate: "agent_thought_chunk", messageId: "b", content: { type: "text", text: "After write" } });
      update({ sessionUpdate: "usage_update", used: 32_000, size: 128_000 });
      reply(promptId, { stopReason: "end_turn" });
    } else if (method === "session/cancel") {
      reply(promptId, { stopReason: "cancelled" });
    } else if (method === "session/close") {
      reply(id, {});
      break;
    } else assert.fail(method);
  }
`, "--"] as const;

test("DeepSeek discovers per-model effort, exchanges ACP events, and restores sessions", { timeout: 8_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-deepseek-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "workspace");
  await symlink(process.cwd(), cwd, "dir");
  const driver = new DeepSeekDriver(command, directory);
  const fixture = join(directory, "fixture");
  await writeFile(fixture, "missing");
  const disconnected = await driver.probe(cwd);
  assert.equal(disconnected.signedIn, false);
  assert.deepEqual(disconnected.models.map(({ id }) => id), [flash]);
  await writeFile(fixture, "single");
  assert.deepEqual((await driver.probe(cwd)).authentication, { type: "apiKey" });
  await writeFile(fixture, "account");
  assert.deepEqual((await driver.probe(cwd)).authentication, { type: "deepseekAccount" });
  await writeFile(fixture, "multiple");
  const probe = await driver.probe(cwd);
  assert.deepEqual(probe.models.map(({ id, isDefault, reasoning }) => [id, isDefault, reasoning]), [
    [flash, true, ["high"]], [vision, false, ["max"]],
  ]);
  const images = [{ mimeType: "image/png", data: Uint8Array.of(1, 2) }];
  const session = await driver.openSession(cwd, undefined, "full-access", { imageModel: vision });
  try {
    await session.setModel(vision, "low");
    const events: TurnEvent[] = [];
    for await (const event of session.startTurn({
      prompt: "question", inlineContext: "prior", images,
    })) {
      events.push(event);
      if (event.kind === "approval") {
        assert.equal(event.title, "write");
        assert.match(event.detail ?? "", /example\.txt/);
        assert.equal(event.detail?.length, 25_000);
        session.respondApproval(event.requestId, "allow");
      }
    }
    assert.deepEqual(events.map(({ kind }) => kind),
      ["assistant_text", "assistant_text", "reasoning", "command", "file_change", "approval", "assistant_text", "reasoning", "context_usage", "done"]);
    assert.deepEqual(events.at(-2), { kind: "context_usage", usage: { usedTokens: 32_000, contextWindow: 128_000 } });
    assert.equal(events.flatMap((event) => event.kind === "assistant_text" ? [event.text] : []).join(""), "First message\n\n# Answer");
    assert.equal(events.flatMap((event) => event.kind === "reasoning" ? [event.text] : []).join(""), "Before write\n\nAfter write");
    assert.deepEqual(events.at(-1), { kind: "done", status: "completed" });
    await session.setModel(flash);
    await assert.rejects(async () => {
      for await (const _ of session.startTurn({ prompt: "image", images })) { /* Drain the turn. */ }
    }, /selected DeepSeek Harness model does not support image prompts/);
  } finally {
    await session.close();
  }

  const resumed = await driver.openSession(cwd, session.nativeSessionId, "auto");
  try {
    assert.equal(resumed.nativeSessionId, session.nativeSessionId);
    const events: TurnEvent[] = [];
    for await (const event of resumed.startTurn({ prompt: "cancel this" })) {
      events.push(event);
      if (event.kind === "reasoning") await resumed.interrupt();
    }
    assert.deepEqual(events.at(-1), { kind: "done", status: "interrupted" });
  } finally {
    await resumed.close();
  }
  await assert.rejects(driver.openSession(cwd, "missing"), NativeSessionUnavailableError);
  await assert.rejects(driver.openSession(cwd, "wrong-cwd"), NativeSessionUnavailableError);
  const missing = new DeepSeekDriver([join(cwd, "missing-deepseek-test-cli")]);
  assert.deepEqual(await missing.probe(cwd), { available: false, signedIn: false, models: [] });
});
