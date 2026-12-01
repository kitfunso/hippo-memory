import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ci/check-shards.mjs');
const COUNT = 4;
const dirs: string[] = [];

function run(seconds: readonly number[], skipTime?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'check-shards-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.vitest', 'blob'), { recursive: true });
  mkdirSync(join(dir, '.vitest', 'shard-time'), { recursive: true });
  seconds.forEach((value, i) => {
    const shard = i + 1;
    writeFileSync(join(dir, '.vitest', 'blob', `blob-${shard}-${COUNT}.json`), '{}');
    if (shard === skipTime) return;
    writeFileSync(join(dir, '.vitest', 'shard-time', `shard-${shard}.json`), JSON.stringify({ shard, seconds: value }));
  });
  const result = spawnSync(process.execPath, [SCRIPT, String(COUNT)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: '' },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('check-shards balance gate', () => {
  it('passes when the slowest shard takes exactly 1.15 times the mean', () => {
    const { status, stdout } = run([115, 100, 100, 85]);
    expect(status).toBe(0);
    expect(stdout).toContain('max 115 s, mean 100.0 s, max/mean 1.150 (limit 1.15)');
  });

  it('fails when the slowest shard takes more than 1.15 times the mean, and says how to refresh the timings', () => {
    const { status, stderr } = run([116, 100, 100, 84]);
    expect(status).toBe(1);
    expect(stderr).toContain('the slowest shard took 1.160 times the mean, above 1.15');
    expect(stderr).toContain('gh run download <run id> -n test-timings -D tests');
  });

  it('passes four even shards', () => {
    expect(run([200, 200, 200, 200]).status).toBe(0);
  });

  it('still fails a run where a shard reported no time, before it weighs the others', () => {
    const { status, stderr } = run([100, 100, 100, 100], 3);
    expect(status).toBe(1);
    expect(stderr).toContain('shard 3: no .vitest/shard-time/shard-3.json');
  });
});
