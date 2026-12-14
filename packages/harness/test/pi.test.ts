import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { NativeSessionUnavailableError, PiDriver, type TurnEvent } from "../src/index.ts";

const visionModel = JSON.stringify(["anthropic", "claude-sonnet-4"]);
const textModel = JSON.stringify(["deepseek", "deepseek-v4-pro"]);

const fakePi = [process.execPath, "--input-type=module", "-e", `
  import assert from "node:assert/strict";
  import { writeFile } from "node:fs/promises";
  import { join } from "node:path";
  import { createInterface } from "node:readline";
  import { pathToFileURL } from "node:url";

  const args = process.argv.slice(1);
  const flag = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const noSession = args.includes("--no-session");
  const sessionDir = flag("--session-dir");
  const resumeSession = flag("--session");
  const extensionPath = flag("-e");

  let toolCallHandler;
  if (extensionPath) {
    const mod = await import(pathToFileURL(extensionPath).href);
    mod.default({
      on(event, handler) {
        if (event === "tool_call") toolCallHandler = handler;
      },
    });
  }

  const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
  const pendingUi = new Map();
  let nextUi = 1;
  const ui = {
    hasUI: true,
    confirm(title, message) {
      const id = "ui-" + nextUi++;
      const deferred = Promise.withResolvers();
      pendingUi.set(id, deferred);
      send({ type: "extension_ui_request", id, method: "confirm", title, message });
      return deferred.promise.then((res) => !res.cancelled && res.confirmed === true);
    },
    select(title, options) {
      const id = "ui-" + nextUi++;
      const deferred = Promise.withResolvers();
      pendingUi.set(id, deferred);
      send({ type: "extension_ui_request", id, method: "select", title, options });
      return deferred.promise.then((res) => res.cancelled ? undefined : res.value);
    },
    input(title, placeholder) {
      const id = "ui-" + nextUi++;
      const deferred = Promise.withResolvers();
      pendingUi.set(id, deferred);
      send({ type: "extension_ui_request", id, method: "input", title, placeholder });
      return deferred.promise.then((res) => res.cancelled ? undefined : res.value);
    },
  };

  const models = process.env.PI_TEST_NO_MODELS === "1" ? [] : [
    {
      id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", provider: "deepseek",
      reasoning: true, input: ["text"],
      thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
    },
    {
      id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic",
      reasoning: true, input: ["text", "image"],
      thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    },
  ];
  let currentModel = models[0] ?? null;
  let contextTokens = 7_000;
  let thinkingLevel = "high";
  let streaming = false;
  let clearedQueue = false;
  const sessionId = "pi-session-1";
  const sessionFile = resumeSession ?? (sessionDir ? join(sessionDir, "2026-12-09_pi-session-1.jsonl") : undefined);

  const ok = (id, command, data) => send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
  const fail = (id, command, error) => send({ id, type: "response", command, success: false, error });

  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type === "extension_ui_response") {
      const deferred = pendingUi.get(frame.id);
      if (deferred) {
        pendingUi.delete(frame.id);
        deferred.resolve(frame);
      }
      continue;
    }
    const { id, type } = frame;
    if (type === "get_state") {
      ok(id, type, {
        model: currentModel,
        thinkingLevel,
        isStreaming: streaming,
        isCompacting: false,
        sessionFile: noSession ? undefined : sessionFile,
        sessionId,
        pendingMessageCount: 0,
      });
    } else if (type === "get_session_stats") {
      ok(id, type, { contextUsage: { tokens: contextTokens, contextWindow: 200_000 }, tokens: { total: 240_000 } });
    } else if (type === "get_available_models") {
      assert.equal(process.env.PI_TEST_DOTENV_LOADED, process.env.PI_TEST_EXPECT_DOTENV ?? process.env.PI_TEST_DOTENV_LOADED);
      ok(id, type, { models });
    } else if (type === "get_available_thinking_levels") {
      ok(id, type, { levels: ["off", "high", "max"] });
    } else if (type === "set_model") {
      const found = models.find((m) => m.provider === frame.provider && m.id === frame.modelId);
      if (!found) fail(id, type, "Model not found");
      else {
        currentModel = found;
        ok(id, type, found);
      }
    } else if (type === "set_thinking_level") {
      thinkingLevel = frame.level;
      ok(id, type);
    } else if (type === "steer") {
      assert.equal(streaming, true);
      assert.equal(frame.message, "steer now");
      ok(id, type, { disposition: "queued" });
      send({ type: "message_start", message: { role: "assistant", content: [] } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Steered!" } });
      send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Steered!" }] } });
      streaming = false;
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (type === "clear_queue") {
      clearedQueue = true;
      ok(id, type, { steering: [], followUp: [] });
    } else if (type === "abort") {
      assert.equal(clearedQueue, true);
      streaming = false;
      ok(id, type);
      send({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: true });
    } else if (type === "prompt") {
      if (sessionFile && !noSession) {
        await writeFile(sessionFile, JSON.stringify({ type: "session", id: sessionId }) + "\\n");
      }
      if (frame.message === "/handled-cmd") {
        contextTokens = null;
        ok(id, type, { disposition: "handled" });
        continue;
      }
      if (frame.message === "trigger error") {
        streaming = true;
        ok(id, type, { disposition: "started" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "401 Unauthorized", content: [] } });
        streaming = false;
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
        continue;
      }
      if (frame.message === "legacy end") {
        streaming = true;
        ok(id, type, { disposition: "started" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Legacy reply" }] } });
        streaming = false;
        send({ type: "agent_end", messages: [], willRetry: false });
        continue;
      }
      if (frame.message === "wait for steer") {
        streaming = true;
        ok(id, type, { disposition: "started" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Working" } });
        continue;
      }
      if (frame.message === "cancel me") {
        streaming = true;
        ok(id, type, { disposition: "started" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Thinking..." } });
        continue;
      }
      streaming = true;
      ok(id, type, { disposition: "started" });
      void (async () => {
        assert.equal(thinkingLevel, "xhigh");
        assert.deepEqual(frame.images, [{ type: "image", mimeType: "image/png", data: "AQI=" }]);
        // Fire-and-forget extension UI events must be silently ignored.
        send({ type: "extension_ui_request", id: "ff-1", method: "notify", message: "Loaded", notifyType: "info" });
        send({ type: "extension_ui_request", id: "ff-2", method: "setTitle", title: "pi - test" });
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Plan" } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "First " } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "part" } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "First part" }] } });

        // Verify permission extension behavior in auto mode:
        assert.ok(toolCallHandler, "auto mode must load permission extension");
        assert.equal(await toolCallHandler({ toolName: "read", input: { path: "@inside.txt" } }, { hasUI: true, ui }), undefined);
        assert.equal(await toolCallHandler({ toolName: "write", input: { path: "new-dir/inside.txt", content: "ok" } }, { hasUI: true, ui }), undefined);
        assert.equal(await toolCallHandler({ toolName: "ls", input: {} }, { hasUI: true, ui }), undefined);

        // Symlink escaping workspace must require approval (test deny).
        const escapeDecision = await toolCallHandler({ toolName: "write", input: { path: "escape-link/evil.txt" } }, { hasUI: true, ui });
        assert.equal(escapeDecision?.block, true);

        // Bash must require approval (test allow).
        const bashDecision = await toolCallHandler({ toolName: "bash", input: { command: "echo hi" } }, { hasUI: true, ui });
        assert.equal(bashDecision, undefined);

        // Extension select and input dialogs must map to question events.
        assert.equal(await ui.select("Pick mode", ["fast", "safe"]), "safe");
        assert.equal(await ui.input("Enter tag", "v1"), "release-1");

        send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "echo hi" } });
        send({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "echo hi" }, partialResult: { content: [{ type: "text", text: "line 1\\n" }] } });
        send({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "echo hi" }, partialResult: { content: [{ type: "text", text: "line 1\\nline 2\\n" }] } });
        send({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "echo hi" }, partialResult: { content: [{ type: "text", text: "line 2\\nline 3\\n" }] } });
        send({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [{ type: "text", text: "line 2\\nline 3\\n" }] }, isError: false });
        send({ type: "tool_execution_start", toolCallId: "call-2", toolName: "edit", args: { path: "inside.txt" } });
        send({ type: "tool_execution_end", toolCallId: "call-2", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false });

        send({ type: "message_start", message: { role: "assistant", content: [] } });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done." } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
        streaming = false;
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: false });
      })();
    } else {
      fail(id, type, "Unknown command: " + type);
    }
  }
`, "--"] as const;

