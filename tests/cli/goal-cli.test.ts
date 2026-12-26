// `hippo goal push|list|complete|suspend|resume` and its flag errors, run in process through runCli on a real
// store with an isolated HIPPO_HOME, so dev memories don't leak in.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { makeEnv, type TestEnv } from '../_helpers/cli-env.js';
import { runInProcess, type InProcessResult } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const savedCwd = process.cwd();
let env: TestEnv;

beforeEach(() => {
  env = makeEnv('b3-goalcli');
  vi.stubEnv('HIPPO_HOME', env.globalRoot);
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SESSION_ID', 's-cli-1');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  // The CLI looks for the store in `.hippo` under the working directory.
  process.chdir(env.cwd);
});

afterEach(() => {
  process.chdir(savedCwd);
  removeDir(env.cwd);
});

const goal = (...args: string[]): Promise<InProcessResult> =>
  runInProcess(() => runCli(['node', 'hippo', 'goal', ...args]));

/** Stdout of a goal verb that must succeed. */
async function ok(...args: string[]): Promise<string> {
  const res = await goal(...args);
  expect(res.status, res.stderr).toBe(0);
  return res.stdout;
}

function goalId(output: string): string {
  const id = /g_[a-f0-9]+/.exec(output)?.[0];
  if (id === undefined) throw new Error(`no goal id in CLI output: ${output}`);
  return id;
}

describe('hippo goal CLI', () => {
  it('push then list shows the active goal', async () => {
    expect(await ok('push', 'review-auth', '--policy', 'error-prioritized')).toMatch(/^g_[a-f0-9]+/);
    const list = await ok('list');
    expect(list).toContain('review-auth');
    expect(list).toContain('active');
  });

  it('complete --outcome closes the goal', async () => {
    const id = goalId(await ok('push', 'task-x'));
    await ok('complete', id, '--outcome', '0.9');
    const list = await ok('list', '--all');
    expect(list).toContain('completed');
    expect(list).toContain('0.9');
  });

  it('suspend then resume cycles status', async () => {
    const id = goalId(await ok('push', 'pause-test'));
    await ok('suspend', id);
    expect(await ok('list')).not.toContain('pause-test');
    await ok('resume', id);
    expect(await ok('list')).toContain('pause-test');
  });

  it('complete, suspend and resume fail when no goal moved, and read --tenant-id', async () => {
    for (const verb of ['complete', 'suspend', 'resume']) {
      const res = await goal(verb, 'g_0000');
      expect(res.status, verb).toBe(1);
      expect(res.stdout).not.toContain('ok');
      expect(res.stderr).toMatch(/^No (open|active|suspended) goal g_0000 in tenant "default"\. Nothing was changed\./);
    }
    const id = goalId(await ok('push', 'other-tenant', '--tenant-id', 'acme'));
    expect((await goal('complete', id)).status).toBe(1);
    await ok('suspend', id, '--tenant-id', 'acme');
    expect((await goal('suspend', id, '--tenant-id', 'acme')).status).toBe(1);
    await ok('resume', id, '--tenant-id', 'acme');
    await ok('complete', id, '--tenant-id', 'acme');
    expect((await goal('complete', id, '--tenant-id', 'acme')).status).toBe(1);
  });

  it('says to run hippo init in a folder with no store, and makes none', async () => {
    const empty = makeRoot('goal-no-store', { init: false });
    process.chdir(empty);
    const res = await goal('list');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('hippo init');
    expect(existsSync(join(empty, '.hippo'))).toBe(false);
  });

  it('--level 5 fails CLI bound check with helpful error', async () => {
    const res = await goal('push', 'some-name', '--level', '5', '--session-id', 's1');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('integer in [0, 2]');
  });

  it('bare --outcome (no value) errors out instead of silently no-op', async () => {
    const res = await goal('complete', 'g_fake', '--outcome', '--session-id', 's1');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('requires a value');
  });
});
