import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { packAndInstall, runNpm } from '../../scripts/lib/pack-install.mjs';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

describe('scripts/lib/pack-install.mjs', () => {
  it('kills an npm command that outlives its timeout and names the command', () => {
    expect(() => runNpm(['--version'], REPO_ROOT, 1)).toThrow('npm --version did not finish in 1 ms and was killed');
  });

  it('stops before the next npm command once the deadline has passed', () => {
    expect(() => packAndInstall(REPO_ROOT, { deadlineMs: 0 })).toThrow('stopped before npm pack');
  });
});
