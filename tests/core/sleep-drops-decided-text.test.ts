// A decision replaces a memory: sleep may not keep or put its old text in a merged memory.
import { expect, it } from 'vitest';
import { sleepWholeStore } from '../../src/api/index.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry } = sessionPerTest();

const OLD = 'billing deploys run on tuesday after the morning standup';
const TAG = 'billing deploys need a signed tag and run on tuesday';
const TWO = 'billing deploys run on tuesday and need two approvals';

const sleep = (root: string) => sleepWholeStore(apiCtx(root), { noShare: true });
const merged = (root: string) =>
  loadAllEntries(root, 'default')
    .filter((row) => row.source === 'consolidation')
    .map((row) => row.content);

function add(root: string, content: string): MemoryEntry {
  const row = createMemory(content);
  writeEntry(root, row);
  return row;
}

it.each([
  ['drops it from a merged memory', true],
  ['does not merge it', false],
])('%s', async (_name, mergedFirst) => {
  const root = makeRoot('decided-text', { config: { replay: { count: 0 } } });
  const old = add(root, OLD);
  add(root, TAG);
  add(root, TWO);
  if (mergedFirst) {
    await sleep(root);
    expect(merged(root).join()).toContain(OLD);
  }

  const decision = { decisionText: 'the kettle is blue', weakensMemoryId: old.id };
  await objectCreate(apiCtx(root), 'decision', decision);
  await sleep(root);
  await sleep(root);

  const texts = merged(root).join();
  expect(texts).toContain(TAG);
  expect(texts).toContain(TWO);
  expect(texts).not.toContain(OLD);
});
