import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ci/job-graph.mjs');
const WORKFLOW = 'release-rehearsal.yml';
const expected: string[] = JSON.parse(readFileSync('scripts/ci/full-matrix.json', 'utf8'))[WORKFLOW];

describe('job-graph --check-run against the pinned full matrix', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'check-run-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const check = (jobs: { name: string; conclusion: string | null }[], workflow = WORKFLOW) => {
    const file = join(dir, 'jobs.jsonl');
    writeFileSync(file, jobs.map((job) => JSON.stringify(job)).join('\n') + '\n');
    const run = spawnSync(process.execPath, [SCRIPT, '--workflow', workflow, '--check-run', file], {
      encoding: 'utf8',
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  const ran = (skip: string[] = [], conclusion = 'success') =>
    expected.filter((name) => !skip.includes(name)).map((name) => ({ name, conclusion }));

  it('passes when every pinned job ran', () => {
    const { status, stdout } = check(ran());
    expect(status).toBe(0);
    expect(stdout).toContain('all 44 jobs of release-rehearsal.yml ran');
  });

  it('fails and names the Windows suites when the run has them skipped', () => {
    const windows = expected.filter((name) => name.startsWith('ci / suite (windows-latest'));
    const jobs = expected.map((name) => ({ name, conclusion: windows.includes(name) ? 'skipped' : 'success' }));
    const { status, stderr } = check(jobs);
    expect(status).toBe(1);
    expect(stderr).toContain('3 of 44 jobs of release-rehearsal.yml did not run');
    for (const name of windows) expect(stderr).toContain(name);
  });

  it('fails and names a job the run cancelled, as it never finished', () => {
    const jobs = expected.map((name) => ({ name, conclusion: name === 'ci / micro-eval' ? 'cancelled' : 'success' }));
    const { status, stderr } = check(jobs);
    expect(status).toBe(1);
    expect(stderr).toContain('1 of 44 jobs of release-rehearsal.yml did not run');
    expect(stderr).toContain('ci / micro-eval');
  });

  it('fails and names a job the run does not list at all', () => {
    const { status, stderr } = check(ran(['ci / micro-eval']));
    expect(status).toBe(1);
    expect(stderr).toContain('ci / micro-eval');
  });

  it('leaves a failed job to the run itself: only a missing or skipped job fails here', () => {
    expect(check(ran([], 'failure')).status).toBe(0);
  });

  it('stops with a message when the pinned list has no entry for the workflow', () => {
    const { status, stderr } = check(ran(), 'other.yml');
    expect(status).not.toBe(0);
    expect(stderr).toContain('scripts/ci/full-matrix.json has no job list for other.yml');
  });
});
