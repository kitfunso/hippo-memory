// `hippo ask create` and `hippo ask list`: an agent files a question and reads it back; nothing in the verb answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleAsk } from '../../src/surface/cli/ask.js';
import type { CliFlags } from '../../src/surface/cli/flag-values.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { runInProcess } from '../_helpers/run-in-process.js';

let root = '';
let local = '';

beforeEach(() => {
  root = makeRoot('ask-cli', { init: false });
  vi.stubEnv('HIPPO_HOME', join(root, 'global'));
  vi.stubEnv('HIPPO_TENANT', '');
  local = join(root, 'local');
  initTestStore(local);
});

afterEach(() => {
  removeDir(root);
});

const ask = (args: string[], flags: CliFlags = {}, hippoRoot = local) =>
  runInProcess(() => handleAsk({ hippoRoot, tenantId: 'default', args, flags }));
const CHOICE: CliFlags = {
  kind: 'choice',
  question: 'Publish hippo 3.24.2 to npm?',
  session: 'sess-1',
  'session-name': 'hippo-enterprise',
  option: ['Publish', 'Hold'],
  pick: 'Publish',
};

const without = (key: string): CliFlags => Object.fromEntries(Object.entries(CHOICE).filter(([k]) => k !== key));

describe('hippo ask', () => {
  it('files an ask, lists it with its window filter, and prints the same ask as JSON', async () => {
    const created = await ask(['create'], { ...CHOICE, json: true });
    const filed = JSON.parse(created.stdout);
    expect([created.status, filed]).toEqual([
      0,
      expect.objectContaining({ id: 1, kind: 'choice', options: ['Publish', 'Hold'], pick: 'Publish', status: 'open' }),
    ]);
    await ask(['create'], { ...CHOICE, session: 'sess-2', 'session-name': 'suiren', question: 'Start the job?' });

    expect((await ask(['list'])).stdout).toBe(
      '1\topen\tchoice\thippo-enterprise\tPublish hippo 3.24.2 to npm?\n2\topen\tchoice\tsuiren\tStart the job?\n',
    );
    expect((await ask(['list'], { session: 'sess-2' })).stdout).toBe('2\topen\tchoice\tsuiren\tStart the job?\n');
    expect(JSON.parse((await ask(['list'], { json: true })).stdout).asks).toEqual([
      filed,
      expect.objectContaining({ id: 2 }),
    ]);
    expect((await ask(['list'], { session: 'nobody' })).stdout).toBe('No open asks.\n');
  });

  it.each([
    ['no kind', without('kind'), 'Usage: hippo ask create'],
    ['a choice with no pick', without('pick'), 'a choice ask needs a pick'],
    ['a pick that is no option', { ...CHOICE, pick: 'Maybe' }, 'a choice ask needs a pick'],
    ['a card that does not exist', { ...CHOICE, card: 'card_nope' }, 'unknown card id: card_nope'],
  ])('refuses %s with exit 1 and files nothing', async (_name, flags, message) => {
    const refused = await ask(['create'], flags);
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining(message)]);
    expect((await ask(['list'])).stdout).toBe('No open asks.\n');
  });

  it('lists the closed ask too with --all, which the lane and the plain list leave out', async () => {
    await ask(['create'], CHOICE);
    await ask(['create'], { ...CHOICE, question: 'Start the job?' });
    await ask(['close', '1']);
    expect((await ask(['list'])).stdout).toBe('2\topen\tchoice\thippo-enterprise\tStart the job?\n');
    const all = JSON.parse((await ask(['list'], { all: true, json: true })).stdout).asks;
    expect(all.map((a: { id: number; status: string }) => [a.id, a.status])).toEqual([
      [1, 'closed'],
      [2, 'open'],
    ]);
  });

  it('has no subcommand that answers, and --global files on the global board from a folder with no store', async () => {
    const unknown = await ask(['answer', '1'], { option: 'Hold' });
    expect([unknown.status, unknown.stderr]).toEqual([1, expect.stringContaining('Usage: hippo ask create')]);

    initTestStore(join(root, 'global'));
    const elsewhere = join(root, 'elsewhere');
    expect((await ask(['create'], { ...CHOICE, global: true }, elsewhere)).status).toBe(0);
    expect((await ask(['list'], { global: true }, elsewhere)).stdout).toContain('hippo-enterprise');
    expect((await ask(['list'])).stdout).toBe('No open asks.\n');
  });

  it('runs from the command table, where a repeated --option is a list of labels', async () => {
    initTestStore(join(root, 'global'));
    const argv = ['ask', 'create', '--global', '--json', '--kind', 'choice', '--question', 'Go?'];
    const flags = ['--session', 's', '--session-name', 'w', '--option', 'Yes', '--option', 'No', '--pick', 'No'];
    const created = await runCliAs([...argv, ...flags], { cwd: root });
    expect([created.status, JSON.parse(created.stdout)]).toEqual([
      0,
      expect.objectContaining({ options: ['Yes', 'No'], pick: 'No' }),
    ]);
  });
});
