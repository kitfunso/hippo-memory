// A sleep saves every decayed strength exactly, but rewrites a memory's file only when its strength
// leaves its 0.01 band, so a daily sleep does not rewrite most files for a tiny drop.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as api from '../../src/api/index.js';
import { strengthOf } from '../../src/api/types.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { calculateStrength } from '../../src/base/memory/strength.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { sessionDecayContext } from '../../src/domain/consolidate/decay.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, sessionDb, apiCtx } = sessionPerTest();
const ADMIN = { subject: 'test', role: 'admin' } as const;

function storedStrength(home: string, id: string): number | string {
  // SAFETY: the SELECT names the one column read; raw SQL below stores text in one row.
  const row = sessionDb(home).prepare('SELECT strength FROM memories WHERE id = ?').get(id) as {
    strength: number | string;
  };
  return row.strength;
}

const mirror = (home: string, id: string): string => fs.readFileSync(path.join(home, 'episodic', `${id}.md`), 'utf8');

describe('a sleep saves a decayed strength', () => {
  // A replay count of 0 keeps the replay pass from rewriting the rows under test.
  const ctx = (home: string) => {
    const base = apiCtx(home, 'default', ADMIN);
    const replay = { ...base.config.replay, count: 0 };
    return { ...base, config: { ...base.config, replay }, infra: { ...base.infra, clock: () => FIXED_NOW } };
  };
  const decayedStrength = (c: ReturnType<typeof ctx>, entry: MemoryEntry): number =>
    calculateStrength(entry, FIXED_NOW, strengthOf(c), {
      decayBasis: c.config.decayBasis,
      ...sessionDecayContext({ sleepCount: 0, recentRuns: [] }),
    });
  const aged = (content: string): MemoryEntry => {
    const created = new Date(FIXED_NOW.getTime() - 20 * DAY_MS).toISOString();
    return { ...createMemory(content), created, lastRetrieved: created };
  };

  it('exactly, and rewrites the file only when the strength leaves its band or is not a number', async () => {
    const home = makeRoot('sleep-strength-band');
    const c = ctx(home);
    const near = aged('the nightly build runs at two in the morning');
    const far = aged('the cache layer is warmed before the release train');
    const broken = aged('the staging database is reset every sunday');
    const live = decayedStrength(c, near);
    // Same 0.01 band as the live strength (Math.round of 100 times it), but not equal to it.
    writeEntry(home, { ...near, strength: (Math.round(live * 100) + 0.4) / 100 });
    writeEntry(home, { ...far, strength: live - 0.02 });
    writeEntry(home, broken);
    sessionDb(home).prepare(`UPDATE memories SET strength = 'x' WHERE id = ?`).run(broken.id);
    const nearMirror = mirror(home, near.id);
    const farMirror = mirror(home, far.id);

    await api.sleepWholeStore(c, { noShare: true });

    expect(storedStrength(home, near.id)).toBe(live);
    expect(mirror(home, near.id)).toBe(nearMirror);
    expect(storedStrength(home, far.id)).toBe(decayedStrength(c, far));
    expect(mirror(home, far.id)).not.toBe(farMirror);
    expect(storedStrength(home, broken.id)).toBe(decayedStrength(c, broken));
  });
});
