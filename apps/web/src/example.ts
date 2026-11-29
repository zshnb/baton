import type { Catalog, Change, Project, Thread, Turn } from "./types.ts";

export const exampleProject: Project = {
  id: "preview", path: "", name: "orbit-notes", branch: "feature/draft-autosave",
};
export const exampleThreads: Thread[] = [
  { id: "preview-autosave", projectId: "preview", title: "Draft autosave" },
  { id: "preview-command", projectId: "preview", title: "Command palette" },
  { id: "preview-empty", projectId: "preview", title: "Empty states" },
];

export const exampleModels: Catalog = {
  codex: {
    enabled: true, available: true, signedIn: true, models: [
      { id: "gpt-5.5", label: "GPT-5.5", isDefault: true, reasoning: ["low", "medium", "high"], defaultReasoning: "medium" },
      { id: "gpt-5.4", label: "GPT-5.4", reasoning: ["low", "medium", "high"], defaultReasoning: "medium" },
    ],
  },
  antigravity: {
    enabled: true, available: true, signedIn: true, models: [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon", isDefault: true, defaultReasoning: "high" },
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon · Low", defaultReasoning: "low" },
    ],
  },
  claude: {
    enabled: true, available: true, signedIn: true, models: [
      { id: "default", label: "Default", isDefault: true, reasoning: ["low", "medium", "high"] },
    ],
  },
};

const hook: Change = {
  path: "src/hooks/useDraft.ts", additions: 7, deletions: 2, binary: false,
  patch: [
    "@@ -21,5 +21,10 @@",
    "   const [draft, setDraft] = useState(initial);",
    " ",
    "-  useEffect(() => save(draft), [draft, save]);",
    "-  return { draft, setDraft };",
    "+  useEffect(() => {",
    "+    const timer = setTimeout(() => {",
    "+      save(noteId, draft);",
    "+    }, 400);",
    "+    return () => clearTimeout(timer);",
    "+  }, [noteId, draft, save]);",
    "+  return { draft, setDraft };",
    " }",
  ].join("\n"),
};
const tests: Change = {
  path: "src/hooks/useDraft.test.ts", additions: 6, deletions: 0, binary: false,
  patch: [
    "@@ -32,2 +32,8 @@",
    "   expect(save).toHaveBeenCalledTimes(1);",
    " });",
    "+",
    "+it('cancels a pending save on note change', () => {",
    "+  switchNote('other');",
    "+  vi.advanceTimersByTime(400);",
    "+  expect(save).not.toHaveBeenCalled();",
    "+});",
  ].join("\n"),
};
const now = new Date().setHours(10, 42, 0, 0);
function exampleTurn(values: Pick<Turn, "id" | "threadId" | "prompt" | "answer"> & Partial<Turn>): Turn {
  return {
    parentId: null, provider: "codex", model: "gpt-5.5", modelLabel: "GPT-5.5", activities: [],
    changes: [], status: "completed", error: null, createdAt: now, completedAt: now + 38_000, ...values,
  };
}

export const exampleTurns: Record<string, Turn[]> = {
  "preview-autosave": [
    exampleTurn({
      id: "autosave-1", threadId: "preview-autosave",
      prompt: "Add autosave for note drafts. Wait until I stop typing so editing stays responsive.",
      answer: "Drafts now save after **400 ms of idle time**. The pending save is cleared when you switch notes or leave the editor.\n\nI kept the change inside `useDraft` so callers can keep using the same API.",
      activities: [{ kind: "file_change", label: "Edited useDraft.ts" }],
      changes: [hook],
    }),
    exampleTurn({
      id: "autosave-2", parentId: "autosave-1", threadId: "preview-autosave",
      provider: "antigravity", model: "gemini-4-neon-high", modelLabel: "Gemini 4 Neon",
      createdAt: now + 180_000, completedAt: now + 194_000,
      prompt: "Cover rapid typing and switching notes with tests.",
      answer: "Added coverage for the debounce and note switching. A quick burst of edits saves once, and switching notes cancels the pending draft save.\n\n**All 12 tests passed.**",
      activities: [{ kind: "command", label: "Ran npm test", detail: "Test Files  1 passed\n     Tests  12 passed" }],
      changes: [hook, tests],
    }),
  ],
  "preview-command": [exampleTurn({
    id: "command-1", threadId: "preview-command",
    prompt: "What should the first version of the command palette support?",
    answer: "Start with **Open note**, **New note**, and **Toggle sidebar**. Use `⌘K` to open it, the arrow keys to move, and Enter to run the selected action.",
  })],
  "preview-empty": [exampleTurn({
    id: "empty-1", threadId: "preview-empty",
    prompt: "Review the empty notebook screen.",
    answer: "Keep the first action visible. Show **Create a note** when a notebook is empty and put the keyboard shortcut next to the button.",
  })],
};
