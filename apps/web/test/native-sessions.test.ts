import assert from "node:assert/strict";
import { test } from "node:test";
import { projectProviderSessions, resolveContextTurn, timelineSessionMeta } from "../src/native-sessions.ts";
import type { NativeSessionSummary, Turn } from "../src/types.ts";

const sessions: NativeSessionSummary[] = [
  {
    id: "codex-1", provider: "codex", index: 1, label: "First task", turnCount: 2,
    lastTurnId: "t1", lastUsedAt: 100, active: false, model: "gpt-5.4",
    contextUsage: { usedTokens: 150_000, contextWindow: 200_000 },
  },
  {
    id: "codex-2", provider: "codex", index: 2, label: "Second task", turnCount: 1,
    lastTurnId: "t2", lastUsedAt: 200, active: true, model: "gpt-5.4",
    contextUsage: { usedTokens: 20_000, contextWindow: 200_000 },
  },
  {
    id: "claude-1", provider: "claude", index: 1, label: "Claude task", turnCount: 1,
    lastTurnId: "t3", lastUsedAt: 300, active: true, model: "claude-sonnet",
  },
];

function makeTurn(overrides: Partial<Turn>): Turn {
  return {
    id: "turn", parentId: null, threadId: "thread", provider: "codex", model: "gpt-5.4", modelLabel: "GPT-5.4",
    prompt: "p", answer: "", activities: [], changes: [], status: "completed", error: null,
    createdAt: 1, completedAt: 2, ...overrides,
  };
}

test("projects active native session immediately while a switched or fresh turn is in flight or queued", () => {
  // While resuming Session #1 is running, Session #1 becomes the projected active session immediately.
  const runningS1 = projectProviderSessions(sessions, "codex", {
    provider: "codex", nativeSessionId: "codex-1",
  });
  assert.equal(runningS1.activeId, "codex-1");
  assert.equal(runningS1.pendingNewIndex, undefined);
  assert.deepEqual(runningS1.sessions.map(({ id, active }) => [id, active]), [
    ["codex-1", true],
    ["codex-2", false],
  ]);

  // While Session #1 is running, queueing a switch back to Session #2 projects Session #2 as active.
  const queuedS2 = projectProviderSessions(
    sessions,
    "codex",
    { provider: "codex", nativeSessionId: "codex-1" },
    [{ provider: "codex", nativeSessionId: "codex-2" }],
  );
  assert.equal(queuedS2.activeId, "codex-2");
  assert.deepEqual(queuedS2.sessions.map(({ id, active }) => [id, active]), [
    ["codex-1", false],
    ["codex-2", true],
  ]);

  // While a fresh session is running, no existing session is active and the pending session index advances to #3.
  const runningFresh = projectProviderSessions(sessions, "codex", {
    provider: "codex", freshSession: true,
  });
  assert.equal(runningFresh.activeId, undefined);
  assert.equal(runningFresh.pendingNewIndex, 3);
  assert.deepEqual(runningFresh.sessions.map(({ id, active }) => [id, active]), [
    ["codex-1", false],
    ["codex-2", false],
  ]);

  // Another provider running does not disturb Codex's projected active session.
  const otherProvider = projectProviderSessions(sessions, "codex", {
    provider: "claude", freshSession: true,
  });
  assert.equal(otherProvider.activeId, "codex-2");
  assert.equal(otherProvider.pendingNewIndex, undefined);
});

test("resolves context usage for the projected in-flight native session instead of leaking another session", () => {
  const t1 = makeTurn({
    id: "t1", nativeSessionId: "codex-1",
    contextUsage: { usedTokens: 150_000, contextWindow: 200_000 },
  });
  const t2 = makeTurn({
    id: "t2", parentId: "t1", nativeSessionId: "codex-2", freshSession: true,
    contextUsage: { usedTokens: 20_000, contextWindow: 200_000 },
  });
  const t3RunningS1 = makeTurn({
    id: "t3", parentId: "t2", nativeSessionId: "codex-1", status: "running", completedAt: null,
  });

  // While t3 is running on Session #1 without new usage yet, context usage stays aligned with Session #1 (150k), not Session #2 (20k).
  const runningS1 = projectProviderSessions(sessions, "codex", t3RunningS1);
  assert.deepEqual(
    resolveContextTurn([t1, t2, t3RunningS1], "codex", runningS1)?.contextUsage,
    { usedTokens: 150_000, contextWindow: 200_000 },
  );

  // While a fresh turn is running without usage yet, context usage does not leak Session #2's usage.
  const t3RunningFresh = makeTurn({
    id: "t3", parentId: "t2", freshSession: true, status: "running", completedAt: null,
  });
  const runningFresh = projectProviderSessions(sessions, "codex", t3RunningFresh);
  assert.equal(resolveContextTurn([t1, t2, t3RunningFresh], "codex", runningFresh), undefined);
});

test("timelineSessionMeta hides rerun branch forks and only marks explicit fresh or resumed sessions", () => {
  // Edit-and-rerun creates a separate branch session S2 on the rerun branch;
  // only S2 is selectable on this branch, so neither turn should show multi-session badges or "Resumed".
  const t1 = makeTurn({ id: "t1", provider: "antigravity", nativeSessionId: "agy-1", branchAnchorId: "" });
  const t2Rerun = makeTurn({ id: "t2b", parentId: "t1", provider: "antigravity", nativeSessionId: "agy-2", branchAnchorId: "t2b" });
  const rerunBranchSessions: NativeSessionSummary[] = [{
    id: "agy-2", provider: "antigravity", index: 1, label: "Edited prompt", turnCount: 1,
    lastTurnId: "t2b", lastUsedAt: 20, active: true,
  }];
  assert.deepEqual(timelineSessionMeta([t1, t2Rerun], rerunBranchSessions), [
    { sessionNumber: undefined, multiSession: false, switchedSession: false },
    { sessionNumber: 1, multiSession: false, switchedSession: false },
  ]);

  // Explicit fresh session + switching back to Session #1 marks both badges and the resumed divider accurately.
  const s1 = makeTurn({ id: "a1", provider: "codex", nativeSessionId: "codex-1" });
  const s2 = makeTurn({ id: "a2", parentId: "a1", provider: "codex", nativeSessionId: "codex-2", freshSession: true });
  const s1Again = makeTurn({ id: "a3", parentId: "a2", provider: "codex", nativeSessionId: "codex-1" });
  assert.deepEqual(timelineSessionMeta([s1, s2, s1Again], sessions), [
    { sessionNumber: 1, multiSession: true, switchedSession: false },
    { sessionNumber: 2, multiSession: true, switchedSession: false },
    { sessionNumber: 1, multiSession: true, switchedSession: true },
  ]);
});
