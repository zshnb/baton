import assert from "node:assert/strict";
import { test } from "node:test";
import { AntigravityDriver, CodexDriver } from "../src/index.ts";

test("model catalogs expose explicit and model-encoded reasoning levels", { timeout: 5_000 }, async () => {
  const command = [process.execPath, "-e", `
    const results = {
      initialize: { protocolVersion: 1 },
      "account/read": { account: { type: "chatgpt" } },
      "model/list": { data: [
        { id: "test-codex", displayName: "Test Codex", isDefault: true,
          defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
      ] },
      "session/new": { sessionId: "test-agy", models: {
        currentModelId: "test-agy-high",
        availableModels: [
          { modelId: "test-agy-high", name: "Test AGY High" },
          { modelId: "test-agy-2", name: "Test AGY (Low)" },
          { modelId: "test-agy-3", name: "Test AGY" },
        ],
      } },
    };
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
    });
  `] as const;
  const [codex, antigravity] = await Promise.all([
    new CodexDriver(command).probe(process.cwd()),
    new AntigravityDriver(command).probe(process.cwd()),
  ]);
  assert.deepEqual(codex.models[0]?.reasoning, ["low", "medium"]);
  assert.equal(codex.models[0]?.defaultReasoning, "medium");
  assert.deepEqual(antigravity.models.map(({ defaultReasoning }) => defaultReasoning), ["high", "low", undefined]);
});

test("Codex identifies quota windows by duration and omits windows absent from the Codex bucket", async () => {
  const makeDriver = (response: unknown) => new CodexDriver([process.execPath, "-e", `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "account/rateLimits/read" ? JSON.parse(process.argv[1]) : {};
      console.log(JSON.stringify({ id, result }));
    });
  `, "--", JSON.stringify(response)]);
  const weekly = { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1796400000 };
  const fiveHour = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796320000 };
  const both = await makeDriver({ rateLimits: { primary: weekly, secondary: fiveHour } }).readQuota(process.cwd());
  assert.deepEqual(both, {
    fiveHour: { remainingPercent: 0, resetsAt: fiveHour.resetsAt },
    weekly: { remainingPercent: 59, resetsAt: weekly.resetsAt },
  });
  const weeklyOnly = await makeDriver({
    rateLimits: { primary: fiveHour },
    rateLimitsByLimitId: { codex: { primary: weekly, secondary: null }, other: { primary: fiveHour } },
  }).readQuota(process.cwd());
  assert.deepEqual(weeklyOnly, { weekly: both.weekly });
});
