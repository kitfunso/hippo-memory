import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry } = sessionPerTest();

const savedCwd = process.cwd();
let home = '';

async function hippo(...args: string[]): Promise<string> {
  const res = await runInProcess(() => runCli(['node', 'hippo', ...args]));
  expect(res.status, res.stderr).toBe(0);
  return res.stdout;
}

beforeEach(() => {
  home = makeRoot('audit-cli', { init: false });
  vi.stubEnv('HIPPO_TENANT', '');
  process.chdir(home);
});

afterEach(() => {
  process.chdir(savedCwd);
});

describe('hippo audit list', () => {
  it('lists events after remember + recall', async () => {
    vi.stubEnv('HIPPO_HOME', home);
    await hippo('init');
    await hippo('init', '--global');
    await hippo('remember', 'audit-list-canary distinguishing token', '--global');
    await hippo('recall', 'audit-list-canary');

    const events = JSON.parse(await hippo('audit', 'list', '--json', '--global'));
    const ops = events.map((e: { op: string }) => e.op);
    expect(ops).toContain('remember');
    expect(ops).toContain('recall');
  });

  it('reads --since in words or with a time zone as the instant it names', async () => {
    vi.stubEnv('HIPPO_HOME', home);
    await hippo('init', '--global');
    await hippo('remember', 'audit-since-canary', '--global');
    const ops = async (since: string) =>
      JSON.parse(await hippo('audit', 'list', '--json', '--global', '--since', since)).map((e: { op: string }) => e.op);
    // An hour ago, as a clock ten hours ahead of UTC writes it.
    const ahead = new Date(Date.now() + 9 * 3_600_000).toISOString().replace('Z', '+10:00');

    for (const since of ['Jan 1 2020', ahead]) expect(await ops(since), since).toContain('remember');
    expect(await ops('Jan 1 2999')).toEqual([]);
  });

  it('gives the events of this morning for --since <today> east of UTC', async () => {
    vi.stubEnv('HIPPO_HOME', home);
    vi.stubEnv('TZ', 'Pacific/Auckland');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T20:00:00Z') });
    try {
      await hippo('init', '--global');
      await hippo('remember', 'the bridge opens at noon', '--global');
      const count = async (since: string) =>
        JSON.parse(await hippo('audit', 'list', '--json', '--global', '--since', since)).length;
      expect(await count('2026-12-24')).toBeGreaterThan(0);
      expect(await count('2026-12-25')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the 10000 ceiling and refuses a limit that is not a whole number', async () => {
    vi.stubEnv('HIPPO_HOME', home);
    await hippo('init', '--global');
    const list = (limit: string) =>
      runInProcess(() => runCli(['node', 'hippo', 'audit', 'list', '--json', '--global', '--limit', limit]));

    for (const ok of ['5000', '10000']) expect((await list(ok)).status, ok).toBe(0);
    const over = await list('10001');
    expect(over.status).not.toBe(0);
    expect(over.stderr).toContain('--limit must be between 1 and 10000 (got 10001)');
    for (const bad of ['1e3', '12.5']) {
      const res = await list(bad);
      expect(res.status, bad).not.toBe(0);
      expect(res.stderr).toContain(`Invalid --limit: "${bad}"`);
    }
  });
});

describe('hippo audit --fix --dry-run', () => {
  it('reports what it would remove and deletes nothing', async () => {
    vi.stubEnv('HIPPO_HOME', join(home, 'global'));
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    await hippo('init', '--no-hooks', '--no-schedule', '--no-learn');
    const junk = createMemory('tiny note', { source: 'capture', confidence: 'observed' });
    writeEntry(join(process.cwd(), '.hippo'), junk);
    expect(await hippo('audit', '--fix', '--dry-run')).toContain('Would remove 1 error-severity');
    expect(await hippo('audit')).toContain('tiny note');
  });

  it('works on the store and the tenant that the flags name, in every form', async () => {
    const globalHome = join(home, 'global');
    vi.stubEnv('HIPPO_HOME', globalHome);
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    await hippo('init', '--no-hooks', '--no-schedule', '--no-learn');
    await hippo('init', '--global', '--no-hooks', '--no-schedule', '--no-learn');
    writeEntry(join(process.cwd(), '.hippo'), createMemory('project', { source: 'capture', confidence: 'observed' }));
    writeEntry(globalHome, createMemory('global', { source: 'capture', confidence: 'observed' }));

    expect(await hippo('audit', '--fix', '--global')).toContain(
      'Removed 1 error-severity memories in the global store.',
    );
    expect(await hippo('audit')).toContain('"project"');
    expect(await hippo('audit', '--global')).toContain('All 0 memories');
    expect(await hippo('audit', 'prune', '--older-than', '1d', '--global')).toContain('in the global store with ts <');
    expect(await hippo('audit', '--tenant', 'acme')).toContain('All 0 memories');
    expect(await hippo('audit', 'list', '--tenant', 'acme')).toContain('No audit events.');
    const json = await runInProcess(() => runCli(['node', 'hippo', 'audit', '--json']));
    expect(json.status).toBe(1);
    expect(json.stderr).toContain('--json is for hippo audit list, prune and repair.');
  });
});
