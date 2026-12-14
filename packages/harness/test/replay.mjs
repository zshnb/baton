import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const steps = JSON.parse(readFileSync(process.argv[2], "utf8"));
const reader = createInterface({ input: process.stdin });
const urlPrefix = "mcp_servers.baton_history.url=";
const codexUrl = process.argv.find((arg) => arg.startsWith(urlPrefix));
let history = codexUrl ? {
  url: JSON.parse(codexUrl.slice(urlPrefix.length)),
  headers: { Authorization: `Bearer ${process.env.BATON_HISTORY_MCP_TOKEN}` },
} : undefined;
for await (const line of reader) {
  const actual = JSON.parse(line);
  const step = steps.shift();
  try {
    assert.ok(step, "Unexpected JSON-RPC frame");
    assert.partialDeepStrictEqual(actual, step.expect);
    assert.equal(Object.hasOwn(actual, "jsonrpc"), Object.hasOwn(step.expect, "jsonrpc"));
    for (const text of step.includes ?? []) assert.ok(line.includes(text), `Missing ${text}`);
    for (const text of step.excludes ?? []) assert.ok(!line.includes(text), `Unexpected ${text}`);
    if (actual.method === "session/new") {
      const [mcp] = actual.params.mcpServers;
      history = { url: mcp.url, headers: Object.fromEntries(mcp.headers.map(({ name, value }) => [name, value])) };
    }
    if (step.history) {
      const response = await fetch(history.url, {
        method: "POST", headers: { ...history.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "get_turns", arguments: { turns: [step.history.turn], fields: ["answer"] },
        } }),
      });
      const { result } = await response.json();
      assert.equal(JSON.parse(result.content[0].text).turns[0].answer, step.history.answer);
    }
    if (step.append) appendFileSync("baton-poc.txt", step.append + "\n");
    for (const frame of step.send ?? []) {
      const envelope = step.expect.jsonrpc ? { jsonrpc: "2.0" } : {};
      const replyId = !frame.method && !Object.hasOwn(frame, "id") ? { id: actual.id } : {};
      process.stdout.write(JSON.stringify({ ...envelope, ...replyId, ...frame }) + "\n");
    }
  } catch (error) {
    if (actual.id !== undefined && actual.method) {
      process.stdout.write(JSON.stringify({
        id: actual.id, error: { code: -32001, message: error.message },
      }) + "\n");
    } else {
      process.stdout.write("unexpected replay input\n");
    }
    break;
  }
}
