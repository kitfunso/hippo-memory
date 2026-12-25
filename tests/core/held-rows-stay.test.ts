// A row in the review queue, waiting or rejected, is not deleted, faded or merged by an automatic pass.
import { describe, expect, it, vi } from 'vitest';
import { forget, sleepWholeStore } from '../../src/api/index.js';
import { canAutoDelete } from '../../src/base/memory/keep-rules.js';
import { DAG_LEVEL, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { isRepairCandidate } from '../../src/base/memory/memory-audit.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { invalidateMatching } from '../../src/domain/learn/invalidation.js';
import { consolidate } from '../../src/index.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { AUTO_DELETABLE } from '../../src/store/sqlite/runtime/rule-sql.js';
import { makeScriptedFetcher } from '../_helpers/dag-rebuild.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const HELD = 'quarantine:private:unscoped';
const dayOn = (days: number): Date => new Date(Date.now() + days * DAY_MS);
/** The pre-1.46 7-day base, so an unprotected row fades within the test's horizon. */
const createMemory7 = (content: string, options: Parameters<typeof createMemory>[1] = {}) =>
  createMemory(content, { baseHalfLifeDays: 7, ...options });

const { writeEntry, readEntry, sqliteStore, apiCtx } = sessionPerTest();

/** A row as the write screen leaves it: under the quarantine scope, with its pending record. */
function hold(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory7(content), scope: HELD, ...fields };
  writeEntry(root, row);
  const record = { tenantId: 'default', originalScope: null, reason: 'pattern:test', actor: 'test' };
  onHandle(root, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(row.id) }));
  return row;
}

function live(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory7(content), ...fields };
  writeEntry(root, row);
  return row;
}

const present = (root: string, rows: readonly MemoryEntry[]): boolean[] =>
  rows.map((row) => readEntry(root, row.id) !== null);

async function recordOf(root: string, id: string) {
  const records = await sqliteStore(root).quarantine.listQuarantined('default', { status: 'all' });
  return records.find((record) => record.memoryId === id);
}

