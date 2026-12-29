import assert from "node:assert/strict";
import { test } from "node:test";
import { activityFiles, stepFilePaths } from "../src/activity-files.ts";
import { projectFileHref, projectFileLocation, relativeProjectPath } from "../src/links.ts";
import { insertFileMention, messageFileMentions } from "../src/mentions.ts";
import { updateActivity } from "../src/types.ts";

test("recognizes message file references while preserving surrounding prose", () => {
  const text = 'Review (@src/entry.ts), @"docs/My \\"file\\".md" and @README. Ask @someone or a@b.com.';
  const references = messageFileMentions(text);
  assert.deepEqual(references.map(({ start, end, query }) => [text.slice(start, end), query]), [
    ["@src/entry.ts", "src/entry.ts"],
    ['@"docs/My \\"file\\".md"', 'docs/My "file".md'],
    ["@README", "README"],
  ]);
  for (const path of ["a", "foo/bar.", "src/a@b.ts", "图纸.文件", "config:12"]) {
    const { draft } = insertFileMention("@", { start: 0, end: 1, query: "" }, path);
    assert.equal(messageFileMentions(draft)[0]?.query, path);
  }
});

test("preserves link line ranges and literal path punctuation", () => {
  assert.deepEqual(projectFileLocation("file:///repo/Read%20Me.md#L8-L12"), { path: "/repo/Read Me.md", line: "8-12" });
  assert.deepEqual(projectFileLocation("src/main.ts:42:8"), { path: "src/main.ts", line: "42:8" });
  assert.deepEqual(projectFileLocation(projectFileHref("src/a#b:8")), { path: "./src/a#b:8", line: undefined });
  assert.equal(projectFileHref("~/Downloads/note.txt"), "~/Downloads/note.txt");
  assert.equal(relativeProjectPath("/repo/src/main.ts", "/repo"), "src/main.ts");
  assert.equal(relativeProjectPath("/repo-other/src/main.ts", "/repo"), "/repo-other/src/main.ts");
});

test("retains structured file paths through truncated details and later activity updates", () => {
  const files = activityFiles("file_change", "Edit", { rawInput: { content: "x".repeat(30_000), file_path: "src/main.ts" } });
  assert.deepEqual(files, ["src/main.ts"]);
  const started = { kind: "file_change", label: "Edit", activityId: "file-1", files } as const;
  const completed = { kind: "file_change", label: "Edit", activityId: "file-1", detail: '{"status":"completed"}' } as const;
  assert.deepEqual(stepFilePaths(updateActivity([started], completed)[0]), ["src/main.ts"]);
  assert.deepEqual(stepFilePaths({ kind: "tool", label: "Read", detail: '{"file_path":"docs/guide.md"}' }), ["docs/guide.md"]);
  assert.deepEqual(activityFiles("command", "Check", { cwd: "/repo/src", commandActions: [{ type: "read", path: "index.ts" }] }), ["/repo/src/index.ts"]);
  assert.deepEqual(activityFiles("tool", "Web search", { path: "example.com" }), []);
});
