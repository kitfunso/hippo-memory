// A sleep lands a decay refresh as a one-column update, and still saves the exact strength and
// rewrites the memory's file from the stored row, so the file also takes what a recall changed.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as api from '../../src/api/index.js';
import { strengthOf } from '../../src/api/types.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { mirrorDecimal } from '../../src/base/memory/markdown.js';
import { calculateStrength } from '../../src/base/memory/strength.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { sessionDecayContext } from '../../src/domain/consolidate/decay.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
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
    return {
      ...base,
      config: { ...base.config, replay },
      infra: { ...base.infra, clock: () => FIXED_NOW },
    };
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

  it('exactly, however small the drop, and rewrites the file from the stored row', async () => {
    const home = makeRoot('sleep-strength-refresh');
    const c = ctx(home);
    const near = aged('the nightly build runs at two in the morning');
    const recalled = aged('the cache layer is warmed before the release train');
    const broken = aged('the staging database is reset every sunday');
    writeEntry(home, { ...near, strength: decayedStrength(c, near) + 0.004 });
    writeEntry(home, { ...recalled, strength: 0.5 });
    writeEntry(home, broken);
    const nearLive = decayedStrength(c, near);
    const recalledLive = decayedStrength(c, { ...recalled, retrievalCount: 7 });
    // A recall changes the row but not its file, as strengthenRetrievedOn does, and leaves the
    // strength within 0.01 of what the sleep then saves.
    sessionDb(home)
      .prepare('UPDATE memories SET retrieval_count = 7, strength = ? WHERE id = ?')
      .run((Math.round(recalledLive * 100) - 0.4) / 100, recalled.id);
    sessionDb(home).prepare(`UPDATE memories SET strength = 'x' WHERE id = ?`).run(broken.id);

    const { statements } = await recordStatementsAsync(() => api.sleepWholeStore(c, { noShare: true }));

    expect(storedStrength(home, near.id)).toBe(nearLive);
    expect(mirror(home, near.id)).toMatch(new RegExp(`^strength: ${mirrorDecimal(nearLive)}$`, 'm'));
    expect(storedStrength(home, recalled.id)).toBe(recalledLive);
    expect(mirror(home, recalled.id)).toMatch(/^retrieval_count: 7$/m);
    expect(storedStrength(home, broken.id)).toBe(decayedStrength(c, broken));
    // Each refresh is the one-column update, never the full row writer.
    expect(statements.filter((sql) => sql.startsWith('UPDATE memories SET strength = ?'))).toHaveLength(3);
    expect(statements.some((sql) => sql.startsWith('INSERT INTO memories('))).toBe(false);
  });
});
