import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { AntigravityDriver, ClaudeDriver, CodexDriver, DeepSeekDriver, PiDriver, type HarnessDriver } from "@baton/harness";
import { historyRequest } from "./history-client.ts";
import { createApi } from "../server/api.ts";
import { loadThreadImage, sniffDisplayImageType } from "../server/images.ts";
import { Store } from "../server/store.ts";
import type { Opened, Provider, StreamMessage, ThreadView } from "../src/types.ts";

const pngV1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2sAAAAASUVORK5CYII=", "base64");
const pngV2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const gif1x1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const svgSample = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<!-- comment --><svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');

test("sniffs supported display image formats and rejects non-images", () => {
  assert.equal(sniffDisplayImageType(pngV1), "image/png");
  assert.equal(sniffDisplayImageType(gif1x1), "image/gif");
  assert.equal(sniffDisplayImageType(svgSample), "image/svg+xml");
  assert.equal(sniffDisplayImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])), "image/jpeg");
  const webp = Buffer.alloc(16);
  webp.write("RIFF", 0, "latin1");
  webp.writeUInt32LE(8, 4);
  webp.write("WEBP", 8, "latin1");
  assert.equal(sniffDisplayImageType(webp), "image/webp");
  const avif = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]);
  assert.equal(sniffDisplayImageType(avif), "image/avif");
  const bmp = Buffer.alloc(14);
  bmp.write("BM", 0, "latin1");
  bmp.writeUInt32LE(14, 2);
  assert.equal(sniffDisplayImageType(bmp), "image/bmp");
  const ico = Buffer.from([0, 0, 1, 0, 1, 0]);
  assert.equal(sniffDisplayImageType(ico), "image/x-icon");

  assert.equal(sniffDisplayImageType(Buffer.from("plain text")), undefined);
  assert.equal(sniffDisplayImageType(Buffer.from("<html><body><svg></svg></body></html>")), undefined);
  assert.equal(sniffDisplayImageType(Buffer.from("<svg>\0</svg>")), undefined);
});

