import type { Provider } from "./types.ts";

const providerRoute = /^@(codex|agy|claude|deepseek)(?:\s+|$)/i;
export const fileSearchQueryLimit = 256;

export function routePrompt(text: string): { prompt: string; provider?: Provider } {
  const prefix = providerRoute.exec(text);
  if (!prefix) return { prompt: text };
  const name = prefix[1].toLowerCase() as "codex" | "agy" | "claude" | "deepseek";
  return { prompt: text.slice(prefix[0].length).trim(), provider: name === "agy" ? "antigravity" : name };
}

export function isProviderMentionAtCursor(draft: string, cursor: number): boolean {
  const text = draft.trimStart();
  const name = providerRoute.exec(text)?.[1];
  if (!name) return false;
  const end = draft.length - text.length + name.length + 1;
  return cursor >= end && !draft.slice(end, cursor).trim();
}

export type FileMention = { start: number; end: number; query: string };

export function activeFileMention(draft: string, cursor: number): FileMention | undefined {
  const match = /(?:^|[\s([{])@("(?:[^"\\]|\\.)*|[^\s"()[\]{}]*)$/u.exec(draft.slice(0, cursor));
  if (!match) return;
  const raw = match[1];
  const start = cursor - raw.length - 1;
  if (!draft.slice(0, start).trim() && providerRoute.test(draft.slice(start))) return;
  const quoted = raw.startsWith('"');
  const query = quoted ? raw.slice(1).replace(/\\(["\\])/g, "$1") : raw;
  if (query.length > fileSearchQueryLimit) return;
  const suffix = draft.slice(cursor).match(quoted ? /^(?:[^"\\]|\\.)*"/u : /^[^\s"()[\]{}]*/u)?.[0] ?? "";
  return { start, end: cursor + suffix.length, query };
}

export function insertFileMention(draft: string, { start, end }: FileMention, path: string) {
  const token = providerRoute.test("@" + path) ? "./" + path : path;
  const reference = "@" + (/[\s"\\()[\]{}]/u.test(token) ? JSON.stringify(token) : token);
  const rest = draft.slice(end);
  const spacing = /^[\s)\]}]/u.test(rest) ? "" : " ";
  return {
    draft: draft.slice(0, start) + reference + spacing + rest,
    cursor: start + reference.length + (spacing.length || Number(rest.startsWith(" "))),
  };
}
