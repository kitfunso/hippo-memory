// Dedupe deletes one of two equal memories; the facts read out of it must still go with the text.
import { expect, it } from 'vitest';
import { forget } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadAllEntries, loadDormantMemories } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry } = sessionPerTest();

const NOTE = 'the billing safe opens with the code 4711';

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

/** A twin that dedupe deletes, with a live and a faded fact read out of it. */
function twinWithFacts(root: string, nth: number) {
  const twin = add(root, NOTE, { strength: 0.5 / nth });
  const fact: Partial<MemoryEntry> = { tags: ['extracted'], confidence: 'inferred', extractedFrom: twin.id };
  add(root, `the safe code is 4711, seen ${nth} times`, fact);
  const faded = add(root, `finance has the safe code 4711, copy ${nth}`, fact);
  const move = { entry: faded, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
  return twin;
}

const texts = (root: string) => [
  ...loadAllEntries(root, 'default').map((row) => row.content),
  ...loadDormantMemories(root, 'default').map((row) => row.content),
];

it('takes the facts of each equal memory that dedupe deleted', async () => {
  const root = makeRoot('twin-facts');
  const kept = add(root, NOTE);
  twinWithFacts(root, 1);
  twinWithFacts(root, 2);
  add(root, 'the kettle is blue', { extractedFrom: 'mem_other' });
  const { removed } = await deduplicateStore(sqliteStore(root));
  expect(removed).toBe(2);
  // The audit log can be pruned, so the facts themselves must name the memory that stayed.
  onHandle(root, (db) => db.exec('DELETE FROM audit_log'));

  await forget(apiCtx(root), kept.id);

  expect(texts(root)).toEqual(['the kettle is blue']);
});

it('takes the facts that an older dedupe left with the id of the deleted memory', async () => {
  const root = makeRoot('twin-facts-old');
  add(root, 'the kettle is blue');
  const kept = add(root, NOTE);
  const [second, third] = [twinWithFacts(root, 1), twinWithFacts(root, 2)];
  // An older dedupe named the memory that stayed in its audit row only.
  const { deleteAutomatically } = sqliteStore(root).auditMaintenance;
  await deleteAutomatically([{ id: third.id, reason: `dedup: duplicate of ${second.id}` }], 'cli');
  await deleteAutomatically([{ id: second.id, reason: `dedup: duplicate of ${kept.id}` }], 'cli');

  await forget(apiCtx(root), kept.id);

  expect(texts(root)).toEqual(['the kettle is blue']);
});
