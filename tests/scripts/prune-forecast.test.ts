import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { folderOf, forecast, secondsPerFileRun } from '../../scripts/prune/forecast.mjs';

const report = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));

describe('scripts/prune/forecast.mjs', () => {
  it('prices a mutant run by the test files it loads, from the durations a sample measured', () => {
    const withTimes = structuredClone(report);
    const [first, second] = withTimes.files['C:/work/hippo/src/store/a.ts'].mutants;
    first.duration = 3000;
    second.duration = 1000;
    expect(secondsPerFileRun(withTimes)).toBeCloseTo(4000 / 1000 / 5);
  });

  it('sums the file runs of each folder and leaves out mutants that run no test', () => {
    const plan = [
      {
        file: 'C:/w/src/store/sqlite/keys/auth.ts',
        status: null,
        tests: ['C:/w/tests/a.test.ts#x', 'C:/w/tests/a.test.ts#y'],
      },
      {
        file: 'C:/w/src/store/sqlite/keys/keys.ts',
        status: null,
        tests: ['C:/w/tests/a.test.ts#x', 'C:/w/tests/b.test.ts#z'],
      },
      { file: 'C:/w/src/store/sqlite/keys/keys.ts', status: 'Ignored', tests: [] },
      { file: 'C:/w/src/entry/memory.ts', status: null, tests: [] },
    ];
    const result = forecast(plan, { perFileSeconds: 3600, concurrency: 3 });
    expect(result.rows).toEqual([
      { folder: 'src/entry/memory.ts', mutants: 1, run: 0, testFiles: 0, hours: 0 },
      { folder: 'src/store/sqlite/keys', mutants: 3, run: 2, testFiles: 2, hours: 1 },
    ]);
    expect(result.total).toEqual({ mutants: 4, run: 2, hours: 1 });
    expect(folderOf('src/store/rules/order.ts')).toBe('src/store/rules');
  });
});
