import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { folderOf, forecast, secondsPerFileRun } from '../../scripts/prune/forecast.mjs';

const report = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));

describe('scripts/prune/forecast.mjs', () => {
  it('prices a test file run from the timed non-static mutants of a sample, and refuses a sample with none', () => {
    const withTimes = structuredClone(report);
    const mutants = withTimes.files['C:/work/hippo/src/store/a.ts'].mutants;
    const [first, second] = mutants;
    first.duration = 3000;
    second.duration = 1000;
    Object.assign(mutants[7], { duration: 9000, static: true, coveredBy: [] });
    Object.assign(mutants[3], { duration: 5000, coveredBy: ['unknown'] });
    expect(secondsPerFileRun(withTimes)).toBeCloseTo(4000 / 1000 / 5);
    first.static = true;
    second.static = true;
    expect(() => secondsPerFileRun(withTimes)).toThrow(/no timed non-static mutant/);
  });

  it('sums the file runs of each folder, splitting a test id at its first #, pricing an all-tests run at every file and leaving out mutants that run no test', () => {
    const plan = {
      allTests: ['tests/a.test.ts#x', 'tests/b.test.ts#z', 'tests/c.test.ts#w'],
      mutants: [
        {
          file: 'src/store/sqlite/keys/auth.ts',
          line: 1,
          status: null,
          tests: ['tests/a.test.ts#x', 'tests/a.test.ts#issue #12 > y'],
        },
        {
          file: 'src/store/sqlite/keys/keys.ts',
          line: 2,
          status: null,
          tests: ['tests/a.test.ts#x', 'tests/b.test.ts#z'],
        },
        { file: 'src/store/sqlite/keys/keys.ts', line: 3, status: 'Ignored', tests: [] },
        { file: 'src/entry/memory.ts', line: 4, status: null, tests: [] },
        { file: 'src/entry/memory.ts', line: 5, status: null, tests: null },
        { file: 'src/entry/memory.ts', line: 6, status: null, tests: ['tests/b.test.ts'] },
      ],
    };
    const result = forecast(plan, { perFileSeconds: 3600, concurrency: 3 });
    expect(result.rows).toEqual([
      { folder: 'src/store/sqlite/keys', mutants: 3, run: 2, testFiles: 2, hours: 1 },
      { folder: 'src/entry/memory.ts', mutants: 3, run: 2, testFiles: 3, hours: 4 / 3 },
    ]);
    expect(result.total).toMatchObject({ mutants: 6, run: 4 });
    expect(result.total.hours).toBeCloseTo(7 / 3);
    expect(folderOf('src/store/rules/order.ts')).toBe('src/store/rules');
    for (const concurrency of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => forecast(plan, { perFileSeconds: 1, concurrency })).toThrow(/over 0/);
    }
  });
});