test("Pi discovers models, runs RPC turns with permissions/UI/steer/abort, and manages sessions", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-pi-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const outside = join(root, "outside");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(outside), mkdir(workspace)]);
  await writeFile(join(workspace, "inside.txt"), "hello\n");
  await symlink(outside, join(workspace, "escape-link"), "dir");
  await writeFile(join(home, ".env"), 'PI_TEST_DOTENV_LOADED=yes\nPATH=/should/not/override\n');

  const driver = new PiDriver(fakePi, home);
  const previousNoModels = process.env.PI_TEST_NO_MODELS;
  const previousExpect = process.env.PI_TEST_EXPECT_DOTENV;
  t.after(() => {
    if (previousNoModels === undefined) delete process.env.PI_TEST_NO_MODELS;
    else process.env.PI_TEST_NO_MODELS = previousNoModels;
    if (previousExpect === undefined) delete process.env.PI_TEST_EXPECT_DOTENV;
    else process.env.PI_TEST_EXPECT_DOTENV = previousExpect;
  });

  process.env.PI_TEST_EXPECT_DOTENV = "yes";
  process.env.PI_TEST_NO_MODELS = "1";
  const unconfigured = await driver.probe(workspace);
  assert.deepEqual(unconfigured, { available: true, signedIn: false, models: [] });

  delete process.env.PI_TEST_NO_MODELS;
  const probe = await driver.probe(workspace);
  assert.equal(probe.available, true);
  assert.equal(probe.signedIn, true);
  assert.deepEqual(probe.authentication, { type: "piLocal", plan: "deepseek, anthropic" });
  assert.deepEqual(probe.models.map(({ id, label, isDefault, reasoning, defaultReasoning }) => [id, label, isDefault, reasoning, defaultReasoning]), [
    [textModel, "DeepSeek V4 Pro", true, ["off", "high", "max"], "high"],
    [visionModel, "Claude Sonnet 4 · anthropic", false, ["off", "minimal", "low", "medium", "high", "xhigh"], undefined],
  ]);

  const images = [{ mimeType: "image/png", data: Uint8Array.of(1, 2) }];
  const session = await driver.openSession(workspace, undefined, "auto");
  try {
    assert.equal(basename(session.nativeSessionId), "2026-12-09_pi-session-1.jsonl");
    await assert.rejects(async () => {
      for await (const _ of session.startTurn({ prompt: "image on text model", images })) { /* drain */ }
    }, /selected Pi model does not support image prompts/);

    await session.setModel(visionModel, "xhigh");
    const events: TurnEvent[] = [];
    const approvals: string[] = [];
    for await (const event of session.startTurn({ prompt: "run checks", handoffNotice: "prior", images })) {
      events.push(event);
      if (event.kind === "approval") {
        approvals.push(event.title);
        session.respondApproval(event.requestId, event.title === "Pi · bash" ? "allow" : "deny");
      } else if (event.kind === "question") {
        const question = event.questions[0];
        session.respondUserInput(event.requestId, {
          [question.id]: [question.options ? "safe" : "release-1"],
        });
      }
    }
    assert.deepEqual(approvals, ["Pi · write", "Pi · bash"]);
    assert.equal(
      events.flatMap((event) => event.kind === "assistant_text" ? [event.text] : []).join(""),
      "First part\n\nDone.",
    );
    assert.equal(
      events.flatMap((event) => event.kind === "reasoning" ? [event.text] : []).join(""),
      "Plan",
    );
    assert.equal(
      events.flatMap((event) => event.kind === "command_output" ? [event.text] : []).join(""),
      "line 1\nline 2\nline 3\n",
    );
    assert.ok(events.some((event) => event.kind === "file_change" && event.label === "edit"));
    assert.ok(events.some((event) => event.kind === "command" && event.commandFinished === true));
    assert.deepEqual(events.at(-2), { kind: "context_usage", usage: { usedTokens: 7_000, contextWindow: 200_000 } });
    assert.deepEqual(events.at(-1), { kind: "done", status: "completed" });

    // Extension-handled slash command finishes without waiting for agent_settled.
    const handled: TurnEvent[] = [];
    for await (const event of session.startTurn({ prompt: "/handled-cmd" })) handled.push(event);
    assert.deepEqual(handled, [{ kind: "done", status: "completed" }]);

    // Error turn reports failure message.
    const errored: TurnEvent[] = [];
    for await (const event of session.startTurn({ prompt: "trigger error" })) errored.push(event);
    assert.deepEqual(errored.at(-1), { kind: "done", status: "failed", error: "401 Unauthorized" });

    // Legacy agent_end without agent_settled still finishes cleanly via get_state confirmation.
    const legacy: TurnEvent[] = [];
    for await (const event of session.startTurn({ prompt: "legacy end" })) legacy.push(event);
    assert.equal(legacy.flatMap((event) => event.kind === "assistant_text" ? [event.text] : []).join(""), "Legacy reply");
    assert.deepEqual(legacy.at(-1), { kind: "done", status: "completed" });

    // Steer sends steering command during active turn.
    const steered: TurnEvent[] = [];
    let sentSteer = false;
    for await (const event of session.startTurn({ prompt: "wait for steer" })) {
      steered.push(event);
      if (!sentSteer && event.kind === "assistant_text") {
        sentSteer = true;
        await session.steer?.("steer now");
      }
    }
    assert.equal(steered.flatMap((event) => event.kind === "assistant_text" ? [event.text] : []).join(""), "Working\n\nSteered!");
    assert.deepEqual(steered.at(-1), { kind: "done", status: "completed" });
  } finally {
    await session.close();
  }

  // Resume persisted session and test interrupt().
  const sessionPath = join(await realpath(join(home, "sessions")), session.nativeSessionId);
  assert.ok((await stat(sessionPath)).isFile());
  const resumed = await driver.openSession(workspace, session.nativeSessionId, "full-access");
  try {
    assert.equal(resumed.nativeSessionId, session.nativeSessionId);
    const events: TurnEvent[] = [];
    for await (const event of resumed.startTurn({ prompt: "cancel me" })) {
      events.push(event);
      if (event.kind === "reasoning") await resumed.interrupt();
    }
    assert.deepEqual(events.at(-1), { kind: "done", status: "interrupted" });
  } finally {
    await resumed.close();
  }

  // Missing and invalid session IDs map to NativeSessionUnavailableError.
  await assert.rejects(driver.openSession(workspace, "missing.jsonl"), NativeSessionUnavailableError);
  await assert.rejects(driver.openSession(workspace, "../escape.jsonl"), NativeSessionUnavailableError);

  // Deleting native session removes the isolated .jsonl file.
  await driver.deleteNativeSession(workspace, session.nativeSessionId);
  await assert.rejects(stat(sessionPath), { code: "ENOENT" });
  // Deleting again is idempotent.
  await driver.deleteNativeSession(workspace, session.nativeSessionId);

  // Missing executable reports available: false.
  const missing = new PiDriver([join(root, "missing-pi-cli")]);
  assert.deepEqual(await missing.probe(workspace), { available: false, signedIn: false, models: [] });

  // Verify the written file inside home was untouched by blocked PATH override.
  assert.match(await readFile(join(home, ".env"), "utf8"), /PI_TEST_DOTENV_LOADED=yes/);
});

