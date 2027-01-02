// The scope of each note in a `hippo export` Markdown file: the export writes it, every file import reads it back.
import { isQuarantineScope } from '../../base/memory/liveness.js';
import { log } from '../../base/util/log.js';
import type { ImportChunk } from './core.js';

/** Scopes that only the server may set, held for review or not. */
export const SERVER_SCOPE = /^(?:quarantine:private:)?personal:/i;

/** The last field of a note's field line; JSON keeps a scope of any text on that one line. */
export const scopeField = (scope: string | null | undefined): string =>
  `scope: ${JSON.stringify(scope || null)}`;

// Split on this keeps each field line, between the note above it and the rest of the file.
const FIELD_LINE = /^(_id: [^\n|]+ \| created: [^\n]*)$/m;
const MARKED = / \| strength: [\d.]+ \| scope: (null|"(?:[^"\\]|\\.)+")_$/;
const UNMARKED = / \| strength: [\d.]+_$/;

/** The scope a field line names; undefined when a hand changed it into something unreadable. */
function readScope(line: string): string | null | undefined {
  const text = MARKED.exec(line)?.[1];
  if (text === undefined) return undefined;
  try {
    const scope: unknown = JSON.parse(text);
    return typeof scope === 'string' ? scope : null;
  } catch (err) {
    log.debug(`import: a scope mark is not JSON: ${String(err)}`);
    return undefined;
  }
}

const withScope = (chunk: ImportChunk, scope: string): ImportChunk => ({
  ...chunk,
  held: { scope, confidence: 'observed', tags: [], staleMarks: [] },
});

const notes = (n: number): string => (n === 1 ? '1 note' : `${n} notes`);

/** `split(raw)`, except that each note of a hippo export stays in the scope its field line names.
 * A note whose mark cannot be honoured stays out, so that no edit of the file opens it. */
export function scopedChunks(
  raw: string,
  split: (text: string) => ImportChunk[],
): ImportChunk[] {
  const parts = raw.replace(/\r\n?/g, '\n').split(FIELD_LINE);
  const lines = parts.filter((_, i) => i % 2 === 1).map((line) => line.trimEnd());
  const unmarked = lines.filter((line) => UNMARKED.test(line)).length;
  if (unmarked > 0) {
    log.warn(
      `import: ${notes(unmarked)} came without a scope (an older hippo made the export), so none of them is private here.`,
    );
  }
  // Without a mark anywhere the file reads as it always did.
  if (unmarked === lines.length) return split(raw);

  let leftOut = 0;
  const chunks = lines.flatMap((line, i): ImportChunk[] => {
    const text = parts[i * 2];
    if (UNMARKED.test(line)) return split(`${text}${line}`);
    const scope = readScope(line);
    if (scope === undefined || (scope !== null && !honoured(scope))) {
      leftOut++;
      return [];
    }
    return scope === null ? split(text) : split(text).map((chunk) => withScope(chunk, scope));
  });
  if (leftOut > 0) {
    log.warn(
      `import: left out ${notes(leftOut)} whose scope mark cannot be read, or is one only a server may set.`,
    );
  }
  return [...chunks, ...split(parts[parts.length - 1])];
}

const honoured = (scope: string): boolean => !SERVER_SCOPE.test(scope) && !isQuarantineScope(scope);
