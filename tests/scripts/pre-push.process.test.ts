// A failed or interrupted check stops the push.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runStep } from '../../scripts/ci/pre-push.mjs';
import { gitBash } from '../../scripts/token-eval/homes.mjs';

describe('the pre-push hook', () => {
  // On Windows git reads a shell that a signal ended as exit 0, so the push went on.
  it.each(['$$', '$PPID'])('stops the push when a signal reaches %s during the check', (target) => {
    const dir = mkdtempSync(join(tmpdir(), 'prepush-signal-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: '1' };
      const path = env.PATH ?? env.Path ?? '';
      delete env.Path;
      env.PATH = `${dir}${delimiter}${path}`;
      writeFileSync(join(dir, 'node'), `#!/bin/sh\nkill -TERM ${target}\n`, { mode: 0o755 });
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });
      const [bare, work] = [join(dir, 'bare.git'), join(dir, 'work')];
      git(dir, 'init', '-q', '--bare', bare);
      git(dir, 'init', '-q', work);
      git(work, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'x');
      const hook = readFileSync(new URL('../../scripts/git-hooks/pre-push', import.meta.url), 'utf8');
      writeFileSync(join(work, '.git', 'hooks', 'pre-push'), hook.replace(/\r\n/g, '\n'), { mode: 0o755 });

      const pushed = git(work, 'push', bare, 'HEAD:refs/heads/main');

      expect(pushed.status).not.toBe(0);
      expect(git(bare, 'rev-parse', '-q', '--verify', 'main').status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it('fails a step that runs over its time, so the push stops', async () => {
    const bash = process.platform === 'win32' ? gitBash(process.env, ['CLAUDE_CODE_GIT_BASH_PATH']) : 'bash';

    const done = await runStep({ name: 'slow', run: 'sleep 2' }, { env: process.env, bash, timeoutMs: 100 });

    expect(done.ok).toBe(false);
    expect(done.output).toContain('ran over 0.1 s');
  });
});
