import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { deserializeEntry, serializeEntry } from '../../src/base/memory/markdown.js';
import { log } from '../../src/base/util/log.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { arr, both, forAll, int, oneOf, pick, str } from '../_helpers/property.js';

let storeRoot: string;

beforeEach(() => {
  storeRoot = path.join(makeRoot('mirror-rebuild', { init: false }), '.hippo');
  fs.mkdirSync(path.join(storeRoot, 'episodic'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(path.dirname(storeRoot), { recursive: true, force: true });
});

describe('a store rebuilt from its markdown mirror', () => {
  it('keeps supersession, the validity start and the DAG links', () => {
    const summary = { ...createMemory('the team ships on Fridays'), dagLevel: 2 };
    const fact = {
      ...createMemory('alice said the team ships on Thursdays'),
      validFrom: '2026-01-02T03:04:05.000Z',
      supersededBy: summary.id,
      extractedFrom: 'session-42',
      dagLevel: 1,
      dagParentId: summary.id,
    };
    for (const entry of [summary, fact]) {
      fs.writeFileSync(path.join(storeRoot, 'episodic', `${entry.id}.md`), serializeEntry(entry));
    }

    initTestStore(storeRoot);

    const byId = new Map(loadAllEntries(storeRoot, 'default').map((e) => [e.id, e]));
    const back = byId.get(fact.id);
    expect(back?.validFrom).toBe('2026-01-02T03:04:05.000Z');
    expect(back?.supersededBy).toBe(summary.id);
    expect(back?.extractedFrom).toBe('session-42');
    expect(back?.dagLevel).toBe(1);
    expect(back?.dagParentId).toBe(summary.id);
    expect(byId.get(summary.id)?.dagLevel).toBe(2);
  });

  it('keeps a replaced memory replaced', async () => {
    const root = makeRoot('mirror-supersede');
    const old = createMemory('the release train leaves on Thursdays');
    writeEntry(root, old);
    const successor = createMemory('the release train leaves on Fridays');
    const write = { tenantId: 'default', actor: 'cli', role: 'admin', ownScope: null } as const;
    const store = sqliteStore(root);
    await store.entryWrites.supersede({ ...write, oldId: old.id, successor });
    await store.close();

    const file = path.join(root, old.layer, `${old.id}.md`);
    const mirrored = () => deserializeEntry(fs.readFileSync(file, 'utf8'), new Date())?.supersededBy;
    // The rewrite waits for the current job to end.
    await vi.waitFor(() => expect(mirrored()).toBe(successor.id));
  });

  it('keeps any validity start, successor, source and DAG link each file names', async () => {
    const linksOf = (e: MemoryEntry | undefined) =>
      e && {
        validFrom: e.validFrom,
        supersededBy: e.supersededBy,
        extractedFrom: e.extractedFrom,
        dagLevel: e.dagLevel,
        dagParentId: e.dagParentId,
      };
    const source = both(pick(['session-', 'transcript:', 'mem_']), int(0, 9999));
    let run = 0;
    await forAll(0x5707, 4, both(both(int(0, 400_000_000), int(1, 3)), source), ([[seconds, level], [prefix, n]]) => {
      const root = path.join(makeRoot(`mirror-links-${run++}`, { init: false }), '.hippo');
      fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
      const summary = { ...createMemory('the team ships on Fridays'), dagLevel: level + 1 };
      const fact = {
        ...createMemory('alice said the team ships on Thursdays'),
        validFrom: new Date(Date.UTC(2020, 0, 1) + seconds * 1000).toISOString(),
        supersededBy: summary.id,
        extractedFrom: `${prefix}${n}`,
        dagLevel: level,
        dagParentId: summary.id,
      };
      for (const entry of [summary, fact]) {
        fs.writeFileSync(path.join(root, 'episodic', `${entry.id}.md`), serializeEntry(entry));
      }
      initTestStore(root);
      const byId = new Map(loadAllEntries(root, 'default').map((e) => [e.id, e]));
      expect([summary, fact].map((e) => linksOf(byId.get(e.id)))).toEqual([linksOf(summary), linksOf(fact)]);
    });
  });
});

/** The mirror text of `entry` with its confidence line replaced, or dropped when `line` is null. */
function withConfidenceLine(entry: MemoryEntry, line: string | null): string {
  return serializeEntry(entry).replace(/^confidence: .*\n/m, line === null ? '' : `${line}\n`);
}

describe('a mirror file with a confidence outside the four tiers', () => {
  it('is skipped with a warning naming file, row and value, and the other files load', () => {
    const good = { ...createMemory('the team ships on Fridays'), confidence: 'inferred' as const };
    const bad = createMemory('the build runs nightly');
    const bare = createMemory('the cache is warmed at six');
    const empty = createMemory('the queue drains at noon');
    const texts = [
      [good, serializeEntry(good)],
      [bad, withConfidenceLine(bad, 'confidence: high')],
      [bare, withConfidenceLine(bare, null)],
      [empty, withConfidenceLine(empty, 'confidence:')],
    ] as const;
    for (const [entry, text] of texts) {
      fs.writeFileSync(path.join(storeRoot, 'episodic', `${entry.id}.md`), text);
    }
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    initTestStore(storeRoot);

    const byId = new Map(loadAllEntries(storeRoot, 'default').map((e) => [e.id, e]));
    expect(byId.get(good.id)?.confidence).toBe('inferred');
    expect(byId.get(bare.id)?.confidence).toBe('observed');
    expect(byId.get(empty.id)?.confidence).toBe('observed');
    expect(byId.has(bad.id)).toBe(false);
    const message = warn.mock.calls.map(([text]) => text).join('\n');
    expect(message).toContain(`${bad.id}.md`);
    expect(message).toContain(`memory ${bad.id}: unknown confidence "high"`);
    warn.mockRestore();
  });

  it('is refused by deserializeEntry with the tiers to use', () => {
    const bad = createMemory('the build runs nightly');
    const text = withConfidenceLine(bad, 'confidence: high');

    expect(() => deserializeEntry(text, new Date())).toThrow(
      `memory ${bad.id}: unknown confidence "high"; use verified, observed, inferred or stale; ` +
        'the file stays on disk, and deleting hippo.db to rebuild is safe only before any new write',
    );
  });
});

describe('mirror files with any confidence lines', () => {
  it('rebuild with the tier each names, observed for a bare or missing one, and skip the rest', async () => {
    const tiers = ['verified', 'observed', 'inferred', 'stale'];
    const lines = [
      ...tiers.map((tier) => `confidence: ${tier}`),
      'confidence: high',
      'confidence: Stale',
      'confidence: 3',
      'confidence:',
      null,
    ];
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    let run = 0;
    try {
      await forAll(0x1178, 10, arr(pick(lines), 1, 4), (picked) => {
        const root = path.join(makeRoot(`mirror-tiers-${run++}`, { init: false }), '.hippo');
        fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
        const ids = picked.map((line) => {
          const entry = createMemory('the build runs nightly');
          fs.writeFileSync(path.join(root, 'episodic', `${entry.id}.md`), withConfidenceLine(entry, line));
          return entry.id;
        });
        const expected = picked.map((line) => {
          const named = line === null ? '' : line.slice('confidence:'.length).trim();
          if (named === '') return 'observed';
          return tiers.includes(named) ? named : 'skipped';
        });
        initTestStore(root);
        const stored = new Map(loadAllEntries(root, 'default').map((e) => [e.id, e.confidence]));
        expect({ tiers: ids.map((id) => stored.get(id) ?? 'skipped') }).toEqual({ tiers: expected });
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('a mirror file whose tags hold any text', () => {
  it('rebuilds with each tag read back whole, commas, quotes and scalar lookalikes included', async () => {
    const tag = oneOf([str('ab,"\\:#', 1, 6), pick(['null', 'true', '7', '-1.5'])]);
    let run = 0;
    await forAll(0x0433, 10, arr(tag, 1, 4), (tags) => {
      const root = path.join(makeRoot(`mirror-tags-${run++}`, { init: false }), '.hippo');
      fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
      const entry = { ...createMemory('the build runs nightly'), tags: [...new Set(tags)] };
      fs.writeFileSync(path.join(root, 'episodic', `${entry.id}.md`), serializeEntry(entry));
      initTestStore(root);
      const stored = loadAllEntries(root, 'default').find((e) => e.id === entry.id);
      expect({ tags: stored?.tags }).toEqual({ tags: entry.tags });
    });
  });
});
