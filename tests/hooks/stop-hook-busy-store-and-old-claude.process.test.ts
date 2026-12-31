// A locked store fails neither the stop hook nor the prompt, and a Claude Code too old for the
// StopFailure event gets a settings file it can read.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getHippoDbPath } from '../../src/db/index.js';
import { resolveJsonHookPaths } from '../../src/surface/hooks-install/json-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, noClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeStore } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { holdStoreWriteLock, releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { sqliteStore } from '../_helpers/test-session.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

const LEFT_OUT = 'Left out the hook that sees a stop at a limit: Claude Code 2.1.77';

let holder: ChildProcess | null = null;
let home: FakeHomeHandle | null = null;

beforeEach(() => {
  for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
});

afterEach(async () => {
  await releaseStoreWriteLock(holder);
  holder = null;
  home?.cleanup();
  home = null;
});

describe('the stop hook on a locked store', () => {
  it('exits 0 and makes no mark, and a prompt still gets its memories', async () => {
    const { base, root } = makeStore('stop-busy');
    vi.stubEnv('HIPPO_HOME', join(base, 'no-global'));
    writeEntry(root, createMemory('The made-up release note lives in the Alder drawer', { pinned: true }));
    const fire = (session: string) =>
      runCliAs(['stop-failure'], {
        cwd: base,
        input: JSON.stringify({ session_id: session, cwd: base, error: 'rate_limit' }),
      });
    await fire('win-alder');
    holder = await holdStoreWriteLock(getHippoDbPath(root));

    const stopped = await fire('win-birch');
    const sent = { session_id: 'win-alder', cwd: base, hook_event_name: 'UserPromptSubmit', prompt: 'go on' };
    const prompt = await runCliAs(['context', '--pinned-only', '--format', 'additional-context'], {
      cwd: base,
      input: JSON.stringify(sent),
    });
    await releaseStoreWriteLock(holder);

    expect([stopped.status, stopped.stdout]).toEqual([0, '']);
    expect(stopped.stderr).toContain('stop-failure: no mark');
    expect(prompt.status).toBe(0);
    expect(prompt.stdout).toContain('Alder drawer');
    const marks = await sqliteStore(root).sessions.listStopped!('default');
    expect(marks.map((mark) => mark.sessionId)).toEqual(['win-alder']);
  });
});

/** A fake home whose `claude` answers as `answer` says, or with no `claude` for null. */
function claudeThat(answer: FakeAnswer | null): string {
  home = withFakeHome('hippo-old-claude-');
  if (answer === null) noClaudeOnPath();
  else {
    fakeClaudeOnPath(home.home);
    fakeClaudeAnswers(home.home, answer);
  }
  return home.home;
}

const install = (cwd: string) => runCliAs(['hook', 'install', 'claude-code'], { cwd });
const stopFailureHook = () =>
  JSON.parse(readFileSync(resolveJsonHookPaths('claude-code').settings, 'utf8')).hooks.StopFailure;

describe('the StopFailure hook and the Claude Code on PATH', () => {
  it.each([
    ['Claude Code 2.1.77', { stdout: '2.1.77 (Claude Code)\n' }, false],
    ['Claude Code 2.1.78', { stdout: '2.1.78 (Claude Code)\n' }, true],
    ['a claude that fails', { exit: 1 }, true],
    ['no claude', null, true],
  ])('is added or left out for %s', async (_which, answer, adds) => {
    const run = await install(claudeThat(answer));

    expect(run.status).toBe(0);
    expect(stopFailureHook() !== undefined).toBe(adds);
    expect(run.stdout.includes(LEFT_OUT)).toBe(!adds);
  });

  it('is added by the next install once Claude Code is updated', async () => {
    const dir = claudeThat({ stdout: '2.1.77 (Claude Code)\n' });
    await install(dir);
    fakeClaudeAnswers(dir, { stdout: '2.1.78 (Claude Code)\n' });

    await install(dir);

    expect(stopFailureHook()).toBeDefined();
  });
});