describe('a row in the review queue', () => {
  it.each(['pending', 'rejected'] as const)('%s: sleep 60 days on leaves the row and its record', async (status) => {
    const root = makeRoot('held');
    const held = hold(root, 'the office printer password rotates on mondays');
    const plain = live(root, 'an ordinary memory that should decay away');
    if (status === 'rejected') {
      await sqliteStore(root).quarantine.decideQuarantined('default', held.id, 'reject', 'test');
    }
    const state = async () => {
      const row = readEntry(root, held.id);
      return { scope: row?.scope, content: row?.content, record: await recordOf(root, held.id) };
    };
    const before = await state();
    expect(before.record?.status).toBe(status);

    await consolidate(root, { now: dayOn(60) });

    expect(await state()).toEqual(before);
    // Sleep's one-time half-life rescale raises old rows, so "not faded" is "not lower".
    expect(readEntry(root, held.id)?.halfLifeDays).toBeGreaterThanOrEqual(held.halfLifeDays);
    expect(readEntry(root, plain.id)).toBeNull();
  });

  it('is merged with no related row, where a live pair merges', async () => {
    const root = makeRoot('held');
    const outage = 'the march outage postmortem blamed the dropped billing table';
    const rota = 'the support rota moved to the shared calendar every friday';
    const held = [hold(root, outage), hold(root, `${outage} in production`)];
    const plain = [live(root, rota), live(root, `${rota} at noon`)];

    await consolidate(root, { now: dayOn(1) });

    const merged = loadEveryTenantEntries(root).filter((e) => e.source === 'consolidation');
    expect(merged.map((e) => [...e.parents].sort())).toEqual([plain.map((e) => e.id).sort()]);
    for (const e of held) expect(readEntry(root, e.id)?.halfLifeDays).toBeGreaterThanOrEqual(e.halfLifeDays);
    expect(held.map((e) => readEntry(root, e.id)?.retrievalCount)).toEqual(held.map((e) => e.retrievalCount));
  });

  it('of under 3 characters is left by the audit, which counts only the live one', async () => {
    const root = makeRoot('held');
    // createMemory refuses text this short, so the row gets it after.
    const held = hold(root, 'a placeholder', { content: 'no' });
    const plain = live(root, 'a placeholder', { content: 'ok', source: 'capture', confidence: 'observed' });

    const result = await sleepWholeStore(apiCtx(root), { noShare: true });

    expect(present(root, [held, plain])).toEqual([true, false]);
    expect(result.audit).toEqual({ errorsRemoved: 1, warningCount: 0 });
  });

  it('keeps both of two rows with equal text, where a live pair loses one', async () => {
    const root = makeRoot('held');
    const text = 'the staging database moved to the eu-central region';
    const other = 'rotate the CI deploy key every ninety days';
    const held = [hold(root, text), hold(root, text)];
    const plain = [live(root, other), live(root, other)];

    await sleepWholeStore(apiCtx(root), { noShare: true });

    expect(present(root, held)).toEqual([true, true]);
    expect(present(root, plain).filter(Boolean)).toHaveLength(1);
  });

  it('is weakened by an invalidation only when it is named by id', async () => {
    const root = makeRoot('held');
    const held = hold(root, 'the frontend build uses webpack');
    const plain = live(root, 'the admin build uses webpack');
    const target = { from: 'webpack', to: null, type: 'removal' as const };
    const halfLife = (row: MemoryEntry) => readEntry(root, row.id)?.halfLifeDays;

    await invalidateMatching(sqliteStore(root), target, 'default');

    expect(halfLife(held)).toBe(held.halfLifeDays);
    expect(halfLife(plain)).toBeLessThan(plain.halfLifeDays);
    await invalidateMatching(sqliteStore(root), target, 'default', { onlyId: held.id });
    expect(halfLife(held)).toBeLessThan(held.halfLifeDays);
  });

  it('stays forgotten when it is deleted while an invalidation reads', async () => {
    const root = makeRoot('invalidate-race');
    const [gone, kept] = [live(root, 'webpack bundles the site'), live(root, 'webpack watches the assets')];
    const store = sqliteStore(root);
    const { learning } = store;
    const reading: typeof learning = {
      ...learning,
      entriesMentioning: async (...asked) => {
        const page = await learning.entriesMentioning(...asked);
        await forget(apiCtx(root), gone.id);
        return page;
      },
    };

    const result = await invalidateMatching(
      { ...store, learning: reading },
      { from: 'webpack', to: null, type: 'removal' },
      'default',
    );

    expect(readEntry(root, gone.id)).toBeNull();
    expect(result.targets).toEqual([kept.id]);
  });

  it('gives its text to no model call and to no summary', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('real network call in a test');
      }),
    );
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
    const root = makeRoot('held');
    const fact = (speaker: string, extra: Partial<MemoryEntry> = {}) => ({
      layer: Layer.Semantic,
      dagLevel: DAG_LEVEL.extracted,
      tags: ['extracted', `speaker:${speaker}`],
      ...extra,
    });
    const topic = live(root, 'alice owns the billing service', {
      layer: Layer.Semantic,
      dagLevel: DAG_LEVEL.topic,
      tags: ['speaker:alice', 'dag-summary'],
    });
    live(root, 'alice runs the friday deploy', fact('alice', { dagParentId: topic.id }));
    hold(root, 'alice keeps the zanzibar ledger', fact('alice', { dagParentId: topic.id }));
    for (const team of ['payroll', 'search', 'support']) hold(root, `bob leads the quokka ${team} team`, fact('bob'));
    hold(root, 'the walrus release notes are written by the on-call person every thursday');
    for (const quarter of ['first', 'second']) {
      const summary = { layer: Layer.Semantic, dagLevel: DAG_LEVEL.topic, tags: ['speaker:carol', 'dag-summary'] };
      hold(root, `carol ran the narwhal migration in the ${quarter} quarter`, summary);
    }
    live(root, 'the incident review is held in the large meeting room every other tuesday');
    const fetcher = makeScriptedFetcher((_call, prompt) => (prompt.includes('friday deploy') ? prompt : '[]'));

    await consolidate(root, { now: dayOn(1), fetcher });

    const sent = vi
      .mocked(fetcher)
      .mock.calls.map(([, init]) => String(init?.body))
      .join('\n');
    expect(sent).toContain('large meeting room');
    expect(['zanzibar', 'quokka', 'walrus', 'narwhal'].filter((word) => sent.includes(word))).toEqual([]);
    expect(readEntry(root, topic.id)?.content).toContain('friday deploy');
    expect(readEntry(root, topic.id)?.content).not.toContain('zanzibar');
  });

  it('can still fade once an edit has replaced it', async () => {
    const root = makeRoot('held');
    const successor = live(root, 'the office wifi name is now hippo-guest', { pinned: true });
    const edited = hold(root, 'the office wifi name changed last week', { supersededBy: successor.id });

    await consolidate(root, { now: dayOn(60) });

    expect(present(root, [edited, successor])).toEqual([false, true]);
  });

  it('is kept by canAutoDelete and AUTO_DELETABLE alike, and is no repair candidate', () => {
    const root = makeRoot('held');
    const successor = live(root, 'the newer text of the same note', { pinned: true });
    const rows = [null, HELD, 'team:private:x'].flatMap((scope) =>
      [null, successor.id].map((supersededBy) => live(root, 'a note under one scope', { scope, supersededBy })),
    );

    const sql = onHandle(root, (db) =>
      db.prepare(`SELECT id FROM memories WHERE ${AUTO_DELETABLE.sql}`).all(...AUTO_DELETABLE.params),
    );

    // SAFETY: the SELECT names one TEXT column that is the primary key.
    const sqlSays = (sql as { id: string }[]).map((r) => r.id).sort();
    expect(sqlSays).toEqual(
      rows
        .filter(canAutoDelete)
        .map((r) => r.id)
        .sort(),
    );
    const kept = rows.filter((r) => !canAutoDelete(r));
    expect(kept.map((r) => [r.scope, r.supersededBy])).toEqual([[HELD, null]]);
    expect(kept.map(isRepairCandidate)).toEqual([false]);
  });
});
