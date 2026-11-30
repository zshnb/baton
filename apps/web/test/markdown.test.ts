import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { replyMarkdown } from "../src/markdown.ts";

test("renders a GFM reply table with semantic cells, alignment, and inline formatting", () => {
  const source = [
    "| 操作 | 能否做到？ | 实际机制与前提 |",
    "| :--- | :---: | ---: |",
    "| **编辑第 `k` 轮** | 可以 | 回到 `T_k`。 |",
  ].join("\n");
  const html = renderToStaticMarkup(createElement(Markdown, replyMarkdown, source));
  assert.match(html, /class="markdown-table"[^>]*><table>/);
  assert.match(html, /<th scope="col" data-align="center">能否做到？<\/th>/);
  assert.match(html, /<td data-align="left"><strong>编辑第 <code>k<\/code> 轮<\/strong><\/td>/);
  assert.match(html, /<td data-align="right">回到 <code>T_k<\/code>。<\/td>/);
  assert.doesNotMatch(html, /style=/);
});

test("renders GFM task lists and keeps footnote links within the reply page", () => {
  const source = "- [x] ~~原计划~~\n\n参考[^note]。\n\n[^note]: 说明\n\n<div>Raw HTML</div>";
  const options = { ...replyMarkdown, remarkRehypeOptions: { clobberPrefix: "reply-" } };
  const html = renderToStaticMarkup(createElement(Markdown, options, source));
  assert.match(html, /<input[^>]*type="checkbox"[^>]*\/>/);
  assert.match(html, /<del>原计划<\/del>/);
  assert.match(html, /href="#reply-fn-note"/);
  assert.match(html, /id="reply-fn-note"/);
  assert.doesNotMatch(html, /target="_blank"|Raw HTML/);
});
