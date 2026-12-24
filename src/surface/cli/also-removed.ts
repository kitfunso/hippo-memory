// What `hippo forget` and `hippo reject` say about the rows that went with a memory.
import type { AlsoRemoved, RemovalReport } from '../../api/index.js';
import { fail } from './exit.js';

const KIND = {
  merged: 'merged memory',
  fact: 'fact',
  copy: 'shared copy in the global store',
} satisfies Record<AlsoRemoved['kind'], string>;

/** One line per row; a copy that could not go ends the command as failed, after the lines. */
export function printAlsoRemoved({ alsoRemoved = [], sharedCopyError }: RemovalReport): void {
  for (const { id, kind, edited, pinned } of alsoRemoved) {
    const marks = [...(edited ? ['edited by a person'] : []), ...(pinned ? ['pinned'] : [])];
    const note = marks.length > 0 ? ` (${marks.join(', ')})` : '';
    console.log(`  Also removed ${KIND[kind]} ${id}${note}`);
  }
  if (sharedCopyError === undefined) return;
  fail(
    `The memory is gone, but a copy may still be in the global store (${sharedCopyError}). ` +
      'Run `hippo forget <copy-id>` in the folder of the global store.',
  );
}