test("enforces maxBytes limit before serving local images", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baton-image-limit-"));
  try {
    await writeFile(join(dir, "shot.png"), pngV1);
    const result = await loadThreadImage({
      projectPath: dir,
      src: "shot.png",
      referenceTurns: [],
      maxBytes: 16,
    });
    assert.deepEqual(result, { status: "too_large" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("serves project, checkpoint, external referenced, and attachment preview images safely", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-image-display-"));
  const storage = join(root, "data");
  const outsideDir = join(root, "outside");
  await mkdir(outsideDir, { recursive: true });
  const externalShot = join(outsideDir, "my shot.png");
  const externalSecretImg = join(outsideDir, "unreferenced.png");
  const externalText = join(outsideDir, "secret.txt");
  const externalCollision = join(outsideDir, "shot.png");
  const externalCollisionBak = join(outsideDir, "shot.png.bak");
  const liveShot = join(outsideDir, "live.png");
  await writeFile(externalShot, pngV1);
  await writeFile(externalSecretImg, pngV2);
  await writeFile(externalText, "PRIVATE_KEY=123");
  await writeFile(externalCollision, pngV2);
  await writeFile(externalCollisionBak, pngV1);
  await writeFile(liveShot, gif1x1);

  let projectPath = "";
  let step = 0;
  let releaseLiveTurn: (() => void) | undefined;
  let liveStarted = Promise.withResolvers<void>();

  const driver = (kind: Provider): HarnessDriver => ({
    kind,
    async probe() { return { available: true, signedIn: true, models: [] }; },
    async deleteNativeSession() {},
    async openSession(cwd, _id, _mode, options) {
      await historyRequest(options!.historyMcp!, "tools/list");
      return {
        nativeSessionId: randomUUID(),
        async setModel() {},
        async *startTurn() {
          step++;
          if (step === 1) {
            await mkdir(join(cwd, "docs", "sub dir"), { recursive: true });
            await writeFile(join(cwd, ".gitignore"), "ignored/\n");
            await mkdir(join(cwd, "ignored"), { recursive: true });
            await writeFile(join(cwd, "docs", "sub dir", "图示.png"), pngV1);
            await writeFile(join(cwd, "docs", "icon.svg"), svgSample);
            await writeFile(join(cwd, "docs", "fake.png"), "not actually a png");
            await writeFile(join(cwd, "ignored", "artifact.png"), gif1x1);
            await symlink(externalSecretImg, join(cwd, "docs", "escape.png"));
            yield {
              kind: "assistant_text",
              text: [
                `![Ext](${pathToFileURL(externalShot).href})`,
                `![Text](${externalText})`,
                `![Bak](${externalCollisionBak})`,
              ].join("\n"),
            };
          } else if (step === 2) {
            // Rerun variant does NOT create docs/sub dir/图示.png, only docs/alt.png.
            await mkdir(join(cwd, "docs"), { recursive: true });
            await writeFile(join(cwd, "docs", "alt.png"), pngV2);
            yield { kind: "assistant_text", text: "![Alt](docs/alt.png)" };
          } else if (step === 3) {
            yield { kind: "assistant_text", text: `![Live](${liveShot})` };
            liveStarted.resolve();
            await new Promise<void>((resolve) => { releaseLiveTurn = resolve; });
          }
          yield { kind: "done", status: "completed" };
        },
        respondApproval() {}, respondUserInput() {}, async interrupt() {}, async close() {},
      };
    },
  });

  const service = createApi({
    directory: storage,
    drivers: {
      codex: driver("codex"), antigravity: driver("antigravity"), claude: driver("claude"),
      deepseek: driver("deepseek"), pi: driver("pi"),
    },
  });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, payload: unknown) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(payload),
  });
  const runTurn = async (payload: unknown) => {
    const response = await post("/turns", payload);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const finished = body.trim().split("\n").map((line) => JSON.parse(line) as StreamMessage).at(-1);
    assert.ok(finished?.type === "finished");
    assert.equal(finished.turn.status, "completed", finished.turn.error ?? undefined);
    return finished.turn;
  };

  t.after(async () => {
    releaseLiveTurn?.();
    await service.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
    if (projectPath) await rm(projectPath, { recursive: true, force: true });
  });

  const { project, thread } = await (await post("/scratch", {})).json() as Opened;
  projectPath = project.path;

  // Turn 1 with mixed attachments (PNG -> turn_images; GIF, SVG, BIN -> turn_attachments)
  const turn1 = await runTurn({
    threadId: thread.id, provider: "codex", modelLabel: "Fixture", prompt: "Generate screenshots",
    attachments: [
      { name: "shot.png", mimeType: "image/png", data: pngV1.toString("base64") },
      { name: "anim.gif", mimeType: "application/octet-stream", data: gif1x1.toString("base64") },
      { name: "vector.svg", mimeType: "application/octet-stream", data: svgSample.toString("base64") },
      { name: "raw.bin", mimeType: "application/octet-stream", data: Buffer.from("hello").toString("base64") },
    ],
  });

  // 1. Attachment previews & image download query param
  assert.equal(turn1.images?.length, 1);
  assert.equal(turn1.attachments?.length, 3);
  const imgDownload = await fetch(`${base}/images/${turn1.images![0].id}?download=1`);
  assert.equal(imgDownload.status, 200);
  assert.equal(imgDownload.headers.get("content-disposition"), "attachment; filename*=UTF-8''shot.png");
  assert.equal(imgDownload.headers.get("cache-control"), "no-store");

  const gifAtt = turn1.attachments!.find(({ name }) => name === "anim.gif")!;
  const svgAtt = turn1.attachments!.find(({ name }) => name === "vector.svg")!;
  const binAtt = turn1.attachments!.find(({ name }) => name === "raw.bin")!;

  const gifPreview = await fetch(`${base}/attachments/${gifAtt.id}/preview`);
  assert.equal(gifPreview.status, 200);
  assert.equal(gifPreview.headers.get("content-type"), "image/gif");
  assert.deepEqual(Buffer.from(await gifPreview.arrayBuffer()), gif1x1);

  const svgPreview = await fetch(`${base}/attachments/${svgAtt.id}/preview`);
  assert.equal(svgPreview.status, 200);
  assert.equal(svgPreview.headers.get("content-type"), "image/svg+xml");
  assert.equal(svgPreview.headers.get("content-security-policy"), "default-src 'none'; sandbox");

  assert.equal((await fetch(`${base}/attachments/${binAtt.id}/preview`)).status, 415);
  assert.equal((await fetch(`${base}/attachments/${gifAtt.id}/preview`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  })).status, 403);

  // 2. Project local images (relative, encoded, file://, SVG sandbox)
  const imageUrl = (src: string, turnId?: string) => {
    const params = new URLSearchParams({ src });
    if (turnId) params.set("turnId", turnId);
    return `${base}/threads/${thread.id}/image?${params}`;
  };

  const projectPng = await fetch(imageUrl("./docs/sub%20dir/%E5%9B%BE%E7%A4%BA.png", turn1.id));
  assert.equal(projectPng.status, 200);
  assert.equal(projectPng.headers.get("content-type"), "image/png");
  assert.equal(projectPng.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(projectPng.headers.get("x-content-type-options"), "nosniff");
  assert.match(projectPng.headers.get("cache-control") ?? "", /immutable/);
  assert.deepEqual(Buffer.from(await projectPng.arrayBuffer()), pngV1);

  const projectSvg = await fetch(imageUrl("docs/icon.svg", turn1.id));
  assert.equal(projectSvg.status, 200);
  assert.equal(projectSvg.headers.get("content-type"), "image/svg+xml");
  assert.equal(projectSvg.headers.get("content-security-policy"), "default-src 'none'; sandbox");

  // 3. Security checks: fake image, symlink escape (both checkpoint 120000 and workspace), traversal, cross-site
  assert.equal((await fetch(imageUrl("docs/fake.png", turn1.id))).status, 415);
  assert.equal((await fetch(imageUrl("docs/escape.png", turn1.id))).status, 404);
  assert.equal((await fetch(imageUrl("docs/escape.png"))).status, 404);
  assert.equal((await fetch(imageUrl("../outside/my shot.png", turn1.id))).status, 404);
  assert.equal((await fetch(imageUrl("docs/icon.svg", turn1.id), {
    headers: { "Sec-Fetch-Site": "cross-site" },
  })).status, 403);

  // 4. Checkpoint fidelity after disk mutation & gitignored fallback
  await writeFile(join(projectPath, "docs", "sub dir", "图示.png"), pngV2);
  const fromCheckpoint = await fetch(imageUrl("docs/sub dir/图示.png", turn1.id));
  assert.equal(fromCheckpoint.status, 200);
  assert.deepEqual(Buffer.from(await fromCheckpoint.arrayBuffer()), pngV1);

  const fromWorkspace = await fetch(imageUrl("docs/sub dir/图示.png"));
  assert.equal(fromWorkspace.status, 200);
  assert.equal(fromWorkspace.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await fromWorkspace.arrayBuffer()), pngV2);

  const ignoredImg = await fetch(imageUrl("ignored/artifact.png", turn1.id));
  assert.equal(ignoredImg.status, 200);
  assert.equal(ignoredImg.headers.get("content-type"), "image/gif");

  // 5. External absolute local image: referenced allowed, unreferenced blocked, non-image rejected, boundary guarded
  const extAllowed = await fetch(imageUrl(externalShot, turn1.id));
  assert.equal(extAllowed.status, 200);
  assert.equal(extAllowed.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await extAllowed.arrayBuffer()), pngV1);

  const extFileUri = await fetch(imageUrl(pathToFileURL(externalShot).href, turn1.id));
  assert.equal(extFileUri.status, 200);

  assert.equal((await fetch(imageUrl(externalSecretImg, turn1.id))).status, 404);
  assert.equal((await fetch(imageUrl(externalText, turn1.id))).status, 415);
  assert.equal((await fetch(imageUrl(externalCollision, turn1.id))).status, 404);

  // 6. Variant isolation: rerun creates docs/alt.png without docs/sub dir/图示.png
  const turn1b = await runTurn({
    threadId: thread.id, provider: "claude", modelLabel: "Fixture", prompt: "Rerun", rerunOfTurnId: turn1.id,
  });
  // turn1b is now active (has docs/alt.png); turn1 is now unapplied (has docs/sub dir/图示.png, NOT docs/alt.png).
  assert.equal((await fetch(imageUrl("docs/alt.png", turn1b.id))).status, 200);
  assert.equal((await fetch(imageUrl("docs/alt.png", turn1.id))).status, 404);
  assert.equal((await fetch(imageUrl("docs/sub dir/图示.png", turn1.id))).status, 200);
  assert.equal((await fetch(imageUrl("docs/sub dir/图示.png", turn1b.id))).status, 404);

  // 7. Live streaming turn exposes in-memory referenced external image before completion
  liveStarted = Promise.withResolvers<void>();
  const liveResponsePromise = post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "Fixture", prompt: "Stream external image",
  });
  await liveStarted.promise;
  const liveImage = await fetch(imageUrl(liveShot));
  assert.equal(liveImage.status, 200);
  assert.equal(liveImage.headers.get("content-type"), "image/gif");
  releaseLiveTurn?.();
  const liveBody = await (await liveResponsePromise).text();
  assert.match(liveBody, /"type":"finished"/);
});