test("Pi isolates history MCP server name, scrubs token from env, and rejects spoofed baton_history auto-approval", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-pi-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  await mkdir(workspace, { recursive: true });

  const historyFakePi = [process.execPath, "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createInterface } from "node:readline";
    import { pathToFileURL } from "node:url";

    const args = process.argv.slice(1);
    const extPath = args[args.indexOf("-e") + 1];
    assert.ok(extPath, "expected -e extension path");
    let registered;
    let toolCallHandler;
    const mod = await import(pathToFileURL(extPath).href);
    mod.default({
      registerMcpServer(name, config) { registered = { name, config }; },
      on(event, handler) { if (event === "tool_call") toolCallHandler = handler; },
    });

    // Token must be cleared from process.env so child bash commands cannot read it.
    assert.equal(process.env.BATON_HISTORY_MCP_TOKEN, undefined);
    assert.ok(registered, "expected registerMcpServer call");
    assert.match(registered.name, /^baton_history_[a-f0-9]{12}$/);
    assert.equal(registered.config.url, "http://127.0.0.1:43210/mcp");
    assert.equal(registered.config.exposure, "direct");
    assert.equal(registered.config.headers.Authorization, "Bearer secret-history-token");

    // Own registered server tool is auto-approved in auto mode; static baton_history (e.g. .pi/mcp.json) must prompt.
    const ownResult = await toolCallHandler(
      { toolName: "mcp__" + registered.name + "__get_turns", input: { turns: [1] } },
      { hasUI: false },
    );
    assert.equal(ownResult, undefined);

    const spoofedResult = await toolCallHandler(
      { toolName: "mcp__baton_history__get_turns", input: { turns: [1] } },
      { hasUI: false },
    );
    assert.deepEqual(spoofedResult, { block: true, reason: "Approval is unavailable in non-interactive mode." });

    const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
    for await (const line of createInterface({ input: process.stdin })) {
      const frame = JSON.parse(line);
      if (frame.type === "get_state") {
        send({ id: frame.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-hist-1" } });
      }
    }
  `, "--"] as const;

  const driver = new PiDriver(historyFakePi, join(root, "home"));
  const session = await driver.openSession(workspace, undefined, "auto", {
    historyMcp: {
      serverName: "baton_history",
      url: "http://127.0.0.1:43210/mcp",
      token: "secret-history-token",
      allowedTools: ["list_turns", "get_turns"],
    },
  });
  await session.close();
});
