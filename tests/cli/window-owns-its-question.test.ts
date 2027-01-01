// A window closes only its own question and cannot ask under another window's id; the audit log names
// the window of each board write and never holds the words of a question.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';

const OLD_WINDOW = '0f9a1c2e-4b5d-4e6f-8a7b-9c0d1e2f3a4b';
const NO_FLAGS: string[] = [];

let cwd = '';
let store = '';

beforeEach(() => {
  ({ base: cwd, root: store } = makeStore('window-own'));
  for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
  vi.stubEnv('HIPPO_HOME', store);
});

/** `hippo <args>` as the window `window` would run it; '' is a plain terminal. */
function inWindow(window: string, ...args: string[]) {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', window);
  return runCliAs(args, { cwd });
}

const ASK = 'ask create --global --kind choice --option Yes --option No --pick Yes'.split(' ');
const QUESTION = ASK.concat('--question', 'Made-up question?');
const ask = (window: string, typed: string, name = 'Alder') =>
  inWindow(window, ...QUESTION, '--session', typed, '--session-name', name);
const askedId = async (window: string, typed: string): Promise<number> =>
  Number(/Created ask (\d+)/.exec((await ask(window, typed)).stdout)?.[1]);
const close = (window: string, id: number, ...extra: string[]) =>
  inWindow(window, 'ask', 'close', String(id), '--global', ...extra);
const asks = () => sqliteStore(store).asks.listOpen('default', { all: true, limit: 10 });
const statuses = async () => (await asks()).map((a) => a.status);
const boardLog = () => onHandle(store, (db) => auditRowsOn(db)).filter((row) => row.op.startsWith('card_'));

describe('a question and its window', () => {
  it('refuses a close by another window and names the owner', async () => {
    const id = await askedId('win-alder', 'win-alder');

    const refused = await close('win-birch', id);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      `Question ${id} belongs to the window "Alder" (session win-alder), so it stays open.`,
    );
    expect(refused.stderr).toContain(`run: hippo ask close ${id} --global --any-window`);
    expect(await statuses()).toEqual(['open']);
    expect(boardLog().map((row) => row.op)).toEqual(['card_ask_create']);
  });

  it.each([
    ['its owner', 'win-alder', NO_FLAGS, { window: 'win-alder' }],
    ['a plain terminal', '', NO_FLAGS, {}],
    ['another window with --any-window', 'win-birch', ['--any-window'], { window: 'win-birch', anyWindow: true }],
  ])('closes for %s, and the log says which', async (_who, window, extra, named) => {
    const id = await askedId('win-alder', 'win-alder');

    const closed = await close(window, id, ...extra);

    expect(closed.stdout).toBe(`Closed ask ${id}\n`);
    expect(boardLog().at(-1)?.metadata).toEqual({ kind: 'choice', ...named });
  });

  it('lets a window close the question it asked under free text, and no other window', async () => {
    const id = await askedId('win-cedar', 'demo-1');

    expect((await close('win-birch', id)).status).toBe(1);
    expect(await statuses()).toEqual(['open']);
    expect((await close('win-cedar', id)).status).toBe(0);
    expect(await statuses()).toEqual(['closed']);
  });

  const madeACard = () => inWindow('win-alder', 'card', 'create', '--global', '--title', 'Made-up card');
  const askedAQuestion = () => ask('win-alder', 'win-alder');
  // The port call with no caller writes the row an earlier release wrote: no log line.
  const askedBeforeTheLog = () =>
    sqliteStore(store).asks.create('default', {
      kind: 'text',
      question: 'Made-up question?',
      sessionId: OLD_WINDOW,
      sessionName: 'Alder',
    });

  it.each([
    ['a card it made', 'win-alder', madeACard],
    ['a question it asked', 'win-alder', askedAQuestion],
    ['a question from before the log', OLD_WINDOW, askedBeforeTheLog],
  ])('refuses a question under the id of a window known from %s', async (_from, owner, known) => {
    await known();
    const before = { asks: (await asks()).length, lines: boardLog().length };

    const refused = await ask('win-birch', owner, 'Birch');

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      `The session id ${owner} belongs to another window on this board. Use the id of this window: --session win-birch`,
    );
    expect({ asks: (await asks()).length, lines: boardLog().length }).toEqual(before);
  });

  it('ignores the windows of another company', async () => {
    vi.stubEnv('HIPPO_TENANT', 'tenant-b');
    expect((await ask('win-alder', 'win-alder')).status).toBe(0);
    vi.stubEnv('HIPPO_TENANT', '');

    expect((await ask('win-birch', 'win-alder')).status).toBe(0);
  });

  it('logs create, close, card create and card claim with the window and without the words', async () => {
    const id = await askedId('win-alder', 'demo-1');
    await close('win-alder', id);
    const card = /card_[0-9a-f]+/.exec((await madeACard()).stdout)?.[0] ?? '';
    const claim = () => inWindow('win-alder', 'card', 'claim', card, '--global', '--runtime', 'made-up');

    expect((await claim()).status).toBe(0);
    // The claim that loses writes no line.
    expect((await claim()).status).toBe(1);

    const named = { window: 'win-alder' };
    expect(boardLog().map((row) => [row.op, row.actor, row.targetId, row.metadata])).toEqual([
      ['card_ask_create', 'cli', String(id), { ...named, kind: 'choice' }],
      ['card_ask_close', 'cli', String(id), { ...named, kind: 'choice' }],
      ['card_create', 'cli', card, named],
      ['card_claim', 'cli', card, named],
    ]);
    expect(JSON.stringify(boardLog())).not.toContain('Made-up');
    expect((await inWindow('', 'audit', 'list', '--global', '--op', 'card_claim')).stdout).toContain('win-alder');
  });
});
