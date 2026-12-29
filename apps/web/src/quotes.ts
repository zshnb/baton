export type QuoteLocation = { field: "prompt" | "answer" } | { field: "steers"; steerOffset: number };

export type DraftQuote = {
  turnId: string;
  source: string;
  text: string;
  language?: string;
  location?: QuoteLocation;
  reply?: string;
};

type PromptQuote = { text: string; reply?: string };

export const quoteLimit = 5;
export const quoteLength = 4000;
const sourcePrefix = "[Baton quote source: baton_history.get_turns(";
const pairMarker = (id: string) => `<!-- baton:quote:${id} -->\n\n`;
const bodyMarker = (id: string) => `<!-- baton:message:${id} -->\n\n`;

export function quoteKey({ turnId, text, location, language }: DraftQuote) {
  return JSON.stringify([turnId, location, language, text]);
}

export function withQuotes(prompt: string, quotes: DraftQuote[]): string {
  const blocks = quotes.map(({ text, language, turnId, location, reply }) => {
    if (language !== undefined) {
      const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
      text = fence + language + "\n" + text + "\n" + fence;
    }
    if (location) {
      const args = { turn_id: turnId, fields: [location.field],
        ...(location.field === "steers" ? { steer_offset: location.steerOffset } : {}) };
      text = `${sourcePrefix}${JSON.stringify(args)})]\n${text}`;
    }
    return { text: text.replace(/^/gm, "> "), reply: reply?.trim() };
  });
  if (!blocks.some(({ reply }) => reply)) {
    return [...blocks.map(({ text }) => text), prompt].filter(Boolean).join("\n\n");
  }

  // Keep the section boundaries editable in the raw Markdown and distinct from
  // any boundary text pasted into a reply.
  let id = 1;
  const content = [prompt, ...blocks.map(({ reply }) => reply ?? "")].join("\n\n");
  while (content.includes(pairMarker(String(id)).trimEnd()) || content.includes(bodyMarker(String(id)).trimEnd())) id++;
  const marker = pairMarker(String(id));
  const pairs = blocks.map(({ text, reply }) => marker + (reply ? text + "\n\n" + reply : text));
  return [...pairs, prompt && bodyMarker(String(id)) + prompt].filter(Boolean).join("\n\n");
}

function readQuote(prompt: string) {
  if (!prompt.startsWith("> ")) return;
  const end = prompt.indexOf("\n\n");
  const block = end < 0 ? prompt : prompt.slice(0, end);
  if (block.split("\n").some(line => line !== ">" && !line.startsWith("> "))) return;
  const text = block.replace(/^>(?: |$)/gm, "");
  const firstLine = text.indexOf("\n");
  const hasSource = firstLine > 0 && text.startsWith(sourcePrefix) && text.slice(0, firstLine).endsWith("})]");
  return { text: hasSource ? text.slice(firstLine + 1) : text, rest: end < 0 ? "" : prompt.slice(end + 2) };
}

export function splitPrompt(prompt: string): { quotes: PromptQuote[]; body: string } {
  const header = /^<!-- baton:quote:(\d+) -->\n\n/.exec(prompt);
  if (header) {
    const separator = "\n\n" + bodyMarker(header[1]);
    const end = prompt.indexOf(separator, header[0].length);
    const parts = prompt.slice(header[0].length, end < 0 ? undefined : end).split("\n\n" + header[0]);
    const quotes = parts.flatMap((part) => {
      const quote = readQuote(part);
      return quote ? [{ text: quote.text, reply: quote.rest }] : [];
    });
    if (quotes.length === parts.length) {
      return { quotes, body: end < 0 ? "" : prompt.slice(end + separator.length) };
    }
  }

  const quotes: PromptQuote[] = [];
  let body = prompt;
  for (let quote = readQuote(body); quote; quote = readQuote(body)) {
    quotes.push({ text: quote.text });
    body = quote.rest;
  }

  return { quotes, body };
}

export function promptSummary(prompt: string) {
  const { body, quotes } = splitPrompt(prompt);
  return body.trim() || quotes.find(({ reply }) => reply)?.reply || quotes[0]?.text || "";
}

export function promptTitle(prompt: string, files: number) {
  return (promptSummary(prompt) || (files ? `Attached ${files} file${files === 1 ? "" : "s"}` : "Message"))
    .replace(/\s+/g, " ").slice(0, 100);
}
