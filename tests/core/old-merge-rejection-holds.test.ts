// Sleep matches a merged text that a person rejected on an older hippo by the text that version made. That version cut
// each line by length alone, so the match must cut an emoji in two as it did.
import { describe, expect, it } from 'vitest';
import { reject, sleepWholeStore } from '../../src/api/index.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';

/** Where the older version cut each line. */
const OLD_CUT = 120;
const opening =
  'the cedar rack in hall nine holds the spare valve and the birch key for the alder pump, ask at the door'.padEnd(
    OLD_CUT - 1,
    '.',
  );
const NOTES = ['on Monday morning', 'on Friday', 'daily'].map((when) => `${opening}\u{1F99B} ${when}`);
const merges = (root: string) => loadAllEntries(root, 'default').filter((e) => e.source === 'consolidation');

async function sleepAfter(rejected: string | null) {
  const root = makeRoot('old-merge');
  if (rejected !== null) {
    const row = createMemory(rejected);
    writeEntry(root, row);
    await reject(apiCtx(root), { memoryId: parseMemoryId(row.id), reason: 'not one rule' });
  }
  for (const note of NOTES) writeEntry(root, createMemory(note));
  await sleepWholeStore(apiCtx(root), { noShare: true });
  return merges(root);
}

describe('a merged text that a person rejected on an older hippo', () => {
  it('is not made again, also when the older cut went through an emoji', async () => {
    const lines = NOTES.map((note) => `- ${note.slice(0, OLD_CUT)}`).join('\n');
    expect(await sleepAfter(null)).toHaveLength(1);
    expect(await sleepAfter(`[Consolidated pattern from ${NOTES.length} related memories]\n\n${lines}`)).toEqual([]);
  });
});
