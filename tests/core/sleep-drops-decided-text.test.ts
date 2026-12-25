// A decision replaces a memory, or a person invalidates it: sleep may not keep its old text in a merged
// memory, put it in one, or share it.
import { expect, it, vi } from 'vitest';
import { autoShareToGlobal, memoryInvalidate, sleepWholeStore } from '../../src/api/index.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry } = sessionPerTest();

const OLD = 'billing deploys run on tuesday after the morning standup';
const TAG = 'billing deploys need a signed tag and run on tuesday';
const TWO = 'billing deploys run on tuesday and need two approvals';

const sleep = (root: string) => sleepWholeStore(apiCtx(root), { noShare: true });
const merged = (root: string) => loadAllEntries(root, 'default').filter((row) => row.source === 'consolidation');

function add(root: string, content: string): MemoryEntry {
  const row = createMemory(content);
  writeEntry(root, row);
  return row;
}

const decide = (ctx: FullContext, id: string) =>
  objectCreate(ctx, 'decision', { decisionText: 'the kettle is blue', weakensMemoryId: id });
const invalidate = (from: string, onlyId?: string) => (ctx: FullContext) =>
  memoryInvalidate(ctx, { from, to: null, type: 'migration' }, { onlyId });

it.each([
  ['drops a decided text from a merged memory', true, decide],
  ['does not merge a decided text', false, decide],
  ['drops an invalidated text from a merged memory', true, invalidate('standup')],
  ['does not merge an invalidated text', false, invalidate('standup')],
])('%s', async (_name, mergedFirst, retire) => {
  const root = makeRoot('decided-text', { config: { replay: { count: 0 } } });
  const old = add(root, OLD);
  add(root, TAG);
  add(root, TWO);
  if (mergedFirst) {
    await sleep(root);
    expect(
      merged(root)
        .map((row) => row.content)
        .join(),
    ).toContain(OLD);
  }

  await retire(apiCtx(root), old.id);
  await sleep(root);
  await sleep(root);

  const rows = merged(root);
  const texts = rows.map((row) => row.content).join();
  expect(texts).toContain(TAG);
  expect(texts).toContain(TWO);
  expect(texts).not.toContain(OLD);
  // The texts that stay are current, so a mark meant for the old one may not stay on them.
  expect(rows.filter((row) => row.confidence === 'stale' || row.tags.includes('invalidated'))).toEqual([]);
});

it('keeps the text and the mark of a merged memory that a person invalidated by its id', async () => {
  const root = makeRoot('merged-by-id', { config: { replay: { count: 0 } } });
  for (const text of [OLD, TAG, TWO]) add(root, text);
  await sleep(root);
  const [row] = merged(root);
  await invalidate('', row!.id)(apiCtx(root));
  await sleep(root);
  expect(merged(root)).toMatchObject([{ content: row!.content, confidence: 'stale' }]);
});

it('does not share an invalidated text', async () => {
  vi.stubEnv('HIPPO_HOME', makeRoot('invalidated-global'));
  const root = makeRoot('invalidated-share');
  for (const text of [OLD, TWO]) add(root, text);
  await invalidate('standup')(apiCtx(root));
  const shared = await autoShareToGlobal(apiCtx(root), { minScore: 0, dryRun: false });
  expect(shared.map((row) => row.content)).toEqual([TWO]);
});
