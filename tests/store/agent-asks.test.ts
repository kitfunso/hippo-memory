// The Asks group: an agent's question to Keith lives in its own table, is answered once, and stays inside its tenant.
import { beforeEach, describe, expect, it } from 'vitest';
import { BadRequestError, NotFoundError } from '../../src/base/errors/api-errors.js';
import type { AskCreate, AskReply } from '../../src/base/records/ask.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createCard } from '../_helpers/root-forms.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { cardDetailOf } from '../_helpers/card-detail.js';

let root: string;

beforeEach(() => {
  root = makeRoot('agent-asks');
});

const asks = () => sqliteStore(root).asks;
const choice = (over: Partial<AskCreate> = {}): AskCreate => ({
  kind: 'choice',
  question: 'Publish hippo 3.24.2 to npm?',
  sessionId: 'sess-1',
  sessionName: 'hippo-enterprise',
  options: ['Publish', 'Hold'],
  pick: 'Publish',
  ...over,
});
const from = (reply: AskReply) => ({ reply, by: 'keith@github', actor: 'dashboard:keith@github' });
const reply = (option: string) => from({ option });
const words = (text: string) => from({ text });

describe('the ask lifecycle', () => {
  it('lists open asks oldest first, answers one once, and keeps the first answer', async () => {
    const first = await asks().create('default', choice());
    const second = await asks().create('default', choice({ question: 'Start the rank job?', sessionId: 'sess-2' }));
    expect((await asks().listOpen('default', { limit: 10 })).map((a) => a.id)).toEqual([first.id, second.id]);
    expect((await asks().listOpen('default', { sessionId: 'sess-2', limit: 10 })).map((a) => a.id)).toEqual([
      second.id,
    ]);

    const taken = await asks().answer('default', first.id, reply('Hold'));
    expect([taken.outcome, taken.ask.status, taken.ask.answer, taken.ask.answeredBy]).toEqual([
      'answered',
      'answered',
      'Hold',
      'keith@github',
    ]);

    const again = await asks().answer('default', first.id, { ...reply('Publish'), by: 'dashboard' });
    expect([again.outcome, again.ask.answer, again.ask.answeredBy]).toEqual(['taken', 'Hold', 'keith@github']);

    // An answered ask stays on the lane until a waiter reads it.
    expect((await asks().listOpen('default', { limit: 10 })).map((a) => a.status)).toEqual(['answered', 'open']);
    onHandle(root, (db) => db.prepare("UPDATE agent_asks SET picked_at = 't' WHERE id = ?").run(first.id));
    expect((await asks().listOpen('default', { limit: 10 })).map((a) => a.id)).toEqual([second.id]);
  });

  it('answers a choice with words, and refuses a label it never offered or a label for a text ask', async () => {
    const pick = await asks().create('default', choice());
    const open = await asks().create('default', { ...choice(), kind: 'text', options: [], pick: undefined });
    await expect(asks().answer('default', pick.id, reply('Maybe'))).rejects.toBeInstanceOf(BadRequestError);
    await expect(asks().answer('default', open.id, reply('Publish'))).rejects.toBeInstanceOf(BadRequestError);
    const said = await asks().answer('default', pick.id, words(' Not today '));
    expect([said.outcome, said.ask.answer]).toEqual(['answered', 'Not today']);
  });

  it('never answers a gpu ask, which Keith types in the window', async () => {
    const gpu = await asks().create('default', {
      kind: 'gpu',
      question: 'Start the 300M rank job on Isambard?',
      sessionId: 'sess-3',
      sessionName: 'suiren',
      yesLine: 'yes isb-z3r-300m 473a64e9c8d5',
    });
    const refused = await asks().answer('default', gpu.id, words('yes'));
    expect([refused.outcome, refused.ask.status, refused.ask.yesLine]).toEqual([
      'typed',
      'open',
      'yes isb-z3r-300m 473a64e9c8d5',
    ]);
  });
});

describe('the ask boundary', () => {
  it.each([
    ['a choice with no pick', { pick: undefined }],
    ['a pick that is no option', { pick: 'Maybe' }],
    ['three options', { options: ['a', 'b', 'c'], pick: 'a' }],
    ['the same option twice', { options: ['Hold', 'Hold'], pick: 'Hold' }],
    ['a question over 200 characters', { question: 'q'.repeat(201) }],
    ['a context over 160 characters', { context: 'c'.repeat(161) }],
    ['a question of control characters only', { question: '\u202E\u0007' }],
    ['a text ask with options', { kind: 'text' as const }],
    ['a gpu ask with no yes-line', { kind: 'gpu' as const, options: [], pick: undefined }],
    ['a yes-line on a choice', { yesLine: 'yes go' }],
  ])('refuses %s and stores nothing', async (_name, over) => {
    await expect(asks().create('default', { ...choice(), ...over })).rejects.toBeInstanceOf(BadRequestError);
    expect(await asks().listOpen('default', { limit: 10 })).toEqual([]);
  });

  it('strips control and bidi characters and folds a context to one line', async () => {
    const ask = await asks().create('default', choice({ question: 'Ship\u202E it?', context: 'one\ntwo\tthree' }));
    expect([ask.question, ask.context]).toEqual(['Ship it?', 'one two three']);
  });
});

describe('an ask and its tenant', () => {
  it('is invisible to another tenant, which can neither list, answer nor link a card of the first', async () => {
    const mine = await asks().create('acme', choice());
    const card = await createCard(root, 'acme', { title: 'Acme card' });
    expect(await asks().listOpen('default', { limit: 10 })).toEqual([]);
    await expect(asks().answer('default', mine.id, reply('Hold'))).rejects.toBeInstanceOf(NotFoundError);
    await expect(asks().create('default', choice({ cardId: card.id }))).rejects.toBeInstanceOf(NotFoundError);
    expect((await asks().listOpen('acme', { limit: 10 })).map((a) => [a.id, a.status])).toEqual([[mine.id, 'open']]);
  });
});

describe('an ask beside a card', () => {
  it('links an existing card and leaves its row, runs and messages as they were, then audits the answer without its text', async () => {
    const card = await createCard(root, 'default', { title: 'Ship the hub' });
    const before = await cardDetailOf(root, 'default', card.id);
    const ask = await asks().create('default', choice({ cardId: card.id }));
    await asks().answer('default', ask.id, reply('Hold'));
    expect(await cardDetailOf(root, 'default', card.id)).toEqual(before);
    expect(ask.cardId).toBe(card.id);

    const rows = onHandle(root, (db) => auditRowsOn(db)).filter((row) => row.op === 'card_ask_answer');
    expect(rows.map((row) => [row.tenantId, row.actor, row.targetId, row.metadata])).toEqual([
      ['default', 'dashboard:keith@github', String(ask.id), { kind: 'choice', form: 'option' }],
    ]);
  });
});
