// GET /api/asks is the lane's read, and POST /api/asks/:id/answer the one way Keith answers an ask from the board; the first answer wins.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveDashboard, type DashboardHandle } from '../../src/surface/server/dashboard-listener.js';
import type { AskCreate } from '../../src/base/records/ask.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { get, postJson, type Json } from '../_helpers/dashboard-fixture.js';
import { makeStore } from '../_helpers/make-root.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';

const TOKEN = 'test-dashboard-token';
const TS_HOST = 'box.tail1234.ts.net';
const TS_LOGIN = 'keith@github';
const PHONE = { host: TS_HOST, 'tailscale-user-login': TS_LOGIN };
// Built at run time, so no 32-hex literal trips the secret scan.
const TS_SECRET = 'ab'.repeat(16);

let root = '';
let desk: DashboardHandle;
let phone: DashboardHandle;

beforeAll(async () => {
  root = makeStore('dash-ask-answer').root;
  const base = { hippoRoot: root, port: 0, token: TOKEN, tenantId: 'default' };
  desk = await serveDashboard(base);
  phone = await serveDashboard({ ...base, tailscale: { host: TS_HOST, login: TS_LOGIN, secret: TS_SECRET } });
});

afterAll(async () => {
  await desk?.stop();
  await phone?.stop();
});

const choice: AskCreate = {
  kind: 'choice',
  question: 'Stop the hunt here and keep Q5?',
  sessionId: 'sess-1',
  sessionName: 'alphanova',
  options: ['Stop', 'One more route'],
  pick: 'Stop',
};
const ask = async (over: Partial<AskCreate> = {}): Promise<number> =>
  (await sqliteStore(root).asks.create('default', { ...choice, ...over })).id;
const answer = (id: number | string, json: Json, server = desk, headers = {}) =>
  postJson(server.port, `/api/asks/${id}/answer`, json, headers);
const stored = async (id: number) =>
  (await sqliteStore(root).asks.listOpen('default', { limit: 100 })).find((a) => a.id === id);

describe('answering an ask from the board', () => {
  it('stores a tap, then gives a second answer the stored one with a 409', async () => {
    const id = await ask();
    const first = await answer(id, { option: 'One more route' });
    expect([first.status, JSON.parse(first.body)]).toEqual([
      200,
      expect.objectContaining({ id, status: 'answered', answer: 'One more route', answeredBy: 'dashboard' }),
    ]);
    const second = await answer(id, { option: 'Stop' });
    expect([second.status, JSON.parse(second.body)]).toEqual([
      409,
      expect.objectContaining({ ask: expect.objectContaining({ answer: 'One more route' }) }),
    ]);
    expect((await stored(id))?.answer).toBe('One more route');
  });

  it('refuses a phone answer that skips the serve path, signs one through it with the tailnet login, and audits it without the text', async () => {
    const id = await ask();
    const direct = await answer(id, { text: 'Keep going, but report at noon' }, phone, PHONE);
    expect([direct.status, (await stored(id))?.status]).toEqual([403, 'open']);
    const reply = await postJson(
      phone.port,
      `/${TS_SECRET}/api/asks/${id}/answer`,
      { text: 'Keep going, but report at noon' },
      PHONE,
    );
    expect([reply.status, JSON.parse(reply.body).answeredBy]).toEqual([200, TS_LOGIN]);
    const rows = onHandle(root, (db) => auditRowsOn(db)).filter((row) => row.targetId === String(id));
    expect(rows.map((row) => [row.op, row.actor, JSON.stringify(row.metadata).includes('noon')])).toEqual([
      ['card_ask_answer', `dashboard:${TS_LOGIN}`, false],
    ]);
  });

  it.each([['999999'], ['abc']])('answers the id %s, which names no ask, with 404', async (id) => {
    expect((await answer(id, { option: 'Stop' })).status).toBe(404);
  });

  it.each([
    ['a label the ask never offered', {}, { option: 'Maybe' }, 400],
    ['both a label and words', {}, { option: 'Stop', text: 'x' }, 400],
    ['neither a label nor words', {}, {}, 400],
    ['a label that is no text', {}, { option: 5 }, 400],
    ['words over 1000 characters', {}, { text: 'x'.repeat(1001) }, 400],
    [
      'a gpu ask, which Keith types in the window',
      { kind: 'gpu' as const, options: [], pick: undefined, yesLine: 'yes isb-z3r-300m 473a64e9c8d5' },
      { text: 'yes' },
      403,
    ],
  ])('refuses %s and leaves the ask open', async (_name, over, json, status) => {
    const id = await ask(over);
    expect((await answer(id, json)).status).toBe(status);
    expect((await stored(id))?.status).toBe('open');
  });
});

describe('a dashboard serving another tenant', () => {
  it('refuses an ask of the default tenant', async () => {
    const id = await ask();
    const acme = await serveDashboard({ hippoRoot: root, port: 0, token: TOKEN, tenantId: 'acme' });
    try {
      expect((await answer(id, { option: 'Stop' }, acme)).status).toBe(404);
    } finally {
      await acme.stop();
    }
    expect((await stored(id))?.status).toBe('open');
  });
});

describe('the lane read, GET /api/asks', () => {
  const lane = async (server = desk): Promise<{ id: number; status: string }[]> =>
    JSON.parse((await get(server.port, '/api/asks')).body).asks;

  it('lists the open asks and the answered ones the waiter has not read, and drops a read one', async () => {
    const open = await ask({ question: 'Lane: still open?' });
    const answered = await ask({ question: 'Lane: answered, unread?' });
    const read = await ask({ question: 'Lane: answered and read?' });
    await answer(answered, { option: 'Stop' });
    await answer(read, { option: 'Stop' });
    await sqliteStore(root).asks.waiterCheck('default', read);
    const rows = await lane();
    expect(rows.filter((a) => [open, answered, read].includes(a.id)).map((a) => [a.id, a.status])).toEqual([
      [open, 'open'],
      [answered, 'answered'],
    ]);
  });

  it('shows a dashboard of another tenant none of these asks', async () => {
    const id = await ask({ question: 'Lane: tenant check' });
    const acme = await serveDashboard({ hippoRoot: root, port: 0, token: TOKEN, tenantId: 'acme' });
    try {
      expect((await lane(acme)).some((a) => a.id === id)).toBe(false);
    } finally {
      await acme.stop();
    }
  });

  it('keeps asks out of GET /api/cards', async () => {
    await ask({ question: 'Lane: not a card' });
    expect(JSON.parse((await get(desk.port, '/api/cards')).body)).toEqual({ cards: [] });
  });
});
