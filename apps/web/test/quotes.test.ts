import assert from "node:assert/strict";
import test from "node:test";
import { routePrompt } from "../src/mentions.ts";
import { promptTitle, splitPrompt, withQuotes } from "../src/quotes.ts";

const quote = { turnId: "one", source: "You", text: "First\n\n> second" };

test("route the reply before adding multiple quotes and preserve blank lines", () => {
  const { prompt, provider } = routePrompt("@agy Explain\n  this");
  assert.equal(provider, "antigravity");
  const text = withQuotes(prompt, [quote, { ...quote, language: "ts", text: "  foo()" }]);
  assert.equal(text, "> First\n> \n> > second\n\n> ```ts\n>   foo()\n> ```\n\nExplain\n  this");
  assert.deepEqual(splitPrompt(text), { quotes: [quote.text, "```ts\n  foo()\n```"], body: prompt });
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
