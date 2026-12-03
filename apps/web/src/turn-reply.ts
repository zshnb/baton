import type { SteeredMessage, Turn } from "./types.ts";

export function turnReplySections({ answer, steers }: Pick<Turn, "answer" | "steers">) {
  const sections: { answer: string; steer?: SteeredMessage }[] = [];
  let offset = 0;
  for (const steer of steers ?? []) {
    const end = Math.min(answer.length, Math.max(offset, steer.answerOffset ?? offset));
    sections.push({ answer: answer.slice(offset, end), steer });
    offset = end;
  }
  sections.push({ answer: answer.slice(offset) });
  return sections;
}
