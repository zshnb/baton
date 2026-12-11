import { createElement } from "react";
import { defaultUrlTransform, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { DesktopLink } from "./components/ui/DesktopLink.ts";
import { isProjectFileLink } from "./links.ts";

export const replyMarkdown = {
  skipHtml: true,
  remarkPlugins: [[remarkGfm, { singleTilde: false }]],
  components: {
    a: ({ node: _node, ...props }) => createElement(DesktopLink, props),
    img: ({ alt }) => createElement("span", null, alt || "Image"),
    table: ({ children }) => createElement("div", { className: "markdown-table", tabIndex: 0, role: "region", "aria-label": "Table" },
      createElement("table", null, children)),
    // The desktop CSP disallows inline styles.
    th: ({ children, style }) => createElement("th", { scope: "col", "data-align": style?.textAlign }, children),
    td: ({ children, style }) => createElement("td", { "data-align": style?.textAlign }, children),
  },
} satisfies Options;

export const conversationMarkdown = {
  ...replyMarkdown,
  urlTransform: (url, key) => (key === "href" || key === "src") && isProjectFileLink(url) ? url : defaultUrlTransform(url),
} satisfies Options;
