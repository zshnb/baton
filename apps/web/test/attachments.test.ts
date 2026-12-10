import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { HarnessDriver } from "@baton/harness";
import { createApi } from "../server/api.ts";
import type { Provider, StreamMessage, Thread, ThreadView } from "../src/types.ts";

test("sends arbitrary files to the agent, saves downloads, and reuses attachments for reruns", async () => {
  const directory = await mkdtemp(join(tmpdir(), "baton-test-attachments-"));
  const binary = Buffer.from([0, 255, 14, 36, 0]);
  const html = Buffer.from("<script>example</script>");
  const received: { provider: Provider; paths: string[] }[] = [];
  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async deleteNativeSession() {},
    async openSession() {
      return {
        nativeSessionId: randomUUID(),
        async setModel() {},
        async *startTurn({ prompt, images }) {
          const entries = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)) as { name: string; path: string }[];
          assert.deepEqual(entries.map(({ name }) => name), ["数据.bin", "notes.html", "empty"]);
          assert.deepEqual(await readFile(entries[0].path), binary);
          assert.deepEqual(await readFile(entries[1].path), html);
          assert.equal((await readFile(entries[2].path)).length, 0);
          assert.equal(images?.[0].mimeType, "image/png");
          received.push({ provider: kind, paths: entries.map(({ path }) => path) });
          yield { kind: "done", status: "completed" };
        },
        respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() {},
      };
    },
  });
  const options = { directory, drivers: {
    codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"), deepseek: driver("deepseek"), pi: driver("pi"),
  } };
  let service = createApi(options);
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api";
  const post = (path: string, payload: unknown) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(payload),
  });
  const run = async (payload: unknown) => {
    const response = await post("/turns", payload);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const finished = body.trim().split("\n").map((line) => JSON.parse(line) as StreamMessage).at(-1);
    assert.ok(finished?.type === "finished");
    assert.equal(finished.turn.status, "completed", finished.turn.error ?? undefined);
    return finished.turn;
  };
  try {
    const thread = await (await post("/threads", {})).json() as Thread;
    const input = { threadId: thread.id, provider: "codex", modelLabel: "Fixture", prompt: "" };
    assert.equal((await post("/turns", { ...input, attachments: [{ name: "invalid.bin", data: "bad!" }] })).status, 400);
    const sent = await run({ ...input, attachments: [
      { name: "数据.bin", data: binary.toString("base64") },
      { name: "notes.html", mimeType: "text/html", data: html.toString("base64") },
      { name: "empty", data: "" },
      { name: "preview.png", mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2sAAAAASUVORK5CYII=" },
    ] });
    assert.equal(sent.prompt, "");
    assert.deepEqual(sent.changes, []);
    assert.equal(received[0].provider, "codex");
    await assert.rejects(readFile(received[0].paths[0]), { code: "ENOENT" });

    await service.close();
    service = createApi(options);
    const resumed = await (await fetch(base + "/threads/" + thread.id)).json() as ThreadView;
    assert.deepEqual(resumed.turns[0].attachments, sent.attachments);
    const download = await fetch(base + "/attachments/" + sent.attachments![0].id);
    assert.equal(download.headers.get("content-type"), "application/octet-stream");
    assert.equal(download.headers.get("content-disposition"), "attachment; filename*=UTF-8''%E6%95%B0%E6%8D%AE.bin");
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), binary);
    const variant = await run({ ...input, provider: "claude", rerunOfTurnId: sent.id });
    assert.equal(received[1].provider, "claude");
    assert.notEqual(dirname(received[0].paths[0]), dirname(received[1].paths[0]));
    assert.notEqual(variant.attachments?.[0].id, sent.attachments?.[0].id);
    assert.equal((await post("/threads/" + thread.id + "/delete", {})).status, 200);
    assert.equal((await fetch(base + "/attachments/" + sent.attachments![0].id)).status, 404);
  } finally {
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
