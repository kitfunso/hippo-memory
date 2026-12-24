import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkSteps, leftToCi, needsChecks, runStep } from '../../scripts/ci/pre-push.mjs';
import { initRepo } from '../../scripts/defects/replay.mjs';
import { gitBash } from '../../scripts/token-eval/homes.mjs';

const jobWith = (...steps: string[]): string =>
  ['jobs:', '  checks:', '    steps:', ...steps.map((step) => step.replace(/^/gm, '      '))].join('\n');

// Built apart so the expression text never sits in one string literal.
const EXPR = ['$', '{{ github.sha }}'].join('');

const SKIPPED = jobWith('- run: npm ci', '- name: Audit\n  run: npm run audit:security');
const EXPRESSION = jobWith(`- run: echo ${EXPR}`, `- run: node a.mjs\n  env:\n    SHA: ${EXPR}`);
const SHELL = jobWith('- run: echo a\n  shell: bash', '- run: echo b\n  working-directory: website');
const OTHER_IF = jobWith('- run: echo a\n  if: success()', "- run: echo b\n  if: runner.os == 'Linux'");
const HEAD_PARENT = jobWith('- run: git show HEAD^1:package.json', '- run: git diff HEAD~1 --stat');
const ALWAYS = jobWith('- name: Floors\n  if: always()\n  env:\n    A: "1"\n  run: node scripts/checks/floors.mjs');
const ALWAYS_STEP = { name: 'Floors', run: 'node scripts/checks/floors.mjs', env: { A: '1' } };

describe('checkSteps', () => {
  it.each([
    ['drops the two skipped steps', SKIPPED, []],
    ['drops a step with an expression', EXPRESSION, []],
    ['drops a step with shell or working-directory', SHELL, []],
    ['drops if: success() and if: runner.os', OTHER_IF, []],
    ['drops steps that read HEAD^1 or HEAD~1', HEAD_PARENT, []],
    ['keeps env and if: always()', ALWAYS, [ALWAYS_STEP]],
  ])('%s', (_, yaml, want) => {
    expect(checkSteps(yaml, parse).slice(0, -1)).toEqual(want);
  });

  it('ends with the build and type check entry', () => {
    expect(checkSteps(ALWAYS, parse).at(-1)).toEqual({
      name: 'Build and types',
      run: 'npm run build:dist && npm run typecheck:tests && npm run check:dts',
    });
  });

  it('finds steps in the real ci.yml, so a renamed checks job cannot skip them all', () => {
    const yaml = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    expect(checkSteps(yaml, parse).length).toBeGreaterThan(1);
  });

  it('names every step it leaves to CI except npm ci', () => {
    const yaml = jobWith('- run: npm ci', '- name: Audit\n  run: npm run audit:security', '- run: git show HEAD^1:a');
    expect(leftToCi(yaml, parse)).toEqual(['Audit', 'git show HEAD^1:a']);
  });
});

describe('gitBash', () => {
  it.runIf(process.platform === 'win32')(
    'finds Git bash when the first git.exe is libexec/git-core, as in a hook',
    () => {
      const git = mkdtempSync(join(tmpdir(), 'prepush-git-'));
      try {
        const core = join(git, 'mingw64', 'libexec', 'git-core');
        mkdirSync(core, { recursive: true });
        mkdirSync(join(git, 'bin'));
        writeFileSync(join(core, 'git.exe'), '');
        writeFileSync(join(git, 'bin', 'bash.exe'), '');
        expect(gitBash({ PATH: core, PATHEXT: '.EXE' }, [])).toBe(join(git, 'bin', 'bash.exe'));
      } finally {
        rmSync(git, { recursive: true, force: true });
      }
    },
  );
});

describe('needsChecks', () => {
  const ZERO = '0'.repeat(40);
  const SHA = 'a'.repeat(40);
  const branch = `refs/heads/fix ${SHA} refs/heads/fix ${ZERO}`;
  const tag = `refs/tags/v1 ${SHA} refs/tags/v1 ${ZERO}`;
  const gone = `(delete) ${ZERO} refs/heads/old ${SHA}`;

  it.each([
    ['skips when every line is a delete', `${gone}\n`, false],
    ['skips a tags-only push', `${tag}\n`, false],
    ['skips a delete and a tag together', `${gone}\n${tag}\n`, false],
    ['runs on a branch line', `${branch}\n`, true],
    ['runs on a branch line beside a tag', `${tag}\n${branch}\n`, true],
    ['runs on empty input, a hand run', '', true],
  ])('%s', (_, stdin, want) => {
    expect(needsChecks(stdin)).toBe(want);
  });
});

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

describe('initRepo', () => {
  const locked = { ok: false, tail: 'error: could not write config file .git/config: Permission denied' };
  const made = { ok: true, tail: '' };
  const broken = { ok: false, tail: 'fatal: not a directory' };

  it.each([
    ['tries again while the file is locked', [locked, locked, made], 3, true],
    ['gives up after 3 more tries', [locked, locked, locked, locked, made], 4, false],
    ['tries another failure one time', [broken, made], 1, false],
  ])('%s', (_name, answers, calls, ok) => {
    let count = 0;

    const done = initRepo('dest', () => answers[count++]);

    expect([count, done.ok]).toEqual([calls, ok]);
  });
});
