// The card board's two MCP tools read and write the operator's global store, newest activity first, one tenant at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { STORE_NOT_PORTED_MESSAGE } from '../../src/base/errors/http-errors.js';
import { handleMcpRequest, type McpResponse } from '../../src/surface/mcp/server.js';
import { mcpContext, type McpCallerFields } from '../_helpers/mcp-context.js';
import { createCallerState } from '../../src/api/callers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { testReach } from '../_helpers/api-ctx.js';
import { sqliteReach } from '../_helpers/env-global-opens.js';
import { contextReach } from '../../src/api/types.js';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { loadConfig } from '../../src/host/config-file.js';
import { testInfra } from '../_helpers/infra.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { cardDetailOf } from '../_helpers/card-detail.js';
import { VIEWER_REFUSAL } from '../../src/base/scope/role.js';
import type { CardCreate } from '../../src/base/ports/store/cards.js';

const { sqliteStore, apiCtx } = sessionPerTest();

let home: string;
let board: string;
const callers = createCallerState();

const at = (minute: number): string => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

beforeEach(() => {
  home = makeRoot('card-tools-project');
  board = makeRoot('card-tools-board');
  vi.stubEnv('HIPPO_HOME', board);
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(at(0)) });
});

afterEach(() => {
  vi.useRealTimers();
});

function caller(over: Partial<McpCallerFields> = {}): McpCallerFields {
  const store = sqliteStore(home);
  return {
    hippoRoot: home,
    tenantId: 'alpha',
    actor: 'mcp',
    role: 'admin',
    hostAdmin: true,
    clientKey: 'stdio:test',
    store,
    reach: testReach(home, store),
    config: loadConfig(home),
    infra: testInfra(),
    callers,
    ...over,
  };
}

async function reply(name: string, args: Record<string, string | number>, over?: Partial<McpCallerFields>) {
  const req = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params: { name, arguments: args } };
  return handleMcpRequest(req, mcpContext(caller(over)));
}

function textOf(res: McpResponse | null): string {
  // SAFETY: a tool reply is { content: [{ type: 'text', text }] }.
  const r = res?.result as { content?: Array<{ text?: string }> } | undefined;
  return r?.content?.[0]?.text ?? '';
}

async function say(name: string, args: Record<string, string | number>, over?: Partial<McpCallerFields>) {
  return textOf(await reply(name, args, over));
}

/** A card on the board's own store at minute `minute`, in `tenant`. */
async function addCard(minute: number, input: CardCreate, tenant = 'alpha'): Promise<string> {
  vi.setSystemTime(new Date(at(minute)));
  return (await apiCtx(board, tenant).store.cards.create(tenant, input)).id;
}

async function boardComments(cardId: string, tenant = 'alpha'): Promise<Array<{ author: string; body: string }>> {
  return (await cardDetailOf(board, tenant, cardId))?.comments ?? [];
}

describe('hippo_card_list', () => {
  it('lists open cards newest activity first, with status, repo, comment count and last comment time', async () => {
    const quiet = await addCard(1, { title: 'Ship the site', repo: 'site' });
    const noisy = await addCard(2, { title: 'Fix\nthe login', repo: 'hippo' });
    const newest = await addCard(3, { title: 'Write docs' });
    const done = await addCard(4, { title: 'Old work' });
    const store = apiCtx(board, 'alpha').store;
    await store.cards.claim('alpha', done, 'test');
    await store.cards.review('alpha', done);
    await store.cards.complete('alpha', done, 'success');
    vi.setSystemTime(new Date(at(9)));
    await store.cards.comment('alpha', noisy, 'keith', 'please check the redirect');

    const text = await say('hippo_card_list', {});

    expect(text.split('\n')).toEqual([
      'Open cards (3 of 3, newest activity first):',
      `${noisy} | ready | hippo | Fix the login | 1 comment | last comment ${at(9)}`,
      `${newest} | ready | - | Write docs | 0 comments | last comment none`,
      `${quiet} | ready | site | Ship the site | 0 comments | last comment none`,
    ]);
  });

  it('narrows to one repo and cuts at the limit', async () => {
    const first = await addCard(1, { title: 'first', repo: 'hippo' });
    const second = await addCard(2, { title: 'second', repo: 'hippo' });
    await addCard(3, { title: 'other', repo: 'site' });

    const text = await say('hippo_card_list', { repo: 'hippo', limit: 1 });

    expect(text.split('\n')).toEqual(['Open cards (1 of 2, newest activity first):', expect.stringContaining(second)]);
    expect(text).not.toContain(first);
    expect(await say('hippo_card_list', { repo: 'nowhere' })).toBe('No open cards.');
  });

  it('shows another tenant none of this tenant cards', async () => {
    await addCard(1, { title: 'alpha secret' });

    expect(await say('hippo_card_list', {}, { tenantId: 'bravo' })).toBe('No open cards.');
  });

  it('is served to a viewer, who only reads', async () => {
    await addCard(1, { title: 'visible' });

    expect(await say('hippo_card_list', {}, { role: 'viewer', hostAdmin: undefined })).toContain('visible');
  });
});

