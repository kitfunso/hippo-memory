import { describe, expect, it } from 'vitest';
import { assignShards, shardLoads, type Timings } from '../../scripts/ci/assign-shards.mjs';

const SHARDS = 4;
const MAX_OVER_MEAN = 1.05;
const timings: Timings = Object.fromEntries(
  Array.from({ length: 200 }, (_, i) => [`tests/f${String(i).padStart(3, '0')}.test.ts`, ((i * 37) % 97) + 3]),
);
const files = Object.keys(timings);

const sorted = (paths: readonly string[]): string[] => [...paths].sort();

describe('assignShards', () => {
  it('puts every path in exactly one shard, for any shard count', () => {
    for (const count of [1, 2, 3, 4, 5, 7]) {
      const shards = assignShards(files, timings, count);
      expect(shards).toHaveLength(count);
      expect(sorted(shards.flat())).toEqual(sorted(files));
    }
  });

  it('gives the same shards for the same input, whatever its order', () => {
    const shards = assignShards(files, timings, SHARDS);
    expect(assignShards(files, timings, SHARDS)).toEqual(shards);
    expect(assignShards([...files].reverse(), timings, SHARDS)).toEqual(shards);
  });

  it('weighs a file with no timing as the median of the known ones', () => {
    const known = { a: 10, b: 30, c: 20 };
    const paths = ['a', 'b', 'c', 'x'];
    expect(assignShards(paths, known, 2)).toEqual(assignShards(paths, { ...known, x: 20 }, 2));
    expect(assignShards(paths, known, 2)).not.toEqual(assignShards(paths, { ...known, x: 1 }, 2));
  });

  it('breaks ties by path, then by lowest shard index', () => {
    const even = { a: 5, b: 5, c: 5, d: 5 };
    expect(assignShards(['d', 'c', 'b', 'a'], even, 2)).toEqual([
      ['a', 'c'],
      ['b', 'd'],
    ]);
  });

  it('keeps the slowest shard within 5% of the mean on a set of timings that can balance', () => {
    const loads = shardLoads(assignShards(files, timings, SHARDS), timings);
    const mean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
    expect(Math.max(...loads) / mean).toBeLessThanOrEqual(MAX_OVER_MEAN);
  });
});
