import type { Provider } from "./types.ts";

export const providerMention = { codex: "codex", antigravity: "agy", claude: "claude", deepseek: "deepseek", pi: "pi" } satisfies Record<Provider, string>;
const providerRoute = /^@(codex|agy|claude|deepseek|pi)(?=\s|$)/i;
export const fileSearchQueryLimit = 256;
export const skillSearchQueryLimit = 128;

export function routePrompt(text: string): { prompt: string; provider?: Provider } {
  const prefix = providerRoute.exec(text);
  if (!prefix) return { prompt: text };
  const name = prefix[1].toLowerCase() as "codex" | "agy" | "claude" | "deepseek" | "pi";
  return { prompt: text.slice(prefix[0].length).trim(), provider: name === "agy" ? "antigravity" : name };
}

export function replaceProviderMention(draft: string, provider: Provider): string {
  const text = draft.trimStart();
  if (!providerRoute.test(text)) return draft;
  return draft.slice(0, draft.length - text.length) + text.replace(providerRoute, "@" + providerMention[provider]);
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

function looksLikeFile(path: string) {
  return path.includes("/") || /\.[\p{L}\p{N}_-]+(?::\d+(?::\d+)?)?$|^\.[\w-]+$|^[A-Z][A-Z\d_-]+$|^(?:Dockerfile|Makefile|Gemfile|Brewfile)$/u.test(path);
}

const mentionPunctuation = /[.,!?;:，。！？；、]+$/u;

export function insertFileMention(draft: string, { start, end }: FileMention, path: string) {
  const token = providerRoute.test("@" + path) ? "./" + path : path;
  const quote = /[@\s"\\()[\]{}]|:\d+$/u.test(token) || mentionPunctuation.test(token) || !looksLikeFile(token);
  const reference = "@" + (quote ? JSON.stringify(token) : token);
  const rest = draft.slice(end);
  const spacing = /^[\s)\]}]/u.test(rest) ? "" : " ";
  return {
    draft: draft.slice(0, start) + reference + spacing + rest,
    cursor: start + reference.length + (spacing.length || Number(rest.startsWith(" "))),
  };
}

export function messageFileMentions(text: string): FileMention[] {
  const mentions: FileMention[] = [];
  for (const match of text.matchAll(/(?:^|[\s([{])@("(?:[^"\\]|\\.)+"|[^"\s()[\]{}]+)/gu)) {
    const raw = match[1];
    const start = match.index + match[0].length - raw.length - 1;
    if (raw.startsWith('"')) {
      try {
        const path = JSON.parse(raw) as string;
        if (path) mentions.push({ start, end: start + raw.length + 1, query: path });
      } catch { /* Keep malformed quoted mentions as text. */ }
      continue;
    }
    const path = raw.replace(mentionPunctuation, "");
    if (path.includes("@") || /^(?:\w+:\/\/|\/\/)/.test(path)) continue;
    if (looksLikeFile(path)) {
      mentions.push({ start, end: start + path.length + 1, query: path });
    }
  }
  return mentions;
}

export type SkillMention = { start: number; end: number; query: string };

export function isSkillName(name: string): boolean {
  return name.length <= skillSearchQueryLimit && /^[a-z\d_-]+(?:\.[a-z\d_-]+)*$/i.test(name)
    && !/^\d+(?:\.\d+)*$/.test(name);
}

export function activeSkillMention(draft: string, cursor: number): SkillMention | undefined {
  const match = /(?:^|[\s([{])\$([a-z\d._-]*)$/i.exec(draft.slice(0, cursor));
  if (!match) return;
  const query = match[1];
  const suffix = (/^[a-z\d._-]*/i.exec(draft.slice(cursor))?.[0] ?? "").replace(/\.+$/, "");
  if (query.length > skillSearchQueryLimit || /^\d+(?:\.\d*)*$/.test(query + suffix)) return;
  return { start: cursor - query.length - 1, end: cursor + suffix.length, query };
}

export function insertSkillMention(draft: string, { start, end }: SkillMention, name: string) {
  const reference = "$" + name;
  const rest = draft.slice(end);
  const spacing = /^[\s)\]},.!?;:]/u.test(rest) ? "" : " ";
  return {
    draft: draft.slice(0, start) + reference + spacing + rest,
    cursor: start + reference.length + (spacing.length || Number(rest.startsWith(" "))),
  };
}

export function extractSkillMentions(text: string): string[] {
  const names = new Set<string>();
  for (const [, token] of text.matchAll(/(?:^|[\s([{])\$([a-z\d._-]+)/gi)) {
    const name = token.replace(/\.+$/, "");
    if (isSkillName(name)) names.add(name);
  }
  return [...names];
}
