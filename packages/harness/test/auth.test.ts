import assert from "node:assert/strict";
import { test } from "node:test";
import { AntigravityDriver, CodexDriver } from "../src/index.ts";

test("Codex waits for the matching ChatGPT OAuth completion", { timeout: 5_000 }, async () => {
  const url = "https://auth.openai.com/oauth/authorize?state=fixture";
  const harness = new CodexDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    const send = (message) => console.log(JSON.stringify(message));
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "account/login/start") {
        assert.deepEqual(params, { type: "chatgpt" });
        send({ method: "account/login/completed", params: { loginId: "other", success: false } });
        send({ id, result: { type: "chatgpt", loginId: "mine", authUrl: ${JSON.stringify(url)} } });
        send({ method: "account/login/completed", params: { loginId: "mine", success: true } });
      }
    });
  `]);
  const published: string[] = [];
  await harness.signIn(process.cwd(), { signal: AbortSignal.timeout(3_000), publishUrl: (value) => published.push(value) });
  assert.deepEqual(published, [url]);
});

test("Antigravity authenticates with the selected Google OAuth method before opening a session", { timeout: 5_000 }, async () => {
  const harness = new AntigravityDriver([process.execPath, "-e", `
    const assert = require("node:assert/strict");
    let signedIn = false;
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      let result = {};
      if (method === "initialize") result = { protocolVersion: 1 };
      if (method === "authenticate") {
        assert.deepEqual(params, { methodId: "oauth-business" });
        signedIn = true;
      }
      if (method === "session/new") {
        assert.equal(signedIn, true);
        result = { sessionId: "provider-auth-test" };
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  `]);
  await harness.signIn(process.cwd(), {
    signal: AbortSignal.timeout(3_000), googleMethod: "oauth-business",
    publishUrl: () => assert.fail("Antigravity opens its own sign-in browser."),
  });
});
