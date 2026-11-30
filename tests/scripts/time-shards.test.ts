import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assignShards, type Timings } from '../_time-shards.js';

const SHARDS = 4;
const MAX_OVER_MEAN = 1.05;
// SAFETY: tests/timings.json is written by scripts/ci/test-timings.mjs as an object of path to integer ms.
const timings = JSON.parse(readFileSync(fileURLToPath(new URL('../timings.json', import.meta.url)), 'utf8')) as Timings;
const files = Object.keys(timings);

const sorted = (paths: readonly string[]): string[] => [...paths].sort();
const loadOf = (shard: readonly string[]): number => shard.reduce((sum, path) => sum + (timings[path] ?? 0), 0);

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

  it('predicts the slowest shard within 5% of the mean on the committed timings', () => {
    const loads = assignShards(files, timings, SHARDS).map(loadOf);
    const mean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
    expect(Math.max(...loads) / mean).toBeLessThanOrEqual(MAX_OVER_MEAN);
  });
});
