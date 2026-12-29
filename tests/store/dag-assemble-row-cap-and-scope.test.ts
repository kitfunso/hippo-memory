/**
 * v1.6.1 patch — covers the senior-review P1 holes that v1.6.0 shipped.
 *
 *   #1 loadSessionRawMemories row cap → AssembleResult.truncated
 *   #2 totalRaw is now POST-scope-filter
 *   #3 AssembleOptions.scope parity with recall (authorised access to private)
 */

import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { assemble, drillDown } from '../../src/api/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import type { CallerProject } from '../../src/api/prompt-hook.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { loadSessionRawMemories, writeEntriesTogether, writeEntry } from '../_helpers/root-forms.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { removeDir } from '../_helpers/remove-dir.js';

function ctxFor(root: string, tenantId: string = 'default'): FullContext {
  return apiCtx(root, tenantId, { subject: 'test:assemble-v161', role: 'admin' });
}
function makeRaw(text: string, sessionId: string, opts: Partial<MemoryEntry> = {}): MemoryEntry {
  const e = createMemory(text, {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    layer: Layer.Buffer,
    confidence: 'observed',
    kind: 'raw',
    scope: opts.scope ?? null,
    tenantId: opts.tenantId ?? 'default',
    sourceSessionId: sessionId,
  });
  if (opts.created) e.created = opts.created;
  return e;
}

