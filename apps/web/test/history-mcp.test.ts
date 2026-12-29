import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scratchProject, snapshot } from "../server/git.ts";
import { buildHandoffNotice, HistoryMcpServer } from "../server/history-mcp.ts";
import type { Turn } from "../src/types.ts";

test("history MCP authenticates, isolates active branches, pages content and retrieves original attachments", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-history-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = await scratchProject(join(directory, "repo"));
  const file = join(project.path, "message.txt");
  const base = await snapshot(project.path);
  await writeFile(file, "temporary change\n");
  const middle = await snapshot(project.path);
  await writeFile(file, "final change\n");
  const tip = await snapshot(project.path);
  const binary = Buffer.from([0, 250, 3]);
  const image = Buffer.from([1, 2, 3]);
  const attachmentText = "line one\nline two";
  const attachments = [
    { id: randomUUID(), name: "notes.txt", data: Buffer.from(attachmentText) },
    { id: randomUUID(), name: "bytes.bin", data: binary },
  ];
  const imageId = randomUUID();
  const history = new HistoryMcpServer({
    attachment: (id) => attachments.find((item) => item.id === id),
    image: (id) => id === imageId ? { id, name: "reply.png", mimeType: "image/png", data: image } : undefined,
  });
  t.after(() => history.close());
  const first = await history.issue();
  const second = await history.issue();
  t.after(async () => {
    await first.close();
    await second.close();
  });
  const raw = (method: string, params: unknown = {}, token = first.config.token) => fetch(first.config.url, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: 3, jsonrpc: "2.0", method, params }),
  });
  assert.equal((await raw("tools/list", {}, second.config.token.slice(0, 63) + "z")).status, 401);
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(first.config.url, { headers: { Host: "other.local", Authorization: `Bearer ${first.config.token}` } },
      (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject).end();
  });
  assert.equal(hostStatus, 403);
  const headers = { Authorization: `Bearer ${first.config.token}` };
  assert.equal((await fetch(first.config.url, { headers })).status, 405);
  assert.equal((await (await raw("server/discover")).json()).error.code, -32601);
  assert.equal((await (await raw("initialize", { protocolVersion: "2025-11-25" })).json()).result.protocolVersion, "2025-11-25");
  const { result: { tools } } = await (await raw("tools/list")).json();
  assert.deepEqual(tools.map(({ name }: { name: string }) => name), ["list_turns", "get_turns", "search_turns", "get_diff", "get_attachment"]);
  assert.ok(tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint));
  assert.equal(await first.waitForTools(t.signal), true);

  const call = async (name: string, args: object = {}, token?: string) => {
    const response = await raw("tools/call", { name, arguments: args }, token);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    const text = result.content[0].text;
    assert.ok(text.length <= 48_000);
    assert.doesNotMatch(text, /hidden-activity|hidden-thought/);
    return { data: JSON.parse(text), content: result.content, isError: result.isError };
  };
  assert.equal((await call("list_turns")).isError, true);
  const threadId = randomUUID();
  const turn = (prompt: string): Turn => ({
    id: randomUUID(), parentId: null, threadId, provider: "codex", model: "test", modelLabel: "Test",
    prompt, answer: "", changes: [], reasoning: "hidden-thought", activities: [{ kind: "tool", label: "hidden-activity" }],
    status: "completed", createdAt: 1, completedAt: 2, error: null,
  });
  const answer = "\\\"\n😀".repeat(20_000);
  const ancestor = {
    ...turn("A phrase from the first turn"), baseCheckpoint: base, afterCheckpoint: middle, answer,
    steers: [{ id: randomUUID(), prompt: "literal [needle]", createdAt: 2 },
      { id: randomUUID(), prompt: "Follow-up clarification", createdAt: 3 }],
    attachments, assistantImages: [{ id: imageId, name: "reply.png", mimeType: "image/png" as const }],
  };
  const interrupted = { ...turn("Interrupted request"), parentId: ancestor.id, status: "interrupted" as const };
  const selected = { ...turn("Selected variant"), parentId: interrupted.id, baseCheckpoint: middle, afterCheckpoint: tip };
  const active = { ...turn("Active request"), parentId: selected.id, status: "running" as const, completedAt: null };
  const sibling = { ...turn("Sibling only"), parentId: ancestor.id };
  const turns = [ancestor, selected];
  first.bind({ projectPath: project.path, turns, branchTurns: [ancestor, interrupted, selected, active], unseen: [2] });
  second.bind({ projectPath: project.path, turns: [sibling], unseen: [1] });
  const notice = await buildHandoffNotice(project.path, turns, [2], 1);
  assert.match(notice!, /Since your turn #1.*#2/);
  assert.doesNotMatch(notice!, /Selected variant|A phrase/);
  const { data: list } = await call("list_turns", { limit: 1 });
  assert.equal(list.total_turns, 2);
  assert.equal(list.next_from_turn, 2);
  assert.deepEqual(list.unseen_range, { from: 2, to: 2 });
  assert.equal((await call("list_turns", { unseen_only: true })).data.turns[0].turn_id, selected.id);
  assert.equal((await call("list_turns", {}, second.config.token)).data.turns[0].turn_id, sibling.id);
  assert.equal((await call("get_turns", { turns: [3] })).isError, true);
  assert.equal((await call("get_turns", { turns: [1], fields: ["activities"] })).isError, true);
  assert.equal((await call("get_turns", { turn_id: sibling.id, fields: ["prompt"] })).isError, true);
  assert.equal((await call("get_turns", { turn_id: ancestor.id, turns: [1] })).isError, true);
  for (const turn of [interrupted, active]) {
    const { data } = await call("get_turns", { turn_id: turn.id, fields: ["prompt"] });
    assert.equal(data.turns[0].turn_id, turn.id);
    assert.equal(data.turns[0].prompt, turn.prompt);
    assert.equal(data.turns[0].turn, undefined);
  }
  const { data: steer } = await call("get_turns", { turn_id: ancestor.id, fields: ["steers"], steer_offset: 1 });
  assert.equal(steer.turns[0].steers[0].prompt, "Follow-up clarification");
  assert.equal((await call("search_turns", { query: "Sibling only" })).data.matches.length, 0);
  assert.equal((await call("search_turns", { query: "[needle]", scope: ["steers"] })).data.matches[0].turn, 1);
  let restored = "";
  let offset: number | undefined = 0;
  do {
    const { data } = await call("get_turns", { turn_id: ancestor.id, fields: ["answer"], char_offset: offset, max_chars_per_field: 40_000 });
    const entry = data.turns[0];
    assert.equal(entry.turn, 1);
    assert.ok(entry.answer.length);
    restored += entry.answer;
    offset = entry.next_char_offset;
  } while (offset !== undefined);
  assert.equal(restored === answer, true);

  const { data: single } = await call("get_diff", { turn: 1 });
  assert.match(single.patch, /\+temporary change/);
  const { data: combined } = await call("get_diff", { from_turn: 1, to_turn: 2, max_chars: 31 });
  assert.equal(combined.next_char_offset, 31);
  const { data: remaining } = await call("get_diff", { from_turn: 1, to_turn: 2, char_offset: 31 });
  assert.match(combined.patch + remaining.patch, /\+final change/);
  assert.doesNotMatch(combined.patch + remaining.patch, /temporary change/);
  const { data: stats } = await call("get_diff", { from_turn: 1, to_turn: 2, stat_only: true });
  assert.deepEqual(stats.files, [{ path: "message.txt", additions: 1, deletions: 0, binary: false, status: "A" }]);
  const { data: notes } = await call("get_attachment", { turn: 1, name: "notes.txt", max_chars: 8 });
  assert.equal(notes.text, attachmentText.slice(0, 8));
  assert.equal(notes.next_char_offset, 8);
  const { data: staged } = await call("get_attachment", { turn: 1, name: "bytes.bin" });
  assert.deepEqual(await readFile(staged.local_path), binary);
  assert.deepEqual((await call("get_attachment", { turn: 1, name: "reply.png" })).content[1],
    { type: "image", mimeType: "image/png", data: image.toString("base64") });
  assert.equal((await call("get_attachment", { turn: 1, name: "notes.txt" }, second.config.token)).isError, true);
  await first.release();
  await assert.rejects(access(staged.local_path));
  assert.equal((await call("get_turns", { turns: [1] })).isError, true);
  // Reusing a warmed connection replaces its history view for the next turn.
  const longHistory = [ancestor, ...Array.from({ length: 23 }, (_, i) => turn(`Later message ${i + 1}`))];
  first.bind({ projectPath: project.path, turns: longHistory, unseen: [], stageImages: true });
  assert.equal((await call("list_turns")).data.total_turns, 24);
  assert.equal((await call("get_turns", { turns: [1], fields: ["prompt"] })).data.turns[0].prompt, ancestor.prompt);
  const { data: fallback } = await call("get_attachment", { turn: 1, name: "reply.png" });
  assert.deepEqual(await readFile(fallback.local_path), image);
  assert.equal((await call("get_attachment", { turn: 1, name: "reply.png" })).data.local_path, fallback.local_path);
  await first.close();
  await assert.rejects(access(fallback.local_path));
  assert.equal((await raw("tools/list")).status, 401);
  const inactive = await history.issue();
  const waiting = inactive.waitForTools(new AbortController().signal);
  await inactive.close();
  assert.equal(await waiting, false);
});

