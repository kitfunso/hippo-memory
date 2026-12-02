import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ci/check-shards.mjs');
const COUNT = 4;
const dirs: string[] = [];

function run(seconds: readonly number[], skipTime?: number, count = COUNT) {
  const dir = mkdtempSync(join(tmpdir(), 'check-shards-'));
  dirs.push(dir);
  mkdirSync(join(dir, '.vitest', 'blob'), { recursive: true });
  mkdirSync(join(dir, '.vitest', 'shard-time'), { recursive: true });
  seconds.forEach((value, i) => {
    const shard = i + 1;
    writeFileSync(join(dir, '.vitest', 'blob', `blob-${shard}-${count}.json`), '{}');
    if (shard === skipTime) return;
    writeFileSync(join(dir, '.vitest', 'shard-time', `shard-${shard}.json`), JSON.stringify({ shard, seconds: value }));
  });
  const summary = join(dir, 'summary.md');
  const result = spawnSync(process.execPath, [SCRIPT, String(count)], {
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

describe('check-shards', () => {
  it('passes four even shards', () => {
    expect(run([200, 200, 200, 200]).status).toBe(0);
  });

  it('reports a slow shard and still passes, since the measured wall time varies by runner', () => {
    const { status, stdout, summary } = run([182, 264, 208, 172]);
    expect(status).toBe(0);
    expect(stdout).toContain('max 264 s, mean 206.5 s, max/mean 1.278 (report only)');
    expect(summary).toContain('| 2/4 | 264 |');
    expect(summary).toContain('max 264 s, mean 206.5 s, max/mean 1.278');
  });

  it('fails a run where a shard reported no time', () => {
    const { status, stderr } = run([100, 100, 100, 100], 3);
    expect(status).toBe(1);
    expect(stderr).toContain('shard 3: no .vitest/shard-time/shard-3.json');
  });

  it('fails a run where a shard uploaded no blob', () => {
    const { status, stderr } = run([100, 100, 100]);
    expect(status).toBe(1);
    expect(stderr).toContain('shard 4: no blob in .vitest/blob');
  });

  it('checks eight shards the same way', () => {
    expect(
      run(
        Array.from({ length: 8 }, () => 120),
        undefined,
        8,
      ).status,
    ).toBe(0);
    const { status, stderr } = run(
      Array.from({ length: 7 }, () => 120),
      undefined,
      8,
    );
    expect(status).toBe(1);
    expect(stderr).toContain('shard 8: no blob in .vitest/blob');
    expect(
      run(
        Array.from({ length: 8 }, () => 120),
        8,
        8,
      ).stderr,
    ).toContain('shard 8: no .vitest/shard-time/shard-8.json');
  });
});