test("streams, stores, serves, and cleans up Codex imageGeneration and ACP protocol image outputs", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baton-assistant-images-"));
  const storage = join(root, "data");
  const nativeSessionId = randomUUID();
  const payload = JSON.stringify({
    native: nativeSessionId,
    png: pngV1.toString("base64"),
    gif: gif1x1.toString("base64"),
    svg: svgSample.toString("base64"),
  });

  const codexCommand = [process.execPath, "-e", `
    const { native, png } = JSON.parse(process.argv[1]);
    const send = (value) => console.log(JSON.stringify(value));
    const notify = (method, params) => send({ method, params });
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const result = (value) => send({ id, result: value });
      switch (method) {
        case "initialized": break;
        case "initialize": result({}); break;
        case "project/list": result({ data: [] }); break;
        case "thread/start": case "thread/resume": result({ thread: { id: native } }); break;
        case "turn/start": {
          const turnId = crypto.randomUUID();
          const itemId = "img-" + turnId;
          result({ turn: { id: turnId } });
          notify("turn/started", { threadId: native, turn: { id: turnId } });
          notify("item/started", { threadId: native, turnId, item: { type: "imageGeneration", id: itemId, status: "inProgress" } });
          notify("item/completed", {
            threadId: native, turnId,
            item: { type: "imageGeneration", id: itemId, status: "completed", revisedPrompt: "Rainy Tokyo ramen shop", result: png },
          });
          notify("item/agentMessage/delta", { threadId: native, turnId, delta: "Generated a rainy Tokyo scene." });
          notify("turn/completed", { threadId: native, turn: { id: turnId, status: "completed" } });
          break;
        }
        default: result({}); break;
      }
    });
  `, "--", payload] as const;

  const agyCommand = [process.execPath, "-e", `
    const { native, gif, svg } = JSON.parse(process.argv[1]);
    const send = (value) => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const update = (payload) => send({ method: "session/update", params: { sessionId: native, update: payload } });
    require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
      const { id, method, params } = JSON.parse(line);
      const result = (value) => send({ id, result: value });
      switch (method) {
        case "initialize": result({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } }); break;
        case "session/new": case "session/load": {
          const [history] = params.mcpServers;
          if (history) await (await fetch(history.url, {
            method: "POST", headers: Object.fromEntries(history.headers.map(({ name, value }) => [name, value])),
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          })).json();
          result({ sessionId: native });
          break;
        }
        case "session/set_mode": case "session/set_model": result({}); break;
        case "session/prompt":
          update({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/gif", data: gif } });
          update({
            sessionUpdate: "tool_call_update", toolCallId: "svg-tool", title: "Render SVG", kind: "other", status: "completed",
            content: [{ type: "content", content: { type: "image", mimeType: "image/svg+xml", data: svg } }],
          });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done rendering." } });
          result({ stopReason: "end_turn" });
          break;
        default: result({}); break;
      }
    });
  `, "--", payload] as const;

  const service = createApi({
    directory: storage,
    drivers: {
      codex: new CodexDriver(codexCommand),
      antigravity: new AntigravityDriver(agyCommand),
      claude: new ClaudeDriver([join(root, "unused-claude")]),
      deepseek: new DeepSeekDriver([join(root, "unused-dsh")], storage),
      pi: new PiDriver([join(root, "unused-pi")], storage),
    },
  });
  const server = createServer((req, res) => service.handle(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  const post = (path: string, body: unknown) => fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton": "1" }, body: JSON.stringify(body),
  });

  let cwd: string | undefined;
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  const { project, thread } = await (await post("/scratch", {})).json() as Opened;
  cwd = project.path;

  const codexRes = await post("/turns", {
    threadId: thread.id, provider: "codex", modelLabel: "Fixture", prompt: "Generate an image",
  });
  const codexEvents = (await codexRes.text()).trim().split("\n").map((line) => JSON.parse(line) as StreamMessage);
  const streamedImage = codexEvents.find((event) => event.type === "assistant_image");
  assert.ok(streamedImage?.type === "assistant_image");
  assert.equal(streamedImage.image.mimeType, "image/png");
  assert.equal(streamedImage.image.alt, "Rainy Tokyo ramen shop");
  assert.equal(streamedImage.image.name, "generated-image-1.png");

  const codexFinished = codexEvents.at(-1);
  assert.ok(codexFinished?.type === "finished");
  assert.deepEqual(codexFinished.turn.assistantImages, [streamedImage.image]);
  const genActivity = codexFinished.turn.activities.find(({ label }) => label === "Image Generation");
  assert.ok(genActivity?.detail);
  assert.doesNotMatch(genActivity.detail, /iVBORw0KGgo/);

  const servedPng = await fetch(`${base}/images/${streamedImage.image.id}`);
  assert.equal(servedPng.status, 200);
  assert.equal(servedPng.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await servedPng.arrayBuffer()), pngV1);

  const downloadPng = await fetch(`${base}/images/${streamedImage.image.id}?download=1`);
  assert.equal(downloadPng.status, 200);
  assert.equal(downloadPng.headers.get("content-disposition"), "attachment; filename*=UTF-8''generated-image-1.png");

  const agyRes = await post("/turns", {
    threadId: thread.id, provider: "antigravity", modelLabel: "Fixture", prompt: "Render images",
  });
  const agyEvents = (await agyRes.text()).trim().split("\n").map((line) => JSON.parse(line) as StreamMessage);
  const agyFinished = agyEvents.at(-1);
  assert.ok(agyFinished?.type === "finished");
  assert.equal(agyFinished.turn.assistantImages?.length, 2);
  assert.equal(agyFinished.turn.assistantImages![0].mimeType, "image/gif");
  assert.equal(agyFinished.turn.assistantImages![1].mimeType, "image/svg+xml");

  const servedSvg = await fetch(`${base}/images/${agyFinished.turn.assistantImages![1].id}`);
  assert.equal(servedSvg.status, 200);
  assert.equal(servedSvg.headers.get("content-type"), "image/svg+xml");
  assert.equal(servedSvg.headers.get("content-security-policy"), "default-src 'none'; sandbox");

  const view = await (await fetch(`${base}/threads/${thread.id}`)).json() as ThreadView;
  assert.deepEqual(view.turns[0].assistantImages, [streamedImage.image]);
  assert.equal(view.turns[1].assistantImages?.length, 2);

  await service.close();
  const reopened = new Store(storage);
  try {
    assert.deepEqual(reopened.turns(thread.id)[0].assistantImages, [streamedImage.image]);
    assert.equal(reopened.turnImages(view.turns[0].id).length, 0);
    reopened.deleteThread(thread.id);
    assert.equal(reopened.image(streamedImage.image.id), undefined);
  } finally {
    reopened.close();
  }
});
