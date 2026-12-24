export type CompositionStart = Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd">;

// Switching input sources can commit the IME's spaced Latin preedit verbatim.
// Only inspect the replacement, never whitespace already present in the draft.
export function compactImeLetters(before: CompositionStart, value: string) {
  const { value: original, selectionStart: start, selectionEnd: end } = before;
  if (value === original || !value.startsWith(original.slice(0, start)) || !value.endsWith(original.slice(end))) return;
  const stop = value.length - (original.length - end);
  const inserted = value.slice(start, stop);
  if (!/^[a-z](?:[ \u00a0\u2009\u202f\u3000]+[a-z])+$/i.test(inserted)) return;
  return { start, stop, text: inserted.replace(/\s/g, "") };
}
