import mermaid from "mermaid";

mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  htmlLabels: false,
  theme: "neutral",
  flowchart: { useMaxWidth: false },
});

let nextId = 0;

export async function renderDiagram(source: string) {
  const { svg } = await mermaid.render(`baton-diagram-${++nextId}`, source);
  // Keep generated markup isolated from the conversation DOM.
  return new Blob([svg], { type: "image/svg+xml" });
}
