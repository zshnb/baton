export type DraftQuote = {
  turnId: string;
  source: string;
  text: string;
  language?: string;
};

export const quoteLimit = 5;
export const quoteLength = 4000;

export function withQuotes(prompt: string, quotes: DraftQuote[]): string {
  const blocks = quotes.map(({ text, language }) => {
    if (language !== undefined) {
      const fence = "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
      text = fence + language + "\n" + text + "\n" + fence;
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
    quotes.push(block.replace(/^> /gm, ""));
    body = end < 0 ? "" : body.slice(end + 2);
  }
  return { quotes, body };
}

export function promptTitle(prompt: string, files: number) {
  const { body, quotes } = splitPrompt(prompt);
  return (body.trim() || quotes[0] || (files ? `Attached ${files} file${files === 1 ? "" : "s"}` : "Message"))
    .replace(/\s+/g, " ").slice(0, 100);
}
