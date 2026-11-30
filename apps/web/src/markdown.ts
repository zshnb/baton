import { createElement } from "react";
import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";

export const replyMarkdown = {
  skipHtml: true,
  remarkPlugins: [[remarkGfm, { singleTilde: false }]],
  components: {
    a: ({ node: _node, ...props }) => createElement("a", {
      ...props,
      ...(!props.href?.startsWith("#") && { target: "_blank", rel: "noreferrer" }),
    }),
    img: ({ alt }) => createElement("span", null, alt || "Image"),
    table: ({ children }) => createElement("div", { className: "markdown-table", tabIndex: 0, role: "region", "aria-label": "Table" },
      createElement("table", null, children)),
    // The desktop CSP disallows inline styles.
    th: ({ children, style }) => createElement("th", { scope: "col", "data-align": style?.textAlign }, children),
    td: ({ children, style }) => createElement("td", { "data-align": style?.textAlign }, children),
  },
} satisfies Options;
