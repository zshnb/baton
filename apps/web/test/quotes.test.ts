import assert from "node:assert/strict";
import test from "node:test";
import { routePrompt } from "../src/mentions.ts";
import { promptTitle, quoteKey, splitPrompt, withQuotes } from "../src/quotes.ts";

const quote = { turnId: "one", source: "You", text: "First\n\n> second" };

test("route the reply before adding multiple quotes and preserve blank lines", () => {
  const { prompt, provider } = routePrompt("@agy Explain\n  this");
  assert.equal(provider, "antigravity");
  const text = withQuotes(prompt, [quote, { ...quote, language: "ts", text: "  foo()" }]);
  assert.equal(text, "> First\n> \n> > second\n\n> ```ts\n>   foo()\n> ```\n\nExplain\n  this");
  assert.deepEqual(splitPrompt(text), { quotes: [{ text: quote.text }, { text: "```ts\n  foo()\n```" }], body: prompt });
  assert.equal(promptTitle(text, 0), "Explain this");
});

test("only parse complete leading blocks and preserve unquoted prompts", () => {
  for (const body of ["hello\n> quote", "> shell\noutput", "@file.ts", ""]) {
    assert.deepEqual(splitPrompt(withQuotes(body, [])), { quotes: [], body });
  }
  assert.equal(promptTitle(withQuotes("", [quote]), 1), "First > second");
  assert.equal(promptTitle("", 2), "Attached 2 files");
});

test("code quotes use fences longer than embedded backticks", () => {
  assert.equal(withQuotes("", [{ ...quote, language: "", text: "```" }]), "> ````\n> ```\n> ````");
});

test("send history locations with quotes while preserving the displayed excerpts", () => {
  const turnId = "12345678-1234-4234-8234-123456789abc";
  const original = { ...quote, turnId, location: { field: "prompt" as const } };
  const response = { ...original, location: { field: "answer" as const }, language: "ts" };
  const steer = { ...original, location: { field: "steers" as const, steerOffset: 1 } };
  const prompt = withQuotes("Explain", [original, response, steer]);
  assert.match(prompt, /> \[Baton quote source: baton_history\.get_turns\([^\n]+\)\]\n/);
  assert.deepEqual([...prompt.matchAll(/baton_history\.get_turns\(([^\n]+)\)/g)].map(([, args]) => JSON.parse(args)), [
    { turn_id: turnId, fields: ["prompt"] },
    { turn_id: turnId, fields: ["answer"] },
    { turn_id: turnId, fields: ["steers"], steer_offset: 1 },
  ]);
  assert.deepEqual(splitPrompt(prompt), {
    quotes: [{ text: quote.text }, { text: `\`\`\`ts\n${quote.text}\n\`\`\`` }, { text: quote.text }],
    body: "Explain",
  });
  assert.equal(promptTitle(withQuotes("", [original]), 0), "First > second");
  assert.notEqual(quoteKey(original), quoteKey(steer));
});

test("keep each reply directly below its quote through sending and editing", () => {
  const first = { ...quote, reply: "  看这里\n\n> A blockquote in my reply\n\n<!-- baton:quote:1 -->\n\nText  " };
  const second = { ...quote, text: "const n = 1;", language: "js", reply: "Explain this line" };
  const third = { ...quote, text: "For context\n" };
  const body = "> General note\n\nDetails";
  const prompt = withQuotes(body, [first, second, third]);
  const edited = prompt.replace("Explain this line", "Explain the variable");
  assert.match(edited, /> First[\s\S]+看这里[\s\S]+> const n = 1;[\s\S]+Explain the variable[\s\S]+> For context[\s\S]+> General note/);
  assert.deepEqual(splitPrompt(edited), {
    quotes: [
      { text: first.text, reply: first.reply.trim() },
      { text: "```js\nconst n = 1;\n```", reply: "Explain the variable" },
      { text: third.text, reply: "" },
    ],
    body,
  });
  assert.equal(promptTitle(withQuotes("", [first, third]).trim(), 0), "看这里 > A blockquote in my reply <!-- baton:quote:1 --> Text");
  assert.equal(quoteKey(first), quoteKey(quote));
});
