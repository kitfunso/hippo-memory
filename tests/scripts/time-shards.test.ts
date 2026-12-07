import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestSpecification, Vitest } from 'vitest/node';
import { assignShards, shardLoads, type Timings } from '../../scripts/ci/assign-shards.mjs';
import { moduleKey } from '../../scripts/ci/timings-reporter.mjs';
import { EVAL_TESTS } from '../../scripts/lib/test-classes.mjs';
import { partialFake } from '../_helpers/partial-fake.js';
import { TimeShardSequencer } from '../_time-shards.js';

const SHARDS = 4;
const MAX_OVER_MEAN = 1.05;
const timings: Timings = Object.fromEntries(
  Array.from({ length: 200 }, (_, i) => [`tests/f${String(i).padStart(3, '0')}.test.ts`, ((i * 37) % 97) + 3]),
);
const files = Object.keys(timings);

const sorted = (paths: readonly string[]): string[] => [...paths].sort();

describe('assignShards', () => {
  it('puts every path in exactly one shard, for any shard count', () => {
    for (const count of [1, 2, 3, 4, 5, 7, 8]) {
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

describe('TimeShardSequencer', () => {
  const fixed: Timings = {
    'tests/a.test.ts': 4000,
    'tests/b.test.ts': 3000,
    'tests/c.test.ts': 2000,
    'tests/d.test.ts': 1000,
  };
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'time-shards-'));
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'tests', 'timings.json'), JSON.stringify(fixed));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const specsOf = (paths: readonly string[]) =>
    paths.map((path) => partialFake<TestSpecification>()({ moduleId: join(root, path) }));
  const shardOf = async (paths: readonly string[], index?: number, count = 2) => {
    const shard = index === undefined ? undefined : { index, count };
    const sequencer = new TimeShardSequencer(partialFake<Vitest>()({ config: { root, shard } }));
    return (await sequencer.shard(specsOf(paths))).map((spec) => moduleKey(root, spec.moduleId));
  };

  it('gives each shard the files a longest-first split of the timings file puts there', async () => {
    const paths = Object.keys(fixed);
    expect(await shardOf(paths, 1)).toEqual(['tests/a.test.ts', 'tests/d.test.ts']);
    expect(await shardOf(paths, 2)).toEqual(['tests/b.test.ts', 'tests/c.test.ts']);
  });

  it('puts a file with no timing in exactly one shard', async () => {
    const paths = [...Object.keys(fixed), 'tests/new.test.ts'];
    const [first, second] = [await shardOf(paths, 1), await shardOf(paths, 2)];
    expect(first.filter((path) => second.includes(path))).toEqual([]);
    expect([...first, ...second].sort()).toEqual([...paths].sort());
  });

  it('returns every file when the run has no shard', async () => {
    const paths = Object.keys(fixed);
    expect(await shardOf(paths)).toEqual(paths);
  });
});

describe('tests/timings.json', () => {
  it('maps test file paths to whole milliseconds', () => {
    const committed: Timings = JSON.parse(readFileSync('tests/timings.json', 'utf8'));
    const rows = Object.entries(committed);
    expect(rows.filter(([path]) => !/^tests\/.+\.test\.(?:ts|mjs)$/.test(path))).toEqual([]);
    expect(rows.filter(([, value]) => !Number.isInteger(value) || value < 0)).toEqual([]);
  });

  it('times no eval file, so vitest.eval.config.ts leaves its shards to vitest', () => {
    const committed: Timings = JSON.parse(readFileSync('tests/timings.json', 'utf8'));
    expect(EVAL_TESTS.filter((file) => file in committed)).toEqual([]);
    expect(readFileSync('vitest.eval.config.ts', 'utf8')).toMatch(/sequencer: BaseSequencer/);
  });
});