test("history MCP handles oversized default turns, strict offset guards, out-of-range lists, and long notice paths", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "baton-history-edge-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = await scratchProject(join(directory, "repo"));
  const longDir = join(project.path, "a".repeat(120), "b".repeat(120), "c".repeat(120));
  await rm(longDir, { recursive: true, force: true }).catch(() => {});
  const { mkdir } = await import("node:fs/promises");
  await mkdir(longDir, { recursive: true });
  const base = await snapshot(project.path);
  await writeFile(join(longDir, "d".repeat(60) + ".txt"), "hello\n");
  const after = await snapshot(project.path);

  const history = new HistoryMcpServer({ attachment: () => undefined, image: () => undefined });
  t.after(() => history.close());
  const lease = await history.issue();
  t.after(() => lease.close());

  const call = async (name: string, args: object = {}) => {
    const response = await fetch(lease.config.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${lease.config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    const text = result.content[0].text;
    assert.ok(text.length <= 48_000);
    return { data: JSON.parse(text), isError: result.isError };
  };

  const threadId = randomUUID();
  const heavyTurn: Turn = {
    id: randomUUID(), parentId: null, threadId, provider: "codex", model: "test", modelLabel: "Test",
    prompt: "p".repeat(30_000), answer: "a".repeat(30_000),
    steers: [{ id: randomUUID(), prompt: "s".repeat(30_000), createdAt: 2 }],
    changes: Array.from({ length: 120 }, (_, i) => ({
      path: `packages/deep/module-${i}/very-long-component-name-${i}.ts`, additions: i, deletions: 1, binary: false, patch: "",
    })),
    attachments: Array.from({ length: 4 }, (_, i) => ({ id: randomUUID(), name: `${"f".repeat(200)}-${i}.txt` })),
    images: Array.from({ length: 4 }, (_, i) => ({ id: randomUUID(), name: `${"i".repeat(200)}-${i}.png`, mimeType: "image/png" as const })),
    assistantImages: Array.from({ length: 16 }, (_, i) => ({ id: randomUUID(), name: `${"g".repeat(200)}-${i}.png`, mimeType: "image/png" as const })),
    activities: [], status: "completed", error: null, createdAt: 1, completedAt: 2,
    baseCheckpoint: base, afterCheckpoint: after,
  };
  const secondTurn: Turn = {
    id: randomUUID(), parentId: heavyTurn.id, threadId, provider: "codex", model: "test", modelLabel: "Test",
    prompt: "second", answer: "reply", changes: [], activities: [], status: "completed", error: null, createdAt: 3, completedAt: 4,
  };
  lease.bind({ projectPath: project.path, turns: [heavyTurn, secondTurn], unseen: [1, 2] });

  // Oversized single turn with all default fields must still fit cleanly instead of returning turns: [].
  const heavy = await call("get_turns", { turns: [1] });
  assert.equal(heavy.isError, undefined);
  assert.equal(heavy.data.turns.length, 1);
  assert.equal(heavy.data.turns[0].attachments_truncated, true);
  assert.equal(heavy.data.remaining_turns.length, 0);

  // Requesting attachments alone returns the full list.
  const allAttachments = await call("get_turns", { turns: [1], fields: ["attachments"] });
  assert.equal(allAttachments.isError, undefined);
  assert.equal(allAttachments.data.turns[0].attachments.length, 24);
  assert.equal(allAttachments.data.turns[0].attachments_truncated, undefined);

  // Multi-turn change_offset / steer_offset and multi-text-field char_offset must fail cleanly.
  assert.equal((await call("get_turns", { from_turn: 1, to_turn: 2, change_offset: 1 })).isError, true);
  assert.equal((await call("get_turns", { from_turn: 1, to_turn: 2, steer_offset: 1 })).isError, true);
  assert.equal((await call("get_turns", { turns: [1], fields: ["prompt", "answer"], char_offset: 10 })).isError, true);

  // Omitted to_turn with from_turn past the end returns an empty page instead of an inverted-range error.
  const pastEnd = await call("list_turns", { from_turn: 10 });
  assert.equal(pastEnd.isError, undefined);
  assert.deepEqual(pastEnd.data.turns, []);
  assert.equal(pastEnd.data.has_more, false);
  // Explicit reversed range still fails.
  assert.equal((await call("list_turns", { from_turn: 2, to_turn: 1 })).isError, true);

  // Notice with a single path exceeding the display budget must not say "+1 more".
  const notice = await buildHandoffNotice(project.path, [heavyTurn], [1], 0);
  assert.match(notice!, /Changed files \(1\): use get_diff\./);
  assert.doesNotMatch(notice!, /\+1 more/);

  // Fresh-session notice highlights the clean start and on-demand history usage.
  const freshNotice = await buildHandoffNotice(project.path, [heavyTurn, secondTurn], [1, 2], 0, { freshSession: true });
  assert.match(freshNotice!, /starts a fresh native session.*2 completed turns \(#1–#2\)/);
  assert.match(freshNotice!, /Only consult the baton_history tools if this request depends/);
});
