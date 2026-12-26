// After a restricted read, hippo_remember saves nothing until the caller says who can see the note.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { TOOLS_BY_NAME } from '../../src/surface/mcp/tools.js';
import { loadConfig } from '../../src/host/config-file.js';
import { HOUR_MS } from '../../src/base/util/time.js';
import type { HippoStore } from '../../src/base/ports/store-index.js';
import { mcpContext, type McpCallerFields } from '../_helpers/mcp-context.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { testInfra } from '../_helpers/infra.js';

const { sqliteStore } = sessionPerTest();

const T0 = Date.parse('2026-03-01T12:00:00.000Z');
const C1 = 'slack:private:c1';
const C2 = 'slack:private:c2';
const QUARANTINE = 'quarantine:private:unscoped';
const NOTE = 'the ledger row is locked before the balance read';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
afterEach(() => vi.useRealTimers());

type Args = Record<string, string | boolean>;

/** A member who holds c1, on a shared store unless told otherwise. */
function member(sharedStore = true): McpCallerFields {
  const root = makeRoot('remember-scope', { config: { sharedStore, embeddings: { enabled: false } } });
  return {
    hippoRoot: root,
    tenantId: 'default',
    actor: 'api_key:k1',
    role: 'member',
    owner: 'ada',
    scopes: [C1],
    project: { name: 'ledger', legacyName: 'ledger' },
    store: sqliteStore(root),
    config: loadConfig(root),
    infra: testInfra(),
  };
}

async function read(ctx: McpCallerFields, scope: string): Promise<void> {
  await ctx.store.sessions!.markPrivateReads!('default', 'ada', [scope]);
}

async function remember(ctx: McpCallerFields, args: Args): Promise<{ text: string; isError: boolean }> {
  const res = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hippo_remember', arguments: { text: NOTE, ...args } },
    },
    mcpContext(ctx),
  );
  // SAFETY: a tools/call reply is { content: [{ type: 'text', text }], isError? }.
  const result = res?.result as { content: { text: string }[]; isError?: boolean };
  return { text: result.content[0]!.text, isError: result.isError === true };
}

const savedScopes = (ctx: McpCallerFields): (string | null)[] =>
  loadAllEntries(ctx.hippoRoot, 'default').map((row) => row.scope ?? null);

const refusal = (why: string, offered: readonly string[]): string =>
  [
    `Not saved. ${why} Send it again with one of these:`,
    ...offered.map((scope) => `  scope: "${scope}"   the people who can read it`),
    '  scope: "open"   everyone who uses this store',
  ].join('\n');

const readLately = (where: string): string => `You may have seen restricted notes${where} in the last 24 hours.`;

/** `ctx` over an add-on store that records reads and cannot answer what was read. */
function cannotAnswer(ctx: McpCallerFields): McpCallerFields {
  const sessions = { ...ctx.store.sessions! };
  delete sessions.privateReadsOf;
  const store: HippoStore = { ...ctx.store, sessions };
  return { ...ctx, store };
}

