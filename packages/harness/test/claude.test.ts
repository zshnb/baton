import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeDriver, type HarnessSession, type TurnEvent } from "../src/index.ts";

test("Claude Code probes models, streams text once, brokers permissions, and resumes", async () => {
  const transcript = String.raw`
    const assert = require("node:assert/strict");
    const readline = require("node:readline");
    const args = process.argv.slice(1);
    if (args[0] === "auth") {
      console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro"}));
      process.exit(0);
    }
    const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
    const reply = (request_id, response) => send({type: "control_response", response: {request_id, subtype: "success", response}});
    const resumed = args.includes("--resume");
    const fullAccess = args.includes("--dangerously-skip-permissions");
    const result = () => {
      const value = resumed ? "Resumed" : "Done";
      send({type: "rate_limit_event", rate_limit_info: {status: "allowed", rateLimitType: "five_hour"}});
      send({type: "rate_limit_event", rate_limit_info: resumed
        ? {status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.8}
        : {status: "allowed", unifiedWindows: {
          five_hour: {utilization: 0, resetsAt: 1796320000},
          seven_day: {utilization: 0.34, resetsAt: 1796400000},
        }}});
      send({type: "stream_event", event: {type: "message_start"}});
      send({type: "stream_event", event: {type: "content_block_delta", delta: { type: "text_delta", text: value }}});
      send({type: "assistant", message: {model: "claude-sonnet", content: [{type: "text", text: value}],
        usage: {input_tokens: 2000, output_tokens: 50, cache_creation_input_tokens: 1000, cache_read_input_tokens: 7000}}});
      send({type: "result", subtype: "success", result: value,
        modelUsage: {sonnet: {canonicalModel: "claude-sonnet", contextWindow: 200000, inputTokens: 12345}}});
    };
    const checkHistory = () => {
      const config = args[args.indexOf("--mcp-config") + 1];
      const fs = require("node:fs");
      assert.equal(fs.statSync(config).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")).mcpServers.baton_history, {
        type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer unit-test" },
      });
      assert.equal(args[args.indexOf("--allowedTools") + 1], "mcp__baton_history__get_turns");
      assert.equal(args.includes("--strict-mcp-config"), false);
      send({type: "system", subtype: "init", mcp_servers: [{name: "baton_history", status: "connected"}]});
      send({type: "control_request", request_id: "history", request: {subtype: "can_use_tool",
        tool_name: "mcp__baton_history__get_turns", input: {turns: [1]}}});
    };
    readline.createInterface({input: process.stdin}).on("line", line => {
      const frame = JSON.parse(line);
      if (frame.type === "control_request") {
        assert.equal(frame.request.subtype, "initialize");
        reply(frame.request_id, {models: [{value: "default", displayName: "Claude", supportedEffortLevels: ["low", "high"]}]});
      } else if (frame.type === "user") {
        assert.equal(frame.session_id, args[args.indexOf(resumed ? "--resume" : "--session-id") + 1]);
        assert.equal(frame.message.role, "user");
        if (fullAccess) { result(); return; }
        assert.equal(args[args.indexOf("--permission-mode") + 1], "manual");
        assert.equal(args[args.indexOf("--model") + 1], "sonnet");
        assert.equal(args[args.indexOf("--effort") + 1], "high");
        assert.equal(frame.message.content[1].source.data, "AQID");
        checkHistory();
      } else if (frame.type === "control_response" && frame.response.request_id === "history") {
        assert.deepEqual(frame.response.response, {behavior: "allow", updatedInput: {turns: [1]}});
        send({type: "control_request", request_id: "third-party", request: {subtype: "can_use_tool",
          tool_name: "mcp__thirdparty__get_turns", input: {turns: [1]}}});
      } else if (frame.type === "control_response" && frame.response.request_id === "third-party") {
        assert.equal(frame.response.response.behavior, "allow");
        send({type: "assistant", message: {content: [{type: "tool_use", name: "Bash", input: {command: "pwd"}}]}});
        send({type: "control_request", request_id: "approval", request: {subtype: "can_use_tool", tool_name: "Bash", input: {command: "pwd"}}});
      } else if (frame.type === "control_response" && frame.response.request_id === "approval") {
        assert.deepEqual(frame.response.response, {behavior: "allow", updatedInput: {command: "pwd"}});
        send({type: "control_request", request_id: "question", request: {subtype: "can_use_tool", tool_name: "AskUserQuestion",
          input: {questions: [{question: "Which?", options: [{label: "Yes"}, {label: "No"}]}]}}});
      } else if (frame.type === "control_response" && frame.response.request_id === "question") {
        assert.deepEqual(frame.response.response.updatedInput.answers, {"Which?": "Yes"});
        result();
      } else {
        assert.fail("Unexpected Claude Code input");
      }
    });
  `;
  const driver = new ClaudeDriver([process.execPath, "-e", transcript, "--"]);
  const probe = await driver.probe(process.cwd());
  assert.equal(probe.signedIn, true);
  assert.deepEqual(probe.models[0].reasoning, ["low", "high"]);
  async function collect(session: HarnessSession, withImage = false) {
    const events: TurnEvent[] = [];
    try {
      for await (const event of session.startTurn({ prompt: "Test", ...(withImage ? {
        images: [{ mimeType: "image/png", data: Uint8Array.of(1, 2, 3) }],
      } : {}) })) {
        if (event.kind === "approval") {
          assert.doesNotMatch(event.title, /mcp__baton_history/);
          session.respondApproval(event.requestId, "allow");
        }
        if (event.kind === "question") session.respondUserInput(event.requestId, { "0": ["Yes"] });
        events.push(event);
      }
    } finally { await session.close(); }
    return events;
  }

  const session = await driver.openSession(process.cwd(), undefined, "auto", { historyMcp: {
    serverName: "baton_history", token: "unit-test", url: "http://127.0.0.1:1/mcp", allowedTools: ["get_turns"],
  } });
  await session.setModel("sonnet", "high");
  const first = await collect(session, true);
  assert.deepEqual(first.map(({ kind }) => kind), ["approval", "command", "approval", "question", "quota", "assistant_text", "context_usage", "done"]);
  assert.deepEqual(first.find(({ kind }) => kind === "context_usage"),
    { kind: "context_usage", usage: { usedTokens: 10_000, contextWindow: 200_000 } });
  assert.deepEqual(first.find(({ kind }) => kind === "quota"), { kind: "quota", quota: {
    fiveHour: { remainingPercent: 100, resetsAt: 1796320000 },
    weekly: { remainingPercent: 66, resetsAt: 1796400000 },
  } });
  assert.deepEqual(first.find(({ kind }) => kind === "assistant_text"), { kind: "assistant_text", text: "Done" });

  const resumed = await driver.openSession(process.cwd(), session.nativeSessionId, "full-access");
  assert.equal(resumed.nativeSessionId, session.nativeSessionId);
  const second = await collect(resumed);
  assert.deepEqual(second.find(({ kind }) => kind === "quota"),
    { kind: "quota", quota: { weekly: { remainingPercent: 20, resetsAt: undefined } } });
  assert.deepEqual(second.find(({ kind }) => kind === "assistant_text"), { kind: "assistant_text", text: "Resumed" });
  assert.ok(second.some((event) => event.kind === "done" && event.status === "completed"));
});