describe('loadSessionRawMemories row cap', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('v161-cap');
  });
  afterEach(() => removeDir(root));

  it('cap=undefined returns every row (legacy behaviour)', () => {
    for (let i = 0; i < 12; i++) {
      const e = makeRaw(`message body row number ${i}`, 'sess-x');
      e.created = `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      writeEntry(root, e);
    }
    expect(loadSessionRawMemories(root, 'sess-x', 'default').length).toBe(12);
  });

  it('assemble loads at most rowCap session rows and says truncated whenever rows were left out', async () => {
    let run = 0;
    await forAll(111, 8, both(int(0, 7), int(1, 6)), async ([rows, rowCap]) => {
      const session = `sess-cap-${run++}`;
      for (let i = 0; i < rows; i++) {
        const e = makeRaw(`capped session row ${i}`, session);
        e.created = `2026-02-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
        writeEntry(root, e);
      }
      const r = await assemble(ctxFor(root), session, { rowCap, budget: 1_000_000, summarizeOlder: false });
      const flagRight = rows > rowCap ? r.truncated : rows < rowCap ? !r.truncated : true;
      const capped = r.items.length === Math.min(rows, rowCap) && r.totalRaw === rows && flagRight;
      expect(capped ? 'capped at rowCap' : 'loaded past rowCap').toBe('capped at rowCap');
    });
  });

  it('assemble says truncated exactly when the session holds more rows than rowCap', async () => {
    let run = 0;
    await forAll(215, 12, both(int(0, 7), int(1, 7)), async ([rows, rowCap]) => {
      const session = `sess-flag-${run++}`;
      for (let i = 0; i < rows; i++) {
        const e = makeRaw(`flagged session row ${i}`, session);
        e.created = `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
        writeEntry(root, e);
      }
      const r = await assemble(ctxFor(root), session, { rowCap, budget: 1_000_000, summarizeOlder: false });
      const ok = r.truncated === rows > rowCap && r.totalRaw === rows;
      expect(ok ? 'flag matches the cut' : 'flag differs from the cut').toBe('flag matches the cut');
    });
  });

  it('assemble says truncated when a row of the window goes private before the session is counted', async () => {
    const rows = [1, 2].map((day) => {
      const e = makeRaw(`raced session row ${day}`, 'sess-race', { created: `2026-04-0${day}T00:00:00.000Z` });
      writeEntry(root, e);
      return e;
    });
    const ctx = ctxFor(root);
    const dag = ctx.store.dagReads;
    const sessionRawKeys: typeof dag.sessionRawKeys = async (query) => {
      const keys = await dag.sessionRawKeys(query);
      writeEntry(root, { ...rows[1]!, scope: 'slack:private:CSEC' });
      return keys;
    };
    const raced = { ...ctx, store: { ...ctx.store, dagReads: { ...dag, sessionRawKeys } } };
    const r = await assemble(raced, 'sess-race', { rowCap: 1, budget: 1_000_000, summarizeOlder: false });
    expect({ items: r.items.length, totalRaw: r.totalRaw, truncated: r.truncated }).toEqual({
      items: 0,
      totalRaw: 1,
      truncated: true,
    });
  });
});

describe('totalRaw is post-scope', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('v161-total');
  });
  afterEach(() => removeDir(root));

  it('totalRaw counts exactly the session rows the caller may see, whatever the row cap and scopes', async () => {
    const scopes = [null, 'slack:public:CGEN', 'slack:private:CSEC', 'github:private:owner/repo'] as const;
    const asked = [undefined, 'slack:private:CSEC'] as const;
    let session = 0;
    await forAll(
      109,
      12,
      both(arr(pick(scopes), 1, 8), both(int(1, 8), pick(asked))),
      async ([rowScopes, [rowCap, scope]]) => {
        const sessionId = `sess-cap-${session++}`;
        const rows = rowScopes.map((s, i) => {
          const e = makeRaw(`session row ${i}`, sessionId, { scope: s });
          e.created = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
          return e;
        });
        writeEntriesTogether(root, rows);
        const visible = rowScopes.filter((s) => (scope ? s === scope : s === null || !s.includes(':private:'))).length;
        const r = await assemble(ctxFor(root), sessionId, { rowCap, scope, budget: 100_000 });
        expect(r.totalRaw === visible ? 'visible rows counted' : 'counted rows the caller cannot see').toBe(
          'visible rows counted',
        );
      },
    );
  });

  it('assemble keeps the newest rowCap rows the caller may see, whatever hidden rows sit among them', async () => {
    const scopes = [null, 'slack:public:CGEN', 'slack:private:CSEC', 'github:private:owner/repo'] as const;
    const asked = [undefined, 'slack:private:CSEC'] as const;
    let session = 0;
    await forAll(
      145,
      12,
      both(arr(pick(scopes), 1, 8), both(int(1, 8), pick(asked))),
      async ([rowScopes, [rowCap, scope]]) => {
        const sessionId = `sess-keep-${session++}`;
        const rows = rowScopes.map((s, i) => {
          const e = makeRaw(`kept row ${i}`, sessionId, { scope: s });
          e.created = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
          return e;
        });
        writeEntriesTogether(root, rows);
        const seen = rows.filter((e) => (scope ? e.scope === scope : !e.scope || !e.scope.includes(':private:')));
        const want = seen.slice(-rowCap).map((e) => e.id);
        const r = await assemble(ctxFor(root), sessionId, { rowCap, scope, budget: 100_000, summarizeOlder: false });
        const got = r.items.map((it) => it.id);
        expect(got.join() === want.join() ? 'newest visible rows kept' : 'hidden rows took cap slots').toBe(
          'newest visible rows kept',
        );
      },
    );
  });

  it('all-private session: totalRaw=0, items=[], no false positive', async () => {
    for (let i = 0; i < 4; i++) {
      const e = makeRaw(`secret content ${i}`, 'sess-p', { scope: 'slack:private:CSEC' });
      e.created = `2026-01-0${i + 1}T00:00:00.000Z`;
      writeEntry(root, e);
    }
    // No scope passed → default-deny.
    const r = await assemble(ctxFor(root), 'sess-p');
    expect(r.totalRaw).toBe(0);
    expect(r.items).toEqual([]);
  });

  it('mixed public + private session: totalRaw counts only public', async () => {
    const pub = makeRaw('public content', 'sess-m', { scope: 'slack:public:CGEN' });
    pub.created = '2026-01-01T00:00:00.000Z';
    const priv = makeRaw('private content', 'sess-m', { scope: 'slack:private:CSEC' });
    priv.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, pub);
    writeEntry(root, priv);
    const r = await assemble(ctxFor(root), 'sess-m');
    expect(r.totalRaw).toBe(1);
    expect(r.items.map((it) => it.id)).toEqual([pub.id]);
  });
});

describe('assemble scope opt parity with recall', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('v161-scope');
  });
  afterEach(() => removeDir(root));

  it('explicit scope match unlocks a private session', async () => {
    for (let i = 0; i < 3; i++) {
      const e = makeRaw(`secret detail ${i}`, 'sess-priv', {
        scope: 'slack:private:CSEC',
      });
      e.created = `2026-01-0${i + 1}T00:00:00.000Z`;
      writeEntry(root, e);
    }
    // Without scope: blocked.
    const blocked = await assemble(ctxFor(root), 'sess-priv');
    expect(blocked.items).toEqual([]);
    // With matching scope: unlocked.
    const unlocked = await assemble(ctxFor(root), 'sess-priv', { scope: 'slack:private:CSEC' });
    expect(unlocked.items.length).toBe(3);
    expect(unlocked.totalRaw).toBe(3);
  });

  it('explicit scope mismatch returns empty', async () => {
    const e = makeRaw('private content', 'sess-m', { scope: 'slack:private:CSEC' });
    writeEntry(root, e);
    const r = await assemble(ctxFor(root), 'sess-m', { scope: 'slack:private:CDIFFERENT' });
    expect(r.items).toEqual([]);
  });
});

describe('the session reads with grants', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('assemble-grants');
  });
  afterEach(() => removeDir(root));

  it('sessionRawKeys, sessionRawCount and sessionRawRows admit the granted scope and no other', async () => {
    const scopes = [null, 'team:private:pay', 'team:private:other', 'personal:private:ada'];
    const rows = scopes.map((scope, i) => makeRaw(`granted session row ${i}`, 'sess-g', { scope }));
    writeEntriesTogether(root, rows);
    const ids = rows.map((r) => r.id);
    const reads = ctxFor(root).store.dagReads;
    const grants = ['team:private:pay', 'personal:private:ada'];
    const query = { tenantId: 'default', sessionId: 'sess-g', grants };
    const admitted = [ids[0], ids[1]].sort();
    expect((await reads.sessionRawKeys({ ...query, limit: 0 })).map((k) => k.id).sort()).toEqual(admitted);
    expect(await reads.sessionRawCount(query)).toBe(2);
    expect((await reads.sessionRawRows({ ...query, ids })).map((r) => r.id).sort()).toEqual(admitted);
    expect(await reads.sessionRawCount({ ...query, scope: 'team:private:other' })).toBe(1);
  });
});

describe('assemble and drill in a project that was renamed', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('assemble-renamed');
  });
  afterEach(() => removeDir(root));

  /** A session of three rows and a summary with one child for each project name; returns what `project` reads. */
  async function reads(project: CallerProject, names: readonly string[]) {
    for (const name of names) {
      writeEntry(root, { ...makeRaw(`row of ${name}`, 'sess-r'), originProject: name });
      writeEntry(root, { ...createMemory(`summary of ${name}`), id: `sum_${name}`, dagLevel: 2, originProject: name });
      const child = {
        ...createMemory(`child of ${name}`),
        dagLevel: 1,
        dagParentId: `sum_${name}`,
        originProject: name,
      };
      writeEntry(root, child);
    }
    const { items } = await assemble(ctxFor(root), 'sess-r', { project, summarizeOlder: false });
    const drilled = await Promise.all(
      names.map(async (name) => {
        const r = await drillDown(ctxFor(root), `sum_${name}`, { project });
        return 'failure' in r ? '' : r.children.map((c) => c.content).join();
      }),
    );
    return [items.map((it) => it.content).sort(), drilled.filter(Boolean)];
  }

  it('reads the old rows and summaries in its own store', async () => {
    const project = { name: 'northwind', legacyName: 'northwind', inOwnStore: true as const };
    expect(await reads(project, ['northwind', 'northwind-old'])).toEqual([
      ['row of northwind', 'row of northwind-old'],
      ['child of northwind', 'child of northwind-old'],
    ]);
  });

  it('reads both its names in the global store, and no other project', async () => {
    const project = { name: 'northwind', legacyName: 'northwind-old' };
    expect(await reads(project, ['northwind', 'northwind-old', 'contoso'])).toEqual([
      ['row of northwind', 'row of northwind-old'],
      ['child of northwind', 'child of northwind-old'],
    ]);
  });

  it('refuses in its own store a summary that another project shared into it', async () => {
    const shared = { source: 'shared:contoso:2026-01-01T00:00:00.000Z', originProject: 'contoso' };
    writeEntry(root, { ...createMemory('summary of contoso'), ...shared, id: 'sum_shared', dagLevel: 2 });
    const project = { name: 'northwind', legacyName: 'northwind', inOwnStore: true as const };
    expect(await drillDown(ctxFor(root), 'sum_shared', { project })).toEqual({ failure: 'not_found' });
  });
});
