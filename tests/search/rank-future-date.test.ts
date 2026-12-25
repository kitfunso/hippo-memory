// A clock that was ahead once, or that jumps back, leaves notes dated in the future. The recency boost grew with
// e^(days ahead / 30), so 400 days ahead beat every other match by a factor of over 100,000 until that day came.
import { describe, expect, it } from 'vitest';
import { NO_RANK_ABLATION } from '../../src/base/memory/eval-switches.js';
import { computeTemperature } from '../../src/base/rank/physics.js';
import { rankStrength, strengthRecencyMultipliers } from '../../src/domain/search/boosts.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';

const NOW = new Date('2026-03-01T12:00:00.000Z');
const DAY_MS = 86_400_000;

function recencyOf(daysAhead: number): number {
  const created = new Date(NOW.getTime() + daysAhead * DAY_MS).toISOString();
  const entry = { ...createMemory('the depot crane needs the blue key'), created, lastRetrieved: created };
  return strengthRecencyMultipliers(entry, { now: NOW, strength: rankStrength({}), ablation: NO_RANK_ABLATION })
    .recency;
}

describe('a note dated ahead of the clock', () => {
  it('ranks as a note of this moment, never above it', () => {
    expect(recencyOf(0)).toBe(1);
    expect([1, 30, 400, 20_000].map(recencyOf)).toEqual([1, 1, 1, 1]);
    expect(recencyOf(-30)).toBeLessThan(1);
  });

  it('has the temperature of a new particle', () => {
    expect([-400, -1, 0].map((age) => computeTemperature(age, 1))).toEqual([1, 1, 1]);
  });
});
