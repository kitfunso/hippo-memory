/**
 * v1.6.2 patch — covers the two functional bugs codex caught after v1.6.1:
 *
 *   #1 (regression in v1.6.1): loadSessionRawMemories with cap returned
 *      the OLDEST `cap` rows (ORDER BY ASC LIMIT). For a session with
 *      >cap raws, the newest rows were dropped and the "fresh tail"
 *      protection silently failed. Now loads NEWEST `cap` rows and
 *      reverses to chronological order.
 *
 *   #2 (pre-existing in v1.5.2): loadFreshRawMemories was tenant-wide
 *      only. Multi-session tenants surfaced cross-session rows tagged
 *      isFreshTail=true. Now accepts an optional sessionId; RecallOptions
 *      gains freshTailSessionId for callers who want the correct shape.
 */

import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { serveKeyed } from '../_helpers/keyed-server.js';
import { rmSync } from 'node:fs';
import { createMemory } from '../../src/entry/memory.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { retrieve, assemble } from '../../src/api/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { loadSessionRawMemories, loadFreshRawMemories, writeEntry } from '../_helpers/root-forms.js';
import { both, forAll, int } from '../_helpers/property.js';

function safeRmSync(p: string): void {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
function ctxFor(root: string, tenantId: string = 'default'): FullContext {
  return apiCtx(root, tenantId, { subject: 'test:v162', role: 'admin' });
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

describe('loadSessionRawMemories cap preserves NEWEST rows', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('v162-cap');
  });
  afterEach(() => safeRmSync(root));

  it('cap=3 on 10-row session returns the NEWEST 3 (oldest-first within window)', () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const e = makeRaw(`message body row number ${i}`, 'sess-x');
      e.created = `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      writeEntry(root, e);
      ids.push(e.id);
    }
    const got = loadSessionRawMemories(root, 'sess-x', 'default', 3);
    expect(got.length).toBe(3);
    // Pre-v1.6.2 returned ids[0..2]; v1.6.2 returns ids[7..9] in oldest-first order.
    expect(got.map((e) => e.id)).toEqual([ids[7], ids[8], ids[9]]);
  });

  it('assemble with rowCap on a long session protects fresh-tail correctly', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const e = makeRaw(`session msg ${i} content body`, 'sess-y');
      e.created = `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      writeEntry(root, e);
      ids.push(e.id);
    }
    const r = await assemble(ctxFor(root), 'sess-y', { rowCap: 5, freshTailCount: 3, budget: 100000 });
    expect(r.truncated).toBe(true);
    // Pre-v1.6.2: items would be ids[0..4] (oldest), and freshTailCount=3 would
    // mark ids[2..4] as fresh-tail — actually stale relative to ids[9..11].
    // v1.6.2: items are ids[7..11] (newest 5), fresh-tail = ids[9..11].
    const itemIds = r.items.map((it) => it.id);
    expect(itemIds).toContain(ids[11]);
    expect(itemIds).toContain(ids[10]);
    expect(itemIds).toContain(ids[9]);
    expect(itemIds).not.toContain(ids[0]);
    const tailIds = r.items.filter((it) => it.isFreshTail).map((it) => it.id);
    expect(new Set(tailIds)).toEqual(new Set([ids[9], ids[10], ids[11]]));
  });

  it('assemble rowCap keeps the newest N rows chronologically for any total and cap', async () => {
    const gen = both(int(1, 8), both(int(1, 6), int(0, 8)));
    await forAll(110, 16, gen, async ([total, [rowCap, freshTailCount]]) => {
      const propRoot = makeRoot('v162-cap-prop');
      const ctx = ctxFor(propRoot);
      let outcome = 'newest rows kept';
      try {
        const ids: string[] = [];
        for (let i = 0; i < total; i++) {
          const entry = makeRaw(`session msg ${i} content body`, 'sess-prop', {
            created: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
          });
          writeEntry(propRoot, entry);
          ids.push(entry.id);
        }
        const res = await assemble(ctx, 'sess-prop', { rowCap, freshTailCount, budget: 100000 });
        const kept = ids.slice(Math.max(0, total - rowCap));
        const tail = kept.slice(Math.max(0, kept.length - freshTailCount));
        const keptIds = res.items.map((it) => it.id);
        const tailIds = res.items.filter((it) => it.isFreshTail).map((it) => it.id);
        if (res.totalRaw !== total || (total !== rowCap && res.truncated !== total > rowCap)) outcome = 'wrong counts';
        else if (keptIds.join() !== kept.join()) outcome = 'kept other rows';
        else if (tailIds.join() !== tail.join()) outcome = 'wrong fresh tail';
      } finally {
        await ctx.store.close();
        safeRmSync(propRoot);
      }
      expect(outcome).toBe('newest rows kept');
    });
  });
});

