// What each removing command says about the rows that went with a memory.
import type { AlsoRemoved, RemovalReport } from '../../api/index.js';
import { fail } from './exit.js';

const KIND = {
  merged: 'merged memory',
  fact: 'fact',
  copy: 'shared copy in the global store',
} satisfies Record<AlsoRemoved['kind'], string>;

/** One line per row; a copy that could not go ends the command as failed, after the lines. */
export function printAlsoRemoved(report: RemovalReport): void {
  const { alsoRemoved = [], keptCopies = [], keptEdits = [], sharedCopyError } = report;
  for (const { id, kind, edited, pinned } of alsoRemoved) {
    const marks = [...(edited ? ['edited by a person'] : []), ...(pinned ? ['pinned'] : [])];
    const note = marks.length > 0 ? ` (${marks.join(', ')})` : '';
    console.log(`  Also removed ${KIND[kind]} ${id}${note}`);
  }
  for (const id of keptEdits) {
    console.log(
      `  A merged memory that a person edited stays: ${id}. ` +
        `To remove it too, run \`hippo forget ${id}\`.`,
    );
  }
  for (const { id, raw } of keptCopies) {
    const command = `hippo forget ${id}${raw ? ' --archive --reason "<why>"' : ''}`;
    console.log(
      `  A copy that you promoted stays in the global store: ${id}. ` +
        `To remove it too, run \`${command}\` in your home folder.`,
    );
  }
  if (sharedCopyError === undefined) return;
  fail(
    `The memory is gone, but a copy may still be in the global store (${sharedCopyError}). ` +
      'Run `hippo forget <copy-id>` in your home folder.',
  );
}
