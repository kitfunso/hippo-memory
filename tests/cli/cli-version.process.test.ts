import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hippoRun } from '../_helpers/spawn-hippo.js';

const HIPPO_BIN = join(process.cwd(), 'bin', 'hippo.js');
// SAFETY: repo's own package.json is read from disk here and always has a string "version" field.
const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string };

// cli-help.process.test.ts checks both flags in process; this spawn stays as the one run from a cwd outside home and temp, walking to the filesystem root.
describe('hippo --version', () => {
  it('--version prints the package version', () => {
    const out = execFileSync('node', [HIPPO_BIN, '--version'], { encoding: 'utf-8' });
    expect(out.trim()).toBe(pkg.version);
  });

  it.each(['--version', '-v'])('%s keeps the warning for an on/off variable set to an unknown spelling', (flag) => {
    const run = hippoRun([flag], { env: { ...process.env, HIPPO_LOG: 'warn', HIPPO_READ_ONLY: 'yes' } });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(pkg.version);
    expect(run.stderr).toContain('HIPPO_READ_ONLY="yes" is not 1, true, on, 0, false or off');
  });

  it.each(['--version', '-v'])('%s prints no warning when every on/off variable is valid', (flag) => {
    const run = hippoRun([flag], { env: { ...process.env, HIPPO_LOG: 'warn', HIPPO_READ_ONLY: 'on' } });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(pkg.version);
    expect(run.stderr).toBe('');
  });
});
