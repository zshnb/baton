export const artifactPreviewPath = "artifact-preview";

export const artifactInstructions = [
  "[Baton preview capability]",
  "Baton can display interactive HTML in the conversation. Decide from the user's intent and conversation context whether an interactive prototype, demo, or visualization would help. Respect the user's requested output format and deliverables.",
  "To show one, use a Markdown code fence labeled `artifact` containing a complete, self-contained HTML document with inline CSS and JavaScript and embedded assets. The preview runs offline.",
].join("\n");
