// Number-to-text helpers shared by report and eval output.

/** A 0..1 fraction as a percentage with one decimal, e.g. 0.256 -> "25.6%". */
export function pct(fraction: number): string {
  return (fraction * 100).toFixed(1) + '%';
}

/** Rounds to one decimal place. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** "1 note", "3 notes"; pass `many` for an irregular plural such as memory and memories. */
export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The merge of project name `from` into `into`, for a person to paste. A name can come from a cloned
 * repo, so one that some shell may read as code stands beside the command as text. */
export function mergeCommand(from: string, into: string, flags: string): string {
  if (/[\p{Cc}'"‘’‚‛“”„%$!`\\]/u.test(from + into)) {
    const [old, now] = [from, into].map((name) => name.replace(/\p{Cc}/gu, '?'));
    return (
      `run hippo projects merge <old name> <new name>${flags} and type the names yourself ` +
      `(old name: ${old}   new name: ${now})`
    );
  }
  const word = (name: string): string => (/^[\p{L}\p{N}._/~-]+$/u.test(name) ? name : `"${name}"`);
  return `hippo projects merge ${word(from)} ${word(into)}${flags}`;
}
