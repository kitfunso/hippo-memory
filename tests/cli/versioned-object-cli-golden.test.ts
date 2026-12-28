// Pins stdout, stderr and exit code of every brief, note, policy, process and skill verb, run through runCli on a
// real store, so one shared handler set cannot change a byte unseen. Memory ids and timestamps are masked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess, type InProcessResult } from '../_helpers/run-in-process.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

interface KindRow {
  readonly cmd: string;
  readonly create: readonly string[];
  readonly bare: readonly string[];
  readonly body: readonly string[];
  readonly bodyless: readonly string[];
}

const KINDS: readonly KindRow[] = [
  {
    cmd: 'brief',
    create: ['new', 'acme/web', '--summary', 'Storefront app'],
    bare: ['acme/api', '--summary', 'Orders service'],
    body: ['--summary', 'Storefront and admin app'],
    bodyless: ['new', 'acme/ops'],
  },
  {
    cmd: 'note',
    create: ['new', 'Acme Ltd', '--text', 'Prefers email'],
    bare: ['Globex', '--text', 'Pays monthly'],
    body: ['--text', 'Prefers a call'],
    bodyless: ['new', 'Initech'],
  },
  {
    cmd: 'policy',
    create: [
      'new',
      'Retention',
      '--text',
      'Delete logs after 90 days',
      '--from',
      '2026-01-01T00:00:00.000Z',
      '--to',
      '2027-01-01T00:00:00.000Z',
    ],
    bare: ['Access', '--text', 'Two reviewers'],
    body: ['--text', 'Delete logs after 30 days', '--from', '2026-02-01T00:00:00.000Z'],
    bodyless: ['new', 'Backups'],
  },
  {
    cmd: 'process',
    create: ['new', 'Release', '--step', 'run the tests', '--step', 'publish', '--description', 'ship it'],
    bare: ['Deploy', '--step', 'push'],
    body: ['--step', 'sign the build', '--description', 'signed'],
    bodyless: ['new', 'Onboard'],
  },
  {
    cmd: 'skill',
    create: ['new', 'Review', '--instructions', 'Check the down path', '--trigger', 'on PR'],
    bare: ['Triage', '--instructions', 'Sort by impact'],
    body: ['--instructions', 'Check both paths', '--trigger', 'on merge'],
    bodyless: ['new', 'Plan'],
  },
];

const mask = (text: string): string =>
  text.replace(/\b[a-z]{3}_[0-9a-f]{12}\b/g, '<mem>').replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<ts>');

const savedCwd = process.cwd();
let root = '';

beforeEach(() => {
  root = makeRoot('versioned-cli');
  // The CLI looks for the store in `.hippo` under the working directory.
  initTestStore(join(root, '.hippo'));
  vi.stubEnv('HIPPO_HOME', join(root, 'global'));
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_TENANT', '');
  process.chdir(root);
});

afterEach(() => {
  process.chdir(savedCwd);
});

const hippo = (...args: string[]): Promise<InProcessResult> => runInProcess(() => runCli(['node', 'hippo', ...args]));

