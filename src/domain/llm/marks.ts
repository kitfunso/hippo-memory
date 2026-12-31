// The answer form that every small-model check asks for: one `<key>: <mark>` line for each thing.

// A model adds bullets, bold signs or a word such as "Case" around a line it was asked to write bare.
const MARK_LINE = /^[\s>*`-]*(?:[A-Za-z]+ )?(\d+(?:\.\d+)?)[*`]*\s*:[\s*`]*(.*?)[\s*`.]*$/;

/** The mark for each of `keys` that the reply holds; a key with no line, or with two marks that
 * differ, is left out. */
export function readMarks(reply: string, keys: readonly string[]): ReadonlyMap<string, string> {
  const wanted = new Set(keys);
  const marks = new Map<string, string>();
  const unsure = new Set<string>();
  for (const line of reply.split('\n')) {
    const [, key, mark] = MARK_LINE.exec(line) ?? [];
    if (key === undefined || mark === undefined || !wanted.has(key)) continue;
    const held = marks.get(key);
    if (held !== undefined && held !== mark) unsure.add(key);
    marks.set(key, mark);
  }
  for (const key of unsure) marks.delete(key);
  return marks;
}
