import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { log } from '../../src/base/util/log.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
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
