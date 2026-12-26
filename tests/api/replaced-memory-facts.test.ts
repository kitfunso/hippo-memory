// A fact read out of a memory goes out of date with it: marked stale, never shared, never merged on.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { autoShareToGlobal, quarantineMerge, shareToGlobal, supersede } from '../../src/api/index.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const OLD = 'billing deploys run on tuesday after the morning standup';
const FACT = 'billing goes out on tuesday';
const NEW = 'billing deploys moved to thursday';

let home: string;
beforeEach(() => {
  home = makeRoot('facts-global');
  vi.stubEnv('HIPPO_HOME', home);
});
afterEach(() => void vi.unstubAllEnvs());

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), originProject: '', ...fields };
  writeEntry(root, row);
  return row;
}

const factOf = (root: string, source: string, content: string, fields: Partial<MemoryEntry> = {}) =>
  add(root, content, {
    layer: Layer.Semantic,
    confidence: 'inferred',
    tags: ['extracted'],
    dagLevel: 1,
    extractedFrom: source,
    ...fields,
  });

async function reviewMerge(ctx: FullContext, into: string): Promise<object> {
  const held = add(ctx.hippoRoot, 'billing deploys want the green flag', { scope: quarantineScopeFor(null) });
  const record = { tenantId: 'default', originalScope: null, reason: 'pattern:test', actor: 'test' };
  onHandle(ctx.hippoRoot, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(held.id) }));
  return quarantineMerge(ctx, held.id, into, NEW);
}

const VERBS: [string, (ctx: FullContext, id: string) => Promise<object>][] = [
  ['supersede', (ctx, id) => supersede(ctx, id, NEW)],
  ['a decision', (ctx, id) => objectCreate(ctx, 'decision', { decisionText: NEW, weakensMemoryId: id })],
  ['a review merge', reviewMerge],
];

it.each(VERBS)('%s marks the facts of the old text stale and takes their shared copies', async (_verb, take) => {
  const ctx = apiCtx(makeRoot('facts-replaced'));
  const root = ctx.hippoRoot;
  const old = add(root, OLD);
  const summary = add(root, 'billing calendar', { layer: Layer.Semantic, tags: ['dag-summary'], dagLevel: 2 });
  const fact = factOf(root, old.id, FACT, { dagParentId: summary.id });
  const mine = factOf(root, old.id, 'the standup is at nine', { pinned: true });
  const other = factOf(root, 'mem_other', 'the kettle is blue');
  const shared = await shareToGlobal(ctx, parseMemoryId(fact.id), { force: true });

  const done = await take(ctx, old.id);
  const again = await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });

  expect(readEntry(root, fact.id)).toMatchObject({ confidence: 'stale', content: FACT, dagParentId: null });
  expect(readEntry(root, summary.id)).toMatchObject({ summaryDirty: true });
  expect(readEntry(root, mine.id)).toMatchObject({ confidence: 'inferred', pinned: true });
  expect(readEntry(root, other.id)).toMatchObject({ confidence: 'inferred' });
  expect(shared.kind).toBe('shared');
  expect(done).toMatchObject({ alsoRemoved: [{ kind: 'copy' }] });
  expect(again.map((row) => row.content)).not.toContain(FACT);
  expect(loadAllEntries(home, 'default').map((row) => row.content)).not.toContain(FACT);
});

it('reaches the facts an older dedupe left with the id of a deleted equal memory', async () => {
  const ctx = apiCtx(makeRoot('facts-old-twin'));
  const old = add(ctx.hippoRoot, OLD);
  const fact = factOf(ctx.hippoRoot, 'mem_twin', FACT);
  onHandle(ctx.hippoRoot, (db) =>
    db
      .prepare(`INSERT INTO audit_log (ts, tenant_id, actor, op, target_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        FIXED_NOW.toISOString(),
        'default',
        'cli',
        'forget',
        'mem_twin',
        `{"reason":"dedup: duplicate of ${old.id}"}`,
      ),
  );

  await supersede(ctx, old.id, NEW);

  expect(readEntry(ctx.hippoRoot, fact.id)).toMatchObject({ confidence: 'stale', extractedFrom: old.id });
});