describe('loadFreshRawMemories sessionId scope', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('v162-sess');
  });
  afterEach(() => safeRmSync(root));

  it('without sessionId: tenant-wide (legacy behaviour)', () => {
    const a = makeRaw('row in session A', 'sess-A');
    a.created = '2026-01-01T00:00:00.000Z';
    const b = makeRaw('row in session B', 'sess-B');
    b.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, a);
    writeEntry(root, b);
    const got = loadFreshRawMemories(root, 5, 'default');
    const ids = got.map((e) => e.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
  });

  it('with sessionId: only that session surfaces', () => {
    const a = makeRaw('row in session A', 'sess-A');
    a.created = '2026-01-01T00:00:00.000Z';
    const b = makeRaw('row in session B', 'sess-B');
    b.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, a);
    writeEntry(root, b);
    const got = loadFreshRawMemories(root, 5, 'default', 'sess-A');
    expect(got.map((e) => e.id)).toEqual([a.id]);
  });

  it('recall with freshTailSessionId scopes the fresh-tail to that session', async () => {
    // Two concurrent sessions; the cross-session row must NOT be marked
    // isFreshTail when the caller scopes to sess-A.
    const a = makeRaw('row in session A query', 'sess-A');
    a.created = '2026-01-01T00:00:00.000Z';
    const b = makeRaw('row in session B query', 'sess-B');
    b.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, a);
    writeEntry(root, b);
    const r = await retrieve(ctxFor(root), {
      query: 'totally unmatched query string',
      window: { freshTailCount: 5, freshTailSessionId: 'sess-A' },
    });
    const tailIds = r.results.filter((it) => it.isFreshTail).map((it) => it.id);
    expect(tailIds).toContain(a.id);
    expect(tailIds).not.toContain(b.id);
  });

  it('recall WITHOUT freshTailSessionId is tenant-wide (legacy)', async () => {
    const a = makeRaw('row in session A query', 'sess-A');
    a.created = '2026-01-01T00:00:00.000Z';
    const b = makeRaw('row in session B query', 'sess-B');
    b.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, a);
    writeEntry(root, b);
    const r = await retrieve(ctxFor(root), {
      query: 'totally unmatched query string',
      window: { freshTailCount: 5 },
    });
    const tailIds = r.results.filter((it) => it.isFreshTail).map((it) => it.id);
    expect(tailIds).toContain(a.id);
    expect(tailIds).toContain(b.id);
  });
});

describe('HTTP /v1/memories accepts new RecallOptions', () => {
  // Codex round 2 caught that pre-v1.6.2 the HTTP recall route silently
  // ignored freshTailCount, freshTailSessionId, and summarizeOverflow. They
  // were JS-API-only. Now wired through query params.
  let root: string;
  let serverHandle: { url: string; stop: () => Promise<void> };
  beforeEach(async () => {
    root = makeRoot('v162-http');
    const a = makeRaw('row in session A http', 'sess-Ah');
    a.created = '2026-01-01T00:00:00.000Z';
    const b = makeRaw('row in session B http', 'sess-Bh');
    b.created = '2026-01-02T00:00:00.000Z';
    writeEntry(root, a);
    writeEntry(root, b);
    serverHandle = await serveKeyed({ hippoRoot: root, port: 0 });
  });
  afterEach(async () => {
    await serverHandle.stop();
    safeRmSync(root);
  });

  it('fresh_tail_session_id query param scopes fresh-tail correctly', async () => {
    const res = await fetch(
      `${serverHandle.url}/v1/memories?q=unmatched&fresh_tail_count=5&fresh_tail_session_id=sess-Ah`,
    );
    expect(res.status).toBe(200);
    // SAFETY: /v1/memories route under test always responds with a RecallResult JSON body
    // whose results carry content and isFreshTail per the recall contract.
    const body = (await res.json()) as { results: Array<{ content: string; isFreshTail?: boolean }> };
    const tail = body.results.filter((it) => it.isFreshTail);
    expect(tail.some((it) => it.content === 'row in session A http')).toBe(true);
    expect(tail.every((it) => it.content !== 'row in session B http')).toBe(true);
  });

  it('400 on bad fresh_tail_count', async () => {
    const res = await fetch(`${serverHandle.url}/v1/memories?q=unmatched&fresh_tail_count=-1`);
    expect(res.status).toBe(400);
  });
});
