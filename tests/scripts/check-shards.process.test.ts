import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Timings } from '../../scripts/ci/assign-shards.mjs';

const SCRIPT = resolve('scripts/ci/check-shards.mjs');
const COUNT = 4;
const dirs: string[] = [];

interface Inputs {
  readonly seconds?: readonly number[];
  readonly timings?: Timings;
  readonly files?: readonly string[];
  readonly skipTime?: number;
  readonly skipList?: boolean;
}

const EVEN: Timings = {
  'tests/a.test.ts': 200,
  'tests/b.test.ts': 200,
  'tests/c.test.ts': 200,
  'tests/d.test.ts': 200,
};

function run({
  seconds = [100, 100, 100, 100],
  timings = EVEN,
  files = Object.keys(timings),
  skipTime,
  skipList,
}: Inputs) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'check-shards-')));
  dirs.push(dir);
  mkdirSync(join(dir, '.vitest', 'blob'), { recursive: true });
  mkdirSync(join(dir, '.vitest', 'shard-time'), { recursive: true });
  mkdirSync(join(dir, 'tests'));
  seconds.forEach((value, i) => {
    const shard = i + 1;
    writeFileSync(join(dir, '.vitest', 'blob', `blob-${shard}-${COUNT}.json`), '{}');
    if (shard === skipTime) return;
    writeFileSync(join(dir, '.vitest', 'shard-time', `shard-${shard}.json`), JSON.stringify({ shard, seconds: value }));
  });
  writeFileSync(join(dir, 'tests', 'timings.json'), JSON.stringify(timings));
  if (!skipList) {
    const listed = files.map((file) => ({ file: join(dir, file), projectName: 'unit' }));
    writeFileSync(join(dir, '.vitest', 'test-files.json'), JSON.stringify(listed));
  }
  const summary = join(dir, 'summary.md');
  const result = spawnSync(process.execPath, [SCRIPT, String(COUNT)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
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

describe('check-shards predicted balance gate', () => {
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
    expect(stderr).toContain('gh run download <run id> -n test-timings -D tests');
  });

  it('passes four even shards', () => {
    expect(run({}).status).toBe(0);
  });

  it('prints the predicted and the measured time of each shard', () => {
    const { stdout } = run({});
    expect(stdout).toContain('shard 1/4 predicted 0.2 s, measured 100 s');
  });
});

describe('check-shards missing timings gate', () => {
  it('fails when a listed test file has no time, and names the file and the command that times it', () => {
    const { status, stderr } = run({ files: [...Object.keys(EVEN), 'tests/new.test.ts'] });
    expect(status).toBe(1);
    expect(stderr).toContain('1 test file(s) the shards run have no time in tests/timings.json');
    expect(stderr).toContain('tests/new.test.ts');
    expect(stderr).toContain('--reporter=./scripts/ci/timings-reporter.mjs');
  });

  it('passes when tests/timings.json holds a file the list no longer has', () => {
    const timings = { ...EVEN, 'tests/gone.test.ts': 200 };
    expect(run({ timings, files: Object.keys(EVEN) }).status).toBe(0);
  });

  it('fails a run with no list of test files before it weighs anything', () => {
    const { status, stderr } = run({ skipList: true });
    expect(status).toBe(1);
    expect(stderr).toContain('.vitest/test-files.json is not readable JSON');
  });
});

describe('check-shards measured shard times', () => {
  it('report a slow shard and still pass, since the measured wall time varies by runner', () => {
    const { status, stdout, summary } = run({ seconds: [182, 264, 208, 172] });
    expect(status).toBe(0);
    expect(stdout).toContain('measured max 264 s, mean 206.5 s, max/mean 1.278 (report only)');
    expect(summary).toContain('| 2/4 | 0.2 | 264 |');
    expect(summary).toContain('measured max 264 s, mean 206.5 s, max/mean 1.278');
  });

  it('still fail a run where a shard reported no time, before they weigh the others', () => {
    const { status, stderr } = run({ skipTime: 3 });
    expect(status).toBe(1);
    expect(stderr).toContain('shard 3: no .vitest/shard-time/shard-3.json');
  });
});
