// Over one store, every reader answers "is this memory live?" from the same rule: entriesWhere, the context
// read, recall search, the dashboard and isLiveMemory.
import { beforeAll, describe, expect, it } from 'vitest';
import { supersede } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { isLiveMemory } from '../../src/base/scope/live-memory.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { closeHippoDb, openHippoDb, RequestStores } from '../../src/db/index.js';
import type { DashboardPageQuery } from '../../src/base/ports/store/dashboard-reads.js';
import { sqliteDashboardReads } from '../_helpers/env-global-opens.js';
import { apiCtx, onSession } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadContextCandidates, loadRecallEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { both, forAll, pick } from '../_helpers/property.js';

const TENANT = 'default';
const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const PROJECT = 'alpha';

const ROWS = ['live', 'superseded', 'successor', 'quarantined', 'raw', 'kindSuperseded', 'blank'] as const;
type Row = (typeof ROWS)[number];

const EVERY_ROW: DashboardPageQuery = {
  origin: PROJECT,
  layers: [0, 1, 2, 3],
  minAgeDays: -Infinity,
  maxAgeDays: Infinity,
  minStrength: -Infinity,
  maxStrength: Infinity,
  text: null,
  sort: 'content',
  descending: false,
  chip: 'all',
  offset: 0,
  limit: 100,
};

function row(content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  return { ...createMemory(`beacon ${content}`, { tenantId: TENANT }), originProject: PROJECT, ...over };
}

/** Writes one memory per row name through the store's writers, supersedes one through the api, and sets one blank link
 * by raw SQL since no writer makes it. Returns each name's id. */
async function seed(root: string): Promise<Record<Row, string>> {
  const live = row('current note');
  const old = row('replaced note');
  const quarantined = row('held note', { scope: quarantineScopeFor('team:alpha') });
  const raw = row('raw receipt', { kind: 'raw', sourceSessionId: 's1' });
  const kindSuperseded = row('kind marked note', { kind: 'superseded' });
  const blank = row('blank linked note');
  for (const entry of [live, old, quarantined, raw, kindSuperseded, blank]) writeEntry(root, entry);
  const { newId } = await supersede(apiCtx(root, TENANT), old.id, 'beacon successor note');
  const db = openHippoDb(root);
  try {
    db.prepare(`UPDATE memories SET superseded_by = '' WHERE id = ?`).run(blank.id);
  } finally {
    closeHippoDb(db);
  }
  return {
    live: live.id,
    superseded: old.id,
    successor: newId,
    quarantined: quarantined.id,
    raw: raw.id,
    kindSuperseded: kindSuperseded.id,
    blank: blank.id,
  };
}

describe('liveness agreement across readers', () => {
  let root: string;
  let ids: Record<Row, string>;

  beforeAll(async () => {
    root = makeRoot('liveness-agreement');
    ids = await seed(root);
  });

  it('refuses to supersede the blank-linked row without naming an empty successor', async () => {
    await expect(supersede(apiCtx(root, TENANT), ids.blank, 'beacon late note')).rejects.toThrow(
      `Memory ${ids.blank} is already superseded.`,
    );
  });

  it('all readers and isLiveMemory agree on blank, linked, and null superseded_by rows', async () => {
    const kinds: readonly ('distilled' | 'raw')[] = ['distilled', 'raw'];
    const links: readonly (string | number | null)[] = [null, null, '', '', '\t', '0', 0, '   ', 'mem_other'];
    const gen = both(pick(links), both(pick(kinds), both(pick([null, 'team:alpha']), pick([PROJECT, '']))));

    const propRoot = makeRoot('liveness-prop');
    const session = new RequestStores();
    const reads = sqliteDashboardReads(propRoot);
    let seq = 0;
    try {
      await forAll(136, 24, gen, async ([link, [kind, [scope, origin]]]) => {
        const tenantId = `liveness-${seq++}`;
        const ctx = onSession(apiCtx(propRoot, tenantId), session);
        const entry = { ...row('prop', { kind, scope, originProject: origin, tenantId }), sourceSessionId: 's-prop' };
        writeEntry(propRoot, entry);
        if (link !== null) {
          const db = openHippoDb(propRoot);
          try {
            db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(link, entry.id);
          } finally {
            closeHippoDb(db);
          }
        }
        const entriesRes = await ctx.store.entriesWhere({ tenantId, live: true }, { limit: 50 });
        const contextRes = loadContextCandidates(propRoot, tenantId, {
          cap: 50,
          now: new Date(NOW),
          project: [PROJECT],
        });
        const recallRes = loadRecallEntries(propRoot, 'beacon', { tenantId, includeSuperseded: false });
        const dashPage = await reads.memoryPage(tenantId, { ...EVERY_ROW, origin }, NOW);
        const loaded = readEntry(propRoot, entry.id, tenantId);
        const answers: readonly (readonly [string, boolean])[] = [
          ['entries', entriesRes.entries.some((e) => e.id === entry.id)],
          ['context', contextRes.some((e) => e.id === entry.id)],
          ['recall', recallRes.some((e) => e.id === entry.id)],
          ['dashboard', (dashPage?.rows ?? []).some((r) => r.id === entry.id)],
          ['isLiveMemory', loaded !== null && isLiveMemory(loaded)],
        ];
        const disagreeing = answers.filter(([, live]) => live !== (link === null)).map(([name]) => name);
        expect(disagreeing).toEqual([]);
      });
    } finally {
      await reads.close();
      session.close();
    }
  });
});
