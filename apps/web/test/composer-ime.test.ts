import assert from "node:assert/strict";
import test from "node:test";
import { compactImeLetters } from "../src/composer-ime.ts";

const empty = { value: "", selectionStart: 0, selectionEnd: 0 };

test("compact only the letters committed by an IME switch", () => {
  for (const input of ["B a t o n", "B\u00a0a\u2009t\u202fo\u3000n"]) {
    assert.deepEqual(compactImeLetters(empty, input), { start: 0, stop: input.length, text: "Baton" });
  }
});

test("preserve surrounding text and locate the caret after replacing a selection", () => {
  const before = { value: "a b 旧文 后文", selectionStart: 4, selectionEnd: 6 };
  assert.deepEqual(compactImeLetters(before, "a b X Y 后文"), { start: 4, stop: 7, text: "XY" });
  assert.equal(compactImeLetters(before, "a b X Y 其他"), undefined);
});

test("leave normal commits, cancellation and unrelated edits alone", () => {
  for (const input of ["中文", "a", "abc", "hello world", "a b 中文", "a\nb", "a\tb", "a b ", ""]) {
    assert.equal(compactImeLetters(empty, input), undefined);
  }
  assert.equal(compactImeLetters({ ...empty, value: "a b", selectionEnd: 3 }, "a b"), undefined);
});
