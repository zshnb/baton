import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, ClaudeDriver, CodexDriver } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import type { NativeSyncResult, Opened, StreamMessage, Turn } from "../src/types.ts";

const screenshot = {
  name: "Screenshot.png", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2sAAAAASUVORK5CYII=",
};
const assistant = "Screenshot received.";
const nativeSessionId = "918c387d-a58c-46bf-99b4-65563a745738";

for (const provider of ["codex", "antigravity"] as const) {
  test(`${provider} sends, stores, and syncs images without duplicating turns`, { timeout: 10_000 }, async (t) => {
    const storage = await mkdtemp(join(tmpdir(), "baton-images-"));
    const transcript = join(storage, "native.json");
    const command = [process.execPath, "-e", `
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const [kind, transcript, image, answer, native] = JSON.parse(process.argv[1]);
      const codex = kind === "codex";
      const send = (value) => console.log(JSON.stringify(codex ? value : { jsonrpc: "2.0", ...value }));
      const notify = (method, params) => send({ method, params });
      const update = (sessionUpdate, content) => notify("session/update", {
        sessionId: native, update: { sessionUpdate, content },
      });
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        const result = (result) => send({ id, result });
        const history = () => fs.existsSync(transcript) ? JSON.parse(fs.readFileSync(transcript, "utf8")) : [];
        switch (method) {
          case "initialized": break;
          case "initialize":
            result(codex ? {} : { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
            break;
          case "project/list": result({ data: [] }); break;
          case "thread/start": case "thread/resume": result({ thread: { id: native } }); break;
          case "session/new": result({ sessionId: native }); break;
          case "session/set_mode": case "thread/inject_items": result({}); break;
          case "turn/start": case "session/prompt": {
            const content = codex ? params.input : params.prompt;
            assert.equal(content[0].type, "text");
            assert.equal(content[0].text, codex ? "See the attached images." : "Inspect the screenshot.");
            assert.deepEqual(content[1], codex
              ? { type: "image", url: "data:" + image.mimeType + ";base64," + image.data }
              : { type: "image", mimeType: image.mimeType, data: image.data });
            assert.equal(content.length, 2);
            const previous = history();
            const turn = { id: "turn-" + (previous.length + 1), status: "completed",
              items: [{ type: "userMessage", content }, { type: "agentMessage", text: answer }] };
            fs.writeFileSync(transcript, JSON.stringify([...previous, turn]));
            if (codex) {
              result({ turn: { id: turn.id } });
              notify("turn/started", { threadId: native, turn: { id: turn.id } });
              notify("item/agentMessage/delta", { threadId: native, turnId: turn.id, delta: answer });
              notify("turn/completed", { threadId: native, turn: { id: turn.id, status: "completed" } });
            } else {
              update("agent_message_chunk", { type: "text", text: answer });
              result({ stopReason: "end_turn" });
            }
            break;
          }
          case "thread/turns/list": result({ data: history() }); break;
          case "session/load":
            for (const turn of history()) {
              for (const content of turn.items[0].content) update("user_message_chunk", content);
              update("agent_message_chunk", { type: "text", text: answer });
            }
            result({ sessionId: native });
            break;
          default: throw new Error(method);
        }
      });
    `, JSON.stringify([provider, transcript, screenshot, assistant, nativeSessionId])] as const;
    const service = createApi({
      directory: storage, drivers: {
        codex: new CodexDriver(command), antigravity: new AntigravityDriver(command),
        claude: new ClaudeDriver([join(storage, "unused-claude")]),
      },
    });
    const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api`;
    const post = (path: string, payload: unknown) => fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json", "x-baton": "1" }, body: JSON.stringify(payload),
    });
    let cwd: string | undefined;
    t.after(async () => {
      await service.close();
      server.closeAllConnections();
      server.close();
      await rm(storage, { recursive: true, force: true });
      if (cwd) await rm(cwd, { recursive: true, force: true });
    });
    const { project, thread } = await (await post("/scratch", {})).json() as Opened;
    cwd = project.path;
    const input = { threadId: thread.id, provider, modelLabel: "Fixture", prompt: provider === "codex" ? "" : "Inspect the screenshot." };
    assert.equal((await post("/turns", { ...input, images: [{ ...screenshot, data: "YQ==" }] })).status, 400);
    const run = async (payload: unknown) => {
      const response = await post("/turns", payload);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const finished = body.trim().split("\n").map((line) => JSON.parse(line) as StreamMessage).at(-1);
      assert.ok(finished?.type === "finished");
      assert.equal(finished.turn.status, "completed", finished.turn.error ?? undefined);
      return finished.turn;
    };
    const sent = await run({ ...input, images: [screenshot] });
    assert.equal(sent.prompt, input.prompt);
    assert.equal(sent.answer, assistant);
    assert.deepEqual(sent.images?.map(({ name, mimeType }) => ({ name, mimeType })),
      [{ name: screenshot.name, mimeType: screenshot.mimeType }]);
    const thumbnail = await fetch(`${base}/images/${sent.images![0].id}`);
    assert.equal(thumbnail.headers.get("content-type"), screenshot.mimeType);
    assert.equal(thumbnail.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(Buffer.from(await thumbnail.arrayBuffer()).toString("base64"), screenshot.data);

    const sync = async (count: number) => {
      const response = await post(`/threads/${thread.id}/sync-native`, {});
      assert.equal(response.status, 200);
      const { changed, turns } = await response.json() as NativeSyncResult;
      assert.equal(changed, 0);
      assert.equal(turns.length, count);
      assert.deepEqual(turns[0].images, sent.images);
    };
    await sync(1);
    if (provider === "codex") {
      const retried = await run({ ...input, retryTurnId: sent.id, resumeCodexThread: nativeSessionId });
      assert.notEqual(retried.images?.[0].id, sent.images?.[0].id);
      await sync(2);
    }
    const { turns: saved } = await (await fetch(`${base}/threads/${thread.id}`)).json() as { turns: Turn[] };
    assert.deepEqual(saved[0].images, sent.images);
    await service.close();
    const reopened = new Store(storage);
    try {
      assert.deepEqual(reopened.turns(thread.id)[0].images, sent.images);
      reopened.deleteThread(thread.id);
      assert.equal(reopened.image(sent.images![0].id), undefined);
    } finally { reopened.close(); }
  });
}
