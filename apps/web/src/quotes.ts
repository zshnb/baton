export type QuoteLocation = { field: "prompt" | "answer" } | { field: "steers"; steerOffset: number };

export type DraftQuote = {
  turnId: string;
  source: string;
  text: string;
  language?: string;
  location?: QuoteLocation;
};

export const quoteLimit = 5;
export const quoteLength = 4000;
const sourcePrefix = "[Baton quote source: baton_history.get_turns(";

export function quoteKey({ turnId, text, location, language }: DraftQuote) {
  return JSON.stringify([turnId, location, language, text]);
}

export function withQuotes(prompt: string, quotes: DraftQuote[]): string {
  const blocks = quotes.map(({ text, language, turnId, location }) => {
    if (language !== undefined) {
      const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
      text = fence + language + "\n" + text + "\n" + fence;
    }
    if (location) {
      const args = { turn_id: turnId, fields: [location.field],
        ...(location.field === "steers" ? { steer_offset: location.steerOffset } : {}) };
      text = `${sourcePrefix}${JSON.stringify(args)})]\n${text}`;
    }
    return text.replace(/^/gm, "> ");
  });
  return [...blocks, prompt].filter(Boolean).join("\n\n");
}

export function splitPrompt(prompt: string) {
  const quotes: string[] = [];
  let body = prompt;
  while (body.startsWith("> ")) {
    const end = body.indexOf("\n\n");
    const block = end < 0 ? body : body.slice(0, end);
    if (block.split("\n").some(line => !line.startsWith("> "))) break;
    const text = block.replace(/^> /gm, "");
    const firstLine = text.indexOf("\n");
    const hasSource = firstLine > 0 && text.startsWith(sourcePrefix) && text.slice(0, firstLine).endsWith("})]");
    quotes.push(hasSource ? text.slice(firstLine + 1) : text);
    body = end < 0 ? "" : body.slice(end + 2);
  }
  return { quotes, body };
}

export function promptTitle(prompt: string, files: number) {
  const { body, quotes } = splitPrompt(prompt);
  return (body.trim() || quotes[0] || (files ? `Attached ${files} file${files === 1 ? "" : "s"}` : "Message"))
    .replace(/\s+/g, " ").slice(0, 100);
}
