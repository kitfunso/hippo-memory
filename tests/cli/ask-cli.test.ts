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
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { onHandle } from '../_helpers/test-session.js';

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

  it('prints one line for each ask, whatever breaks its texts hold and whichever hippo stored it', async () => {
    const breaks = ['\n', '\r\n', '\t', '\u2028', '\u2029', '\u0085', '\v', '\n2\topen\tgpu\tMaster\tForged?'];
    const text = map(arr(pick(['Go', 'now', ' ', ...breaks]), 1, 6), (parts) => `Q${parts.join('')}q`);
    let asks = 0;
    await forAll(6, 40, both(text, both(text, text)), async ([question, [name, older]]) => {
      const typed: CliFlags = { kind: 'text', question, session: 's', 'session-name': name.slice(0, 40) };
      expect((await ask(['create'], typed)).status).toBe(0);
      asks++;
      const listed = async () => (await ask(['list'])).stdout;
      const rows = (stdout: string) => stdout.split(/[\n\r\v\u0085\u2028\u2029]/).slice(0, -1);
      const ids = (stdout: string) => rows(stdout).map((row) => Number(row.split('\t')[0]));
      const all = Array.from({ length: asks }, (_, i) => i + 1);
      const now = await listed();
      expect(ids(now)).toEqual(all);
      expect(rows(now).every((row) => row.split('\t').length === 5)).toBe(true);
      // The row as hippo 3.40 stored it: it took out these three and kept the other breaks.
      const kept = older.replace(/[\r\v\u0085]/g, '');
      onHandle(local, (db) => db.prepare('UPDATE agent_asks SET question = ? WHERE id = ?').run(kept, asks));
      expect(ids(await listed())).toEqual(all);
    });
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
