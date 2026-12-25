// The pair search of a sleep returns exactly the pairs a full comparison finds, and never walks one
// set per pair, so its cost follows the shared words and not the square of the store.
import { describe, expect, it } from 'vitest';
import { jaccardSets } from '../../src/base/util/tokenize.js';
import { overlapPartners } from '../../src/domain/consolidate/overlap-index.js';
import { mulberry32 } from '../_helpers/property.js';

class CountingSet extends Set<string> {
  static lookups = 0;
  override has(value: string): boolean {
    CountingSet.lookups += 1;
    return super.has(value);
  }
}

describe('overlapPartners', () => {
  it.each([0.35, 0.5])('finds the pairs of a full comparison at %s, with no lookup per pair', (threshold) => {
    const rng = mulberry32(7);
    const word = (): string => `w${Math.floor(rng() ** 3 * 40)}`;
    const sets = Array.from(
      { length: 200 },
      () => new CountingSet(Array.from({ length: 1 + Math.floor(rng() * 12) }, word)),
    );
    const expected = sets.map((a, i) => sets.flatMap((b, j) => (j > i && jaccardSets(a, b) >= threshold ? [j] : [])));
    expect(expected.flat().length).toBeGreaterThan(50);

    CountingSet.lookups = 0;
    const partnersOf = overlapPartners(sets, threshold);
    expect(sets.map((_, i) => partnersOf(i))).toEqual(expected);
    expect(CountingSet.lookups).toBe(0);
  });
});
