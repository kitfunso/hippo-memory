import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packAndExtract, packAndInstall, runNpm } from '../../scripts/lib/pack-install.mjs';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

const FAKE_NPM = [
  "if (process.argv[2] === 'hang') {",
  "  process.on('SIGTERM', () => {});",
  '  setTimeout(() => process.exit(0), 5000);',
  '} else {',
  "  console.log(process.argv.slice(2).join(' '));",
  '}',
].join('\n');

describe('scripts/lib/pack-install.mjs', () => {
  it('kills an npm command that outlives its timeout and names the command', () => {
    expect(() => runNpm(['--version'], REPO_ROOT, 1)).toThrow('npm --version did not finish in 1 ms and was killed');
  });

  it('stops before the next npm command once the deadline has passed', () => {
    expect(() => packAndInstall(REPO_ROOT, { deadlineMs: 0 })).toThrow(
      'pack and install did not finish in 0 ms; stopped before npm pack',
    );
    expect(() => packAndExtract(REPO_ROOT, { deadlineMs: 0 })).toThrow(
      'pack and extract did not finish in 0 ms; stopped before npm pack',
    );
  });

  describe('with an npm-cli.js beside npm_execpath', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'fake-npm-'));
      writeFileSync(join(dir, 'npm-cli.js'), FAKE_NPM);
      vi.stubEnv('npm_execpath', join(dir, 'npm-cli.js'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it('runs it through node with each argument as given, so no shell reads them', () => {
      expect(runNpm(['x', '$HOME', 'a&b'], dir, 10_000)).toBe('x $HOME a&b');
    });

    it('sends SIGKILL at the timeout, so an npm that traps SIGTERM still stops', () => {
      expect(() => runNpm(['hang'], dir, 300)).toThrow('npm hang did not finish in 300 ms and was killed');
    });
  });
});
