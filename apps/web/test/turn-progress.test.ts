import assert from "node:assert/strict";
import { test } from "node:test";
import { updateActivity, type Activity } from "../src/types.ts";
import { progressWarning, trackProgress } from "../src/turn-progress.ts";

test("counts distinct steps past the old limits and merges late updates", () => {
  let steps: Activity[] = [];
  for (let i = 0; i < 171; i++) {
    steps = updateActivity(steps, { kind: "tool", label: "Reading", activityId: String(i) });
    steps = updateActivity(steps, { kind: "command", label: "Testing", commandId: String(i) });
  }
  steps = updateActivity(steps, { kind: "tool", label: "Read", activityId: "0" });
  steps = updateActivity(steps, { kind: "command", label: "Tested", commandId: "0" });
  assert.equal(steps.length, 342);
  assert.equal(steps[0].label, "Read");
  assert.equal(steps[1].label, "Tested");
});

test("ignores usage updates, suppresses alerts during input and resets after a response", () => {
  const start = { lastActivity: 0, lastResult: 0 };
  assert.equal(trackProgress(start, { type: "steerable", enabled: true }, 170000), start);
  assert.equal(progressWarning(start, 179999, false), undefined);
  assert.match(progressWarning(start, 180000, false)!, /No activity/);
  assert.equal(progressWarning(start, 700000, true), undefined);
  const answered = trackProgress(start, { type: "resolved", requestId: "1" }, 700000);
  assert.equal(progressWarning(answered, 700001, false), undefined);
});

test("reasoning and scratch edits show activity while only reported project edits and replies reset the result timer", () => {
  const start = { lastActivity: 0, lastResult: 0 };
  const thinking = trackProgress(start, { type: "reasoning", text: "thinking" }, 590000);
  const edit = (path: string) => trackProgress(thinking, { type: "activity", label: "Edit",
    activity: { kind: "file_change", label: "Edit", files: [path] } }, 599000, "/repo");
  const scratch = edit("/repo-temp/test.ts");
  assert.equal(scratch.lastActivity, 599000);
  assert.equal(progressWarning(scratch, 599999, false), undefined);
  assert.match(progressWarning(scratch, 600000, false)!, /No reply/);
  assert.equal(progressWarning(edit("file:///repo/main.ts"), 600000, false), undefined);
  assert.equal(progressWarning(trackProgress(scratch, { type: "text", text: "Done" }, 600000), 600001, false), undefined);
});
