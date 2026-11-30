import { describe, expect, it } from 'vitest';
import {
  moduleKey,
  moduleMs,
  predictionLine,
  timingsOf,
  type TimedModule,
} from '../../scripts/ci/timings-reporter.mjs';

const timed = (moduleId: string, duration: number): TimedModule => ({
  moduleId,
  diagnostic: () => ({
    environmentSetupDuration: 0,
    prepareDuration: 0,
    collectDuration: 0,
    setupDuration: 0,
    duration,
  }),
});

describe('timings reporter', () => {
  it('keys a module by its path under the root, even when the checkout sits in a folder named tests', () => {
    expect(moduleKey('/work/tests/repo', '/work/tests/repo/tests/store/a.test.ts')).toBe('tests/store/a.test.ts');
  });

  it('counts environment, prepare, collect, setup and test time, not test time alone', () => {
    const diagnostic = {
      environmentSetupDuration: 1.4,
      prepareDuration: 2.4,
      collectDuration: 900,
      setupDuration: 4,
      duration: 7,
    };
    expect(moduleMs(diagnostic)).toBe(915);
  });

  it('sorts the keys and adds up a module that ran twice', () => {
    const timings = timingsOf('/r', [
      timed('/r/tests/b.test.ts', 5),
      timed('/r/tests/a.test.ts', 3),
      timed('/r/tests/b.test.ts', 2),
    ]);
    expect(Object.entries(timings)).toEqual([
      ['tests/a.test.ts', 3],
      ['tests/b.test.ts', 7],
    ]);
  });

  it('predicts the shard totals from the files of the run it is given', () => {
    const timings = {
      'tests/a.test.ts': 4000,
      'tests/b.test.ts': 3000,
      'tests/c.test.ts': 2000,
      'tests/d.test.ts': 1000,
    };
    expect(predictionLine(timings, 2)).toBe('predicted for 2 shards: 5.0, 5.0 s, max/mean 1.000');
    expect(predictionLine({ 'tests/a.test.ts': 4000, 'tests/b.test.ts': 1000 }, 2)).toBe(
      'predicted for 2 shards: 4.0, 1.0 s, max/mean 1.600',
    );
  });
});
