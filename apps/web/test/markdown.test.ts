import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { conversationMarkdown, replyMarkdown } from "../src/markdown.ts";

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

test("conversation Markdown renders project files and web links while filtering unsafe URLs", () => {
  const source = [
    "[Readme](file:///project/README.md)",
    "[Line](README.md:12)",
    "[Website](https://example.com/docs)",
    "[Unsafe](javascript:123)",
  ].join(" ");
  const html = renderToStaticMarkup(createElement(Markdown, conversationMarkdown, source));
  assert.match(html, /href="file:\/\/\/project\/README\.md"/);
  assert.match(html, /href="README\.md:12"/);
  assert.match(html, /href="https:\/\/example\.com\/docs" target="_blank"/);
  assert.match(html, /<span>Unsafe<\/span>/);
  assert.doesNotMatch(html, /href="javascript:/);
});

test("conversation Markdown preserves local and https image sources while keeping replyMarkdown text-only", () => {
  const sources: string[] = [];
  const sample = [
    "![Local](docs/shot.png)",
    "![File](file:///tmp/my%20shot.png)",
    "![Abs](/tmp/diagram.svg)",
    "![Remote](https://example.com/banner.webp)",
    "![Data](data:image/png;base64,AAAA)",
    "![Script](javascript:alert(1))",
  ].join("\n\n");
  renderToStaticMarkup(createElement(Markdown, {
    ...conversationMarkdown,
    components: {
      ...conversationMarkdown.components,
      img: ({ src }) => {
        sources.push(src ?? "");
        return createElement("span");
      },
    },
  }, sample));
  assert.deepEqual(sources, [
    "docs/shot.png",
    "file:///tmp/my%20shot.png",
    "/tmp/diagram.svg",
    "https://example.com/banner.webp",
    "",
    "",
  ]);

  const releaseHtml = renderToStaticMarkup(createElement(Markdown, replyMarkdown, "![Preview](https://example.com/a.png)"));
  assert.equal(releaseHtml, "<p><span>Preview</span></p>");
});
