import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import TimingsReporter, {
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

describe('timings reporter at the end of a run', () => {
  let root: string;
  let lines: string[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'timings-reporter-'));
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const finish = () => {
    const reporter = new TimingsReporter();
    reporter.onInit({ config: { root } });
    reporter.onTestRunEnd([
      timed(join(root, 'tests/b.test.ts'), 3000),
      timed(join(root, 'tests/a.test.ts'), 1000),
      timed(join(root, 'tests/b.test.ts'), 1000),
    ]);
  };

  it('writes the sorted timings to .vitest/timings.json under the root and reports the count and total', () => {
    vi.stubEnv('TIMINGS_SHARDS', '');
    finish();
    const written = readFileSync(join(root, '.vitest', 'timings.json'), 'utf8');
    expect(written).toBe('{\n  "tests/a.test.ts": 1000,\n  "tests/b.test.ts": 4000\n}\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('(2 files, 5.0 s summed)');
  });

  it('adds the predicted shard totals to the log and the step summary when TIMINGS_SHARDS is set', () => {
    const summary = join(root, 'summary.md');
    vi.stubEnv('TIMINGS_SHARDS', '2');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    finish();
    const line = 'predicted for 2 shards: 4.0, 1.0 s, max/mean 1.600';
    expect(lines.at(-1)).toBe(`timings-reporter: ${line} (report only)`);
    expect(readFileSync(summary, 'utf8')).toBe(`### Predicted shard times from this run\n\n${line}\n`);
  });

  it('prints no prediction when TIMINGS_SHARDS is not a shard count', () => {
    vi.stubEnv('TIMINGS_SHARDS', 'many');
    finish();
    expect(lines).toHaveLength(1);
  });
});