describe('versioned object CLI verbs', () => {
  it.each([
    ['skill', ['--instructions', 'x'], '--trigger', 'on PR'],
    ['policy', ['--text', 'x'], '--to', '2099-01-01'],
    ['process', ['--step', 'x'], '--description', 'how we ship'],
  ])('hippo %s supersede names the optional field the new version lacks', async (cmd, body, flag, value) => {
    vi.stubEnv('TZ', 'UTC');
    await hippo(cmd, 'new', 'One', ...body, flag, value);
    expect((await hippo(cmd, 'supersede', '1', ...body)).stdout).toContain(`#2 has no ${flag}; #1 had "${value}`);
    await hippo(cmd, 'supersede', '2', ...body, flag, value);
    expect((await hippo(cmd, 'supersede', '3', ...body, flag, value)).stdout).not.toContain('has no');
  });

  it('reads a plain day of a policy as the day of the person who types it', async () => {
    const policies = async (day: string) => (await hippo('policy', 'asof', day)).stdout;
    // The evening of the 24th in New York.
    vi.stubEnv('TZ', 'America/New_York');
    vi.stubEnv('HIPPO_FAKE_NOW', '2026-12-25T01:00:00.000Z');
    await hippo('policy', 'new', 'Freeze', '--text', 'no deploys');
    expect(await policies('2026-12-24')).toContain('Freeze');
    expect(await policies('2026-12-23')).toBe('No active policies in force at 2026-12-23.\n');
    expect((await hippo('policy', 'new', 'One day', '--text', 'read only', '--to', '2026-12-25')).status).toBe(0);
    expect(await policies('2026-12-24')).toContain('One day');
    expect(await policies('2026-12-25')).not.toContain('One day');

    // The early morning of the 25th in Tokyo.
    vi.stubEnv('TZ', 'Asia/Tokyo');
    vi.stubEnv('HIPPO_FAKE_NOW', '2026-12-24T20:00:00.000Z');
    await hippo('policy', 'new', 'Early', '--text', 'two reviewers', '--from', '2026-12-25');
    expect(await policies('2026-12-25T05:00:00+09:00')).toContain('Early');
    expect(await policies('2026-12-24')).not.toContain('Early');
    expect((await hippo('policy', 'new', 'Bad', '--text', 'x', '--from', 'soon')).stderr).toContain('"soon"');
  });

  it('refuses 30 February in each date a policy takes, by name, and saves nothing', async () => {
    const add = ['new', 'Freeze', '--text', 'no deploys'];
    const asked: ReadonlyArray<readonly [string, ...string[]]> = [
      ['the date', 'asof', '2026-02-30'],
      ['--from value', ...add, '--from', '2026-02-30'],
      ['--to value', ...add, '--to', '2026-02-30'],
    ];
    for (const [what, ...args] of asked) {
      const { status, stderr } = await hippo('policy', ...args);
      expect(stderr).toContain(`Error: ${what} "2026-02-30" is not a valid ISO date`);
      expect(status).toBe(1);
    }
    expect((await hippo('policy', 'list')).stdout).not.toContain('Freeze');
  });

  it('names the shared copy that went, and how to share the new version when there is one', async () => {
    const shareLast = async (stdout: string): Promise<string> => {
      const [memory] = /\bsem_\w+/.exec(stdout)!;
      return /\bg_\w+/.exec((await hippo('share', memory, '--force')).stdout)![0];
    };
    const removed = (id: string) => `  Also removed shared copy in the global store ${id}\n`;
    const replaced = (id: string, stdout: string) =>
      `${removed(id)}  To share the new version: hippo share ${/\bsem_\w+/.exec(stdout)![0]}\n`;
    const old = await shareLast((await hippo('policy', 'new', 'One', '--text', 'deploy on friday')).stdout);
    const next = await hippo('policy', 'supersede', '1', '--text', 'deploy on tuesday');
    expect(next.stdout).toContain(replaced(old, next.stdout));
    const current = await shareLast(next.stdout);
    expect((await hippo('policy', 'close', '2')).stdout).toBe(`Policy #2 closed.\n${removed(current)}`);

    const brief = await shareLast((await hippo('brief', 'refresh', 'web')).stdout);
    const refreshed = await hippo('brief', 'refresh', 'web');
    expect(refreshed.stdout).toContain(replaced(brief, refreshed.stdout));
    expect((await hippo('brief', 'refresh', 'web')).stdout).not.toContain('To share');

    const decided = await hippo('decide', 'Deploy with Jenkins');
    const decision = await shareLast(decided.stdout);
    const [memory] = /\bsem_\w+/.exec(decided.stdout)!;
    const later = await hippo('decide', 'Deploy with Actions', '--supersedes', memory);
    expect(later.stdout).toContain(replaced(decision, later.stdout));
  });

  it.each(KINDS)('hippo $cmd: every subcommand prints the same bytes and exit code', async (k) => {
    const transcript: string[] = [];
    const step = async (...args: string[]): Promise<void> => {
      const r = await hippo(k.cmd, ...args);
      transcript.push(
        `$ ${k.cmd} ${args.join(' ')} -> ${r.status}\n--- stdout\n${mask(r.stdout)}--- stderr\n${mask(r.stderr)}`,
      );
    };
    await step('list');
    await step('new');
    await step(...k.create);
    await step(...k.bare);
    await step('supersede');
    await step('supersede', '1');
    await step('supersede', '9999', ...k.body);
    await step('supersede', '1', ...k.body, '--change', 'tightened');
    await step('supersede', '1', ...k.body);
    await step('list');
    await step('list', '--status', 'superseded');
    await step('get', '3');
    await step('get', '9999');
    await step('close', '3');
    await step(...k.bodyless);
    expect(transcript.join('\n')).toMatchSnapshot();
  });
});