describe('hippo_remember after a restricted read', () => {
  it.each([
    ['no scope', {}],
    ['an empty scope', { scope: '' }],
  ])('with %s it saves nothing and asks, naming the scope it read and open', async (_name, args: Args) => {
    const ctx = member();
    await read(ctx, C1);
    expect(await remember(ctx, args)).toEqual({ text: refusal(readLately(` in ${C1}`), [C1]), isError: true });
    expect(savedScopes(ctx)).toEqual([]);
    expect(TOOLS_BY_NAME.get('hippo_remember')?.inputSchema.properties).toHaveProperty('scope');
  });

  it.each([
    ['the scope it read', { scope: C1 }, C1],
    ['open', { scope: 'open' }, null],
    ['personal', { personal: true }, 'personal:private:ada'],
  ])('saves once the caller chooses %s', async (_name, args: Args, scope) => {
    const ctx = member();
    await read(ctx, C1);
    expect((await remember(ctx, args)).isError).toBe(false);
    expect(savedScopes(ctx)).toEqual([scope]);
  });

  it.each([
    ['a scope the caller cannot read', { scope: C2 }, /requires admin role/],
    ['a personal scope', { scope: 'personal:private:ada' }, /reserved/],
    ['open beside personal', { scope: 'open', personal: true }, /not both/],
    ['a scope beside personal', { scope: C1, personal: true }, /not both/],
    ['an over-long scope', { scope: `slack:private:${'c'.repeat(256)}` }, /scope exceeds 256-character cap/],
  ])('refuses %s and saves nothing', async (_name, args: Args, message) => {
    const ctx = member();
    await expect(remember(ctx, args)).rejects.toThrow(message);
    expect(savedScopes(ctx)).toEqual([]);
  });

  it.each([
    ['with no read before it', false, []],
    ['after a read', true, [C1]],
  ])('refuses an unrestricted scope name %s', async (_name, hasRead, offered) => {
    const ctx = member();
    if (hasRead) await read(ctx, C1);
    const why = '"ledger-service" is not a restricted scope, so everyone could read the note.';
    expect(await remember(ctx, { scope: 'ledger-service' })).toEqual({ text: refusal(why, offered), isError: true });
    expect(savedScopes(ctx)).toEqual([]);
  });

  it.each([QUARANTINE, 'unknown:legacy'])('refuses %s, which hides a note, also from an admin', async (scope) => {
    const ctx: McpCallerFields = { ...member(), role: 'admin' };
    const text = `Not saved. No one can recall a note in "${scope}". Choose another scope.`;
    expect(await remember(ctx, { scope })).toEqual({ text, isError: true });
    expect(savedScopes(ctx)).toEqual([]);
  });

  it('ignores the scope on a single-user store', async () => {
    const ctx = member(false);
    expect((await remember(ctx, { scope: 'ledger-service' })).isError).toBe(false);
    expect(savedScopes(ctx)).toEqual([null]);
  });

  it('asks after a note the caller saved in a restricted scope', async () => {
    const ctx = member();
    expect((await remember(ctx, { scope: C1 })).isError).toBe(false);
    expect(await remember(ctx, {})).toEqual({ text: refusal(readLately(` in ${C1}`), [C1]), isError: true });
  });

  it.each([
    ['a quarantine scope', QUARANTINE],
    ['unknown:legacy', 'unknown:legacy'],
    ['a scope the caller lost the grant for', C2],
  ])('still asks after a read of %s, and offers only open', async (_name, scope) => {
    const ctx = member();
    await read(ctx, scope);
    expect(await remember(ctx, {})).toEqual({ text: refusal(readLately(''), []), isError: true });
    expect(savedScopes(ctx)).toEqual([]);
  });

  it.each([
    ['a member, offering each scope they hold', {}, ` in ${C1}`, [C1]],
    ['an admin, offering only open', { role: 'admin', scopes: [] }, '', []],
  ] as const)('on a store that keeps no record, asks %s', async (_name, who, where, offered) => {
    const ctx = cannotAnswer({ ...member(), ...who });
    expect(await remember(ctx, {})).toEqual({ text: refusal(readLately(where), offered), isError: true });
    expect(savedScopes(ctx)).toEqual([]);
    expect((await remember(ctx, { scope: 'open' })).isError).toBe(false);
  });

  it.each([
    ['nothing was read', async () => member()],
    [
      'the read is 25 h old',
      async () => {
        const ctx = member();
        vi.setSystemTime(T0 - 25 * HOUR_MS);
        await read(ctx, C1);
        vi.setSystemTime(T0);
        return ctx;
      },
    ],
    [
      'the store is single-user',
      async () => {
        const ctx = member(false);
        await read(ctx, C1);
        return ctx;
      },
    ],
    [
      'the store keeps no record and the caller holds no restricted scope',
      async () => cannotAnswer({ ...member(), scopes: [] }),
    ],
  ])('saves an open note without asking when %s', async (_name, arrange: () => Promise<McpCallerFields>) => {
    const ctx = await arrange();
    const answer = await remember(ctx, {});
    expect(answer.isError).toBe(false);
    expect(answer.text).toMatch(/^Remembered \[mem_\w+\] \(half-life: \d+d, tags: none\)$/);
    expect(savedScopes(ctx)).toEqual([null]);
  });
});
