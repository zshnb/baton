import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, PiDriver } from "@baton/harness";
import { createApi } from "../server/api.ts";
import { Store } from "../server/store.ts";
import { clampViewerPan, viewerPanBounds } from "../src/images.ts";
import type { Opened, StreamMessage, Turn } from "../src/types.ts";

const screenshot = {
  name: "Screenshot.png", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2sAAAAASUVORK5CYII=",
};
const assistant = "Screenshot received.";
const nativeSessionId = "918c387d-a58c-46bf-99b4-65563a745738";

for (const provider of ["codex", "antigravity", "deepseek"] as const) {
  test(provider === "deepseek" ? "DeepSeek resumes a warm text session with the image model"
    : `${provider} sends and stores images without duplicating turns`, { timeout: 10_000 }, async (t) => {
    const storage = await mkdtemp(join(tmpdir(), "baton-images-"));
    const imageModel = JSON.stringify(["deepseek-official", "deepseek-flash"]);
    const command = [process.execPath, "-e", `
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const [kind, image, answer, native] = JSON.parse(process.argv[1]);
      const codex = kind === "codex";
      const deepseek = kind === "deepseek";
      const patch = deepseek ? fs.readFileSync(process.argv.at(-1), "utf8") : "";
      const imageSupported = !deepseek || patch.includes('model: "deepseek-flash"');
      let activate;
      const loadPlugin = async () => {
        const { apply } = await import(require("node:url").pathToFileURL(JSON.parse(patch.match(/name: (".*")/)[1])));
        apply({
          appReady: { onReady(fn) { fn(); } },
          on(event, handler) { activate = () => handler({ agent: { session: { header: {} } } }); },
          permissionPresets: { set() {} },
        });
      };
      const send = (value) => console.log(JSON.stringify(codex ? value : { jsonrpc: "2.0", ...value }));
      const notify = (method, params) => send({ method, params });
      const update = (sessionUpdate, content) => notify("session/update", {
        sessionId: native, update: { sessionUpdate, content },
      });
      if (deepseek) void loadPlugin();
      require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
        const { id, method, params } = JSON.parse(line);
        const result = (result) => send({ id, result });
        switch (method) {
          case "initialized": break;
          case "initialize":
            result(codex ? {} : { protocolVersion: 1, agentCapabilities: {
              loadSession: !deepseek, promptCapabilities: { image: imageSupported }, sessionCapabilities: { close: {}, resume: {} },
            } });
            break;
          case "project/list": result({ data: [] }); break;
          case "thread/start": case "thread/resume": result({ thread: { id: native } }); break;
          case "session/new":
            if (deepseek) {
              assert.equal(imageSupported, false);
              await activate();
            }
            result({ sessionId: native, configOptions: [] }); break;
          case "session/resume":
            assert.ok(deepseek && imageSupported);
            assert.equal(params.sessionId, native);
            await activate();
            result({ configOptions: [] }); break;
          case "session/set_config_option": result({ configOptions: [] }); break;
          case "session/close": result({}); break;
          case "session/set_mode": result({}); break;
          case "turn/start": case "session/prompt": {
            const content = codex ? params.input : params.prompt;
            assert.equal(content[0].type, "text");
            assert.match(content[0].text, /^\\[Baton preview capability\\]\\n/);
            assert.match(content[0].text, /Decide from the user's intent and conversation context/);
            assert.ok(content[0].text.includes('code fence labeled \\x60artifact\\x60'));
            if (deepseek && !imageSupported) {
              assert.equal(content.length, 1);
              assert.ok(content[0].text.endsWith("\\n\\nCurrent request:\\nStart with text."));
              result({ stopReason: "end_turn" });
              break;
            }
            const request = codex ? "See the attached images." : "Inspect the screenshot.";
            assert.ok(content[0].text.endsWith("\\n\\nCurrent request:\\n" + request));
            assert.deepEqual(content[1], codex
              ? { type: "image", url: "data:" + image.mimeType + ";base64," + image.data }
              : { type: "image", mimeType: image.mimeType, data: image.data });
            assert.equal(content.length, 2);
            const turnId = crypto.randomUUID();
            if (codex) {
              result({ turn: { id: turnId } });
              notify("turn/started", { threadId: native, turn: { id: turnId } });
              notify("item/agentMessage/delta", { threadId: native, turnId: turnId, delta: answer });
              notify("turn/completed", { threadId: native, turn: { id: turnId, status: "completed" } });
            } else {
              if (!deepseek) {
                for (const change of [
                  { sessionUpdate: "tool_call", title: "Inspect image", kind: "read", rawInput: { file: "Screenshot.png" }, status: "in_progress" },
                  { sessionUpdate: "tool_call_update", status: "completed" },
                ]) {
                  notify("session/update", { sessionId: native, update: { toolCallId: "image-tool", ...change } });
                }
              }
              update("agent_message_chunk", { type: "text", text: answer });
              result({ stopReason: "end_turn" });
            }
            break;
          }
          default: throw new Error(method);
        }
      });
    `, "--", JSON.stringify([provider, screenshot, assistant, nativeSessionId])] as const;
    const service = createApi({
      directory: storage, drivers: {
        codex: new CodexDriver(command), antigravity: new AntigravityDriver(command),
        claude: new ClaudeDriver([join(storage, "unused-claude")]),
        deepseek: new DeepSeekDriver(provider === "deepseek" ? command : [join(storage, "unused-dsh")], storage),
        pi: new PiDriver([join(storage, "unused-pi")], storage),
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
    const index = provider === "deepseek" ? 1 : 0;
    if (index) await run({ ...input, prompt: "Start with text." });
    const sent = await run({ ...input, images: [screenshot], ...(index ? { model: imageModel } : {}) });
    assert.equal(sent.prompt, input.prompt);
    assert.equal(sent.answer, assistant);
    if (provider === "antigravity") {
      assert.deepEqual(sent.activities.map(({ activityId, label, detail }) => ({
        activityId, label, status: JSON.parse(detail!).status, input: JSON.parse(detail!).rawInput,
      })), [{ activityId: "image-tool", label: "Inspect image", status: "completed", input: { file: "Screenshot.png" } }]);
    }
    assert.deepEqual(sent.images?.map(({ name, mimeType }) => ({ name, mimeType })),
      [{ name: screenshot.name, mimeType: screenshot.mimeType }]);
    const thumbnail = await fetch(`${base}/images/${sent.images![0].id}`);
    assert.equal(thumbnail.headers.get("content-type"), screenshot.mimeType);
    assert.equal(thumbnail.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(Buffer.from(await thumbnail.arrayBuffer()).toString("base64"), screenshot.data);

    if (provider === "codex") {
      const retried = await run({ ...input, retryTurnId: sent.id, resumeCodexThread: nativeSessionId });
      assert.notEqual(retried.images?.[0].id, sent.images?.[0].id);
    }
    const { turns: saved } = await (await fetch(`${base}/threads/${thread.id}`)).json() as { turns: Turn[] };
    assert.equal(saved.length, provider === "antigravity" ? 1 : 2);
    assert.deepEqual(saved[index].images, sent.images);
    await service.close();
    const reopened = new Store(storage);
    try {
      assert.deepEqual(reopened.turns(thread.id)[index].images, sent.images);
      reopened.deleteThread(thread.id);
      assert.equal(reopened.image(sent.images![0].id), undefined);
    } finally { reopened.close(); }
  });
}

test("image viewer clamps pan bounds to keep images reachable and re-centered when zoomed out", () => {
  const stage = { width: 1178, height: 667 };
  const bounds = viewerPanBounds({ width: 2400, height: 1600 }, stage, 1);
  assert.deepEqual(bounds, { x: 627, y: 482.5 });
  assert.deepEqual(clampViewerPan({ x: 900, y: -900 }, bounds), { x: 627, y: -482.5 });
  assert.deepEqual(clampViewerPan({ x: -120, y: 80 }, bounds), { x: -120, y: 80 });

  const fittedBounds = viewerPanBounds({ width: 2400, height: 1600 }, stage, 0.25);
  assert.deepEqual(fittedBounds, { x: 0, y: 0 });
  assert.deepEqual(clampViewerPan({ x: 400, y: 300 }, fittedBounds), { x: 0, y: 0 });
});

test("image viewer stage constrains grid tracks so fit-mode images are not clipped", async () => {
  const css = await readFile(new URL("../src/style.css", import.meta.url), "utf8");
  const stageRule = css.match(/\.image-viewer-stage\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(stageRule, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(stageRule, /grid-template-rows:\s*minmax\(0,\s*1fr\)/);
  const fitRule = css.match(/\.image-viewer-media\.fit\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(fitRule, /min-width:\s*0/);
  assert.match(fitRule, /min-height:\s*0/);
  const dialogRule = css.match(/\.ui-dialog\.image-dialog\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(dialogRule, /overflow:\s*hidden/);
});
