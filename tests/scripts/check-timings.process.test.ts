import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Timings } from '../../scripts/ci/assign-shards.mjs';

const SCRIPT = resolve('scripts/ci/check-timings.mjs');
const COUNT = 4;
const dirs: string[] = [];

const EVEN: Timings = {
  'tests/a.test.ts': 200,
  'tests/b.test.ts': 200,
  'tests/c.test.ts': 200,
  'tests/d.test.ts': 200,
};

interface Inputs {
  readonly timings?: Timings;
  readonly files?: readonly string[];
  readonly skipList?: boolean;
}

function run({ timings = EVEN, files = Object.keys(timings), skipList }: Inputs) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'check-timings-')));
  dirs.push(dir);
  mkdirSync(join(dir, '.vitest'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests', 'timings.json'), JSON.stringify(timings));
  if (!skipList) {
    const listed = files.map((file) => ({ file: join(dir, file), projectName: 'unit' }));
    writeFileSync(join(dir, '.vitest', 'test-files.json'), JSON.stringify(listed));
  }
  const summary = join(dir, 'summary.md');
  const result = spawnSync(process.execPath, [SCRIPT, String(COUNT)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_RUN_ID: '4242' },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('check-timings predicted balance', () => {
  it('passes when the slowest shard is predicted at exactly 1.15 times the mean', () => {
    const timings = { 'tests/a.test.ts': 230, 'tests/b.test.ts': 200, 'tests/c.test.ts': 200, 'tests/d.test.ts': 170 };
    const { status, stdout } = run({ timings });
    expect(status).toBe(0);
    expect(stdout).toContain('predicted max/mean 1.150 (limit 1.15)');
  });

  it('fails when the slowest shard is predicted at more than 1.15 times the mean, and says how to refresh the timings', () => {
    const timings = { 'tests/a.test.ts': 232, 'tests/b.test.ts': 200, 'tests/c.test.ts': 200, 'tests/d.test.ts': 168 };
    const { status, stderr } = run({ timings });
    expect(status).toBe(1);
    expect(stderr).toContain('the slowest shard is predicted at 1.160 times the mean, above 1.15');
    expect(stderr).toContain('gh run download 4242 -n test-timings -D tests');
  });

  it('passes four even shards, and prints and summarises the predicted time of each', () => {
    const { status, stdout, summary } = run({});
    expect(status).toBe(0);
    expect(stdout).toContain('shard 1/4 predicted 0.2 s');
    expect(summary).toContain('| 4/4 | 0.2 |');
  });
});

describe('check-timings missing timings', () => {
  it('fails when a listed test file has no time, and names the file and the artifact that holds its time', () => {
    const { status, stderr } = run({ files: [...Object.keys(EVEN), 'tests/new.test.ts'] });
    expect(status).toBe(1);
    expect(stderr).toContain('1 test file(s) the shards run have no time in tests/timings.json');
    expect(stderr).toContain('tests/new.test.ts');
    expect(stderr).toContain('gh run download 4242 -n test-timings -D tests');
  });

  it('passes when tests/timings.json holds a file the list no longer has', () => {
    const timings = { ...EVEN, 'tests/gone.test.ts': 200 };
    expect(run({ timings, files: Object.keys(EVEN) }).status).toBe(0);
  });

  it('fails a run with no list of test files', () => {
    const { status, stderr } = run({ skipList: true });
    expect(status).toBe(1);
    expect(stderr).toContain('.vitest/test-files.json is not readable JSON');
  });

  it('fails a run whose list of test files is empty', () => {
    const { status, stderr } = run({ files: [] });
    expect(status).toBe(1);
    expect(stderr).toContain('.vitest/test-files.json must hold the output of');
    expect(stderr).toContain('with at least one test file');
  });

  it('fails a time that is not a number, which the file holds as null after a NaN', () => {
    const { status, stderr } = run({ timings: { ...EVEN, 'tests/a.test.ts': Number.NaN } });
    expect(status).toBe(1);
    expect(stderr).toContain('tests/timings.json must map each test file to a time in milliseconds');
  });

  const EIGHT: Timings = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`tests/f${i}.test.ts`, 200]));

  it('fails a negative time, which the shard split would weigh as 1 ms', () => {
    const { status, stderr } = run({ timings: { ...EIGHT, 'tests/z.test.ts': -5000 } });
    expect(status).toBe(1);
    expect(stderr).toContain('tests/timings.json must map each test file to a time in milliseconds');
  });

  it('passes a time of 0', () => {
    expect(run({ timings: { ...EIGHT, 'tests/z.test.ts': 0 } }).status).toBe(0);
  });
});