describe('hippo_card_comment', () => {
  it.each([
    ['the author argument', { author: 'codex' }, 'claude-code', 'codex'],
    ['the client name', {}, 'claude-code', 'claude-code'],
    ['agent', {}, undefined, 'agent'],
  ])('signs with %s', async (_label, args, clientName, author) => {
    const id = await addCard(1, { title: 'talk' });

    const text = await say('hippo_card_comment', { card_id: id, body: 'hello', ...args }, { clientName });

    expect(text).toMatch(new RegExp(`^Posted comment \\d+ on card ${id} as ${author}\\.$`));
    expect(await boardComments(id)).toEqual([expect.objectContaining({ author, body: 'hello' })]);
  });

  it.each([
    ['strips controls and trims', '  hi\u0007 there\u202e  ', 'hi there'],
    ['keeps exactly 1000 units', 'x'.repeat(1000), 'x'.repeat(1000)],
    ['refuses text that is all controls', '\u0007\u202e   ', null],
    ['refuses 1001 units', 'x'.repeat(1001), null],
    ['counts an emoji as 2 units', '\u{1F600}'.repeat(501), null],
  ])('%s as the dashboard does', async (_label, body, stored) => {
    const id = await addCard(1, { title: 'rules' });

    const text = await say('hippo_card_comment', { card_id: id, body });

    expect(text.startsWith(stored === null ? 'Not posted: ' : 'Posted comment ')).toBe(true);
    expect((await boardComments(id)).map((c) => c.body)).toEqual(stored === null ? [] : [stored]);
  });

  it('answers an unknown card without writing a comment', async () => {
    expect(await say('hippo_card_comment', { card_id: 'card_nope', body: 'hi' })).toBe(
      'No card found with id card_nope.',
    );
  });

  it('audits the comment under the caller actor', async () => {
    const id = await addCard(1, { title: 'audited' });
    await say('hippo_card_comment', { card_id: id, body: 'hi' }, { actor: 'user:alice' });

    const db = openHippoDb(board);
    try {
      const rows = auditRowsOn(db).filter((r) => r.op === 'card_comment');
      expect(rows.map((r) => [r.actor, r.targetId, r.tenantId])).toEqual([['user:alice', id, 'alpha']]);
    } finally {
      closeHippoDb(db);
    }
  });

  it("cannot reach another tenant's card", async () => {
    const id = await addCard(1, { title: 'alpha only' });

    const text = await say('hippo_card_comment', { card_id: id, body: 'from bravo' }, { tenantId: 'bravo' });

    expect(text).toBe(`No card found with id ${id}.`);
    expect(await boardComments(id)).toEqual([]);
  });

  it('is refused for a viewer, and the board stays as it was', async () => {
    const id = await addCard(1, { title: 'read only' });

    const res = await reply(
      'hippo_card_comment',
      { card_id: id, body: 'hi' },
      { role: 'viewer', hostAdmin: undefined },
    );

    expect(res?.result).toEqual({ content: [{ type: 'text', text: VIEWER_REFUSAL }], isError: true });
    expect(await boardComments(id)).toEqual([]);
  });
});

describe.each(['hippo_card_list', 'hippo_card_comment'])('%s on a host with no global board', (name) => {
  it('is not served where the host reaches no global store', async () => {
    const res = await reply(name, { card_id: 'card_x', body: 'hi' }, { reach: undefined });
    expect(res?.error?.message).toBe(STORE_NOT_PORTED_MESSAGE);
  });

  it('is refused on a shared store, as share and peers are', async () => {
    const store = sqliteStore(home);
    const reach = contextReach(
      sqliteReach({ hippoRoot: home, store, shared: true }),
      loadConfig,
      resolveEmbeddingProvider,
    );
    const text = await say(name, { card_id: 'card_x', body: 'hi' }, { store, reach });
    const verb = name === 'hippo_card_list' ? 'reads' : 'writes to';
    expect(text).toBe(`${name} is off on a shared store: it ${verb} the card board in the server's global store`);
  });

  it('is refused on a shared store over stdio too', async () => {
    const store = sqliteStore(home);
    const reach = contextReach(
      sqliteReach({ hippoRoot: home, store, shared: true }),
      loadConfig,
      resolveEmbeddingProvider,
    );
    const text = await say(name, { card_id: 'card_x', body: 'hi' }, { store, reach, stdio: true });
    expect(text).toContain(`${name} is off on a shared store`);
  });
});
