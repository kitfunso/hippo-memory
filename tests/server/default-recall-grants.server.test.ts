import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import type { ServerHandle } from '../../src/server.js';
import * as api from '../../src/api/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { apiCtx, type FullContext } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { serve } from '../_helpers/store-switch.js';

const S = 'slack:private:C1';
const T = 'slack:private:C2';
const U = 'slack:private:C3';
const QUERY = 'zzgrant payroll';
const ISOLATION_OFF = { config: { contextProjectIsolation: false } };

interface Key {
  readonly plaintext: string;
  readonly keyId: string;
}

interface Item {
  readonly id: string;
  readonly isFreshTail?: boolean;
  readonly isSummary?: boolean;
}

interface Reply {
  readonly status: number;
  readonly text: string;
}

interface Store {
  readonly home: string;
  readonly handle: ServerHandle;
  readonly adminCtx: FullContext;
  readonly http: (path: string, key: Key) => Promise<Reply>;
  readonly items: (path: string, key: Key) => Promise<Item[]>;
  readonly recall: (key: Key, args: Record<string, string>) => Promise<string>;
}

function mintKey(home: string, role: 'admin' | 'member', tenantId = 'default'): Key {
  const db = openHippoDb(home);
  try {
    return createApiKey(db, { tenantId, label: `${role}-grants`, role });
  } finally {
    closeHippoDb(db);
  }
}

function seedRow(home: string, content: string, extra: Parameters<typeof createMemory>[1] = {}): string {
  const entry = createMemory(content, { tenantId: 'default', ...extra });
  writeEntry(home, entry);
  return entry.id;
}

async function openStore(label: string): Promise<Store> {
  const home = makeRoot(label, ISOLATION_OFF);
  const handle = await serve({ hippoRoot: home, port: 0 });
  const http = async (path: string, key: Key): Promise<Reply> => {
    const res = await fetch(`${handle.url}${path}`, { headers: { authorization: `Bearer ${key.plaintext}` } });
    return { status: res.status, text: await res.text() };
  };
  const items = async (path: string, key: Key): Promise<Item[]> => {
    const reply = await http(path, key);
    expect(reply.status).toBe(200);
    return JSON.parse(reply.text).results;
  };
  const recall = async (key: Key, args: Record<string, string>): Promise<string> => {
    const res = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key.plaintext}`,
        'x-hippo-project': 'p',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hippo_recall', arguments: args },
      }),
    });
    return res.text();
  };
  return { home, handle, adminCtx: apiCtx(home, 'default', api.adminActor('cli')), http, items, recall };
}

const memories = (extra = ''): string => `/v1/memories?q=${encodeURIComponent(QUERY)}${extra}`;
const scoped = (scope: string): string => `&scope=${encodeURIComponent(scope)}`;

describe('default recall over granted scopes', () => {
  let main: Store;

  beforeAll(async () => {
    main = await openStore('default-recall-grants');
    seedRow(main.home, 'zzgrant payroll note marker-open');
    seedRow(main.home, 'zzgrant payroll channel marker-s', { scope: S });
    seedRow(main.home, 'zzgrant payroll channel marker-t', { scope: T });
    seedRow(main.home, 'zzgrant payroll channel marker-u', { scope: U });
    writeEntry(main.home, createMemory('zzgrant payroll channel marker-b', { tenantId: 'b', scope: S }));
  });

  afterAll(async () => {
    await main.handle.stop();
  });

  it('a member granted S gets S and the open rows, never an ungranted scope or another tenant', async () => {
    const member = mintKey(main.home, 'member');
    await api.authGrant(main.adminCtx, member.keyId, S);

    const http = (await main.http(memories(), member)).text;
    const mcp = await main.recall(member, { query: QUERY });
    for (const text of [http, mcp]) {
      expect(text).toContain('marker-s');
      expect(text).toContain('marker-open');
      expect(text).not.toContain('marker-t');
      expect(text).not.toContain('marker-u');
      expect(text).not.toContain('marker-b');
    }
  });

  it('a member granted S and U that names S gets S only', async () => {
    const member = mintKey(main.home, 'member');
    await api.authGrant(main.adminCtx, member.keyId, S);
    await api.authGrant(main.adminCtx, member.keyId, U);

    const http = (await main.http(memories(scoped(S)), member)).text;
    const mcp = await main.recall(member, { query: QUERY, scope: S });
    for (const text of [http, mcp]) {
      expect(text).toContain('marker-s');
      expect(text).not.toContain('marker-open');
      expect(text).not.toContain('marker-u');
    }
  });

  it('an admin key holding a stored grant on S keeps default recall closed and reads S by name', async () => {
    const admin = mintKey(main.home, 'admin');
    await api.authGrant(main.adminCtx, admin.keyId, S);

    expect((await main.http(memories(), admin)).text).not.toContain('marker-s');
    expect(await main.recall(admin, { query: QUERY })).not.toContain('marker-s');
    expect((await main.http(memories(scoped(S)), admin)).text).toContain('marker-s');
  });

  it('a member of tenant b granted S gets the tenant-b row and never the default tenant row', async () => {
    const member = mintKey(main.home, 'member', 'b');
    await api.authGrant(apiCtx(main.home, 'b', api.adminActor('cli')), member.keyId, S);

    const http = (await main.http(memories(), member)).text;
    const mcp = await main.recall(member, { query: QUERY });
    for (const text of [http, mcp]) {
      expect(text).toContain('marker-b');
      expect(text).not.toContain('marker-s');
    }
  });

  it('an ungrant hides the scope on the next HTTP call and the next MCP call', async () => {
    const member = mintKey(main.home, 'member');
    await api.authGrant(main.adminCtx, member.keyId, S);
    expect((await main.http(memories(), member)).text).toContain('marker-s');
    expect(await main.recall(member, { query: QUERY })).toContain('marker-s');

    await api.authUngrant(main.adminCtx, member.keyId, S);
    expect((await main.http(memories(), member)).text).not.toContain('marker-s');
    expect(await main.recall(member, { query: QUERY })).not.toContain('marker-s');
  });

  it('the fresh tail returns a raw row of a granted scope and none of an ungranted one', async () => {
    const rawId = seedRow(main.home, 'zzfreshraw line', { scope: S, kind: 'raw', sourceSessionId: 'sess-g' });
    const granted = mintKey(main.home, 'member');
    await api.authGrant(main.adminCtx, granted.keyId, S);
    const ungranted = mintKey(main.home, 'member');

    const path = memories('&fresh_tail_count=5');
    const withGrant = await main.items(path, granted);
    expect(withGrant.find((item) => item.id === rawId)?.isFreshTail).toBe(true);
    expect((await main.items(path, ungranted)).map((item) => item.id)).not.toContain(rawId);
  });
});

describe('overflow summaries over granted scopes', () => {
  let store: Store;
  let summaryId: string;

  beforeAll(async () => {
    store = await openStore('default-recall-grants-overflow');
    summaryId = seedRow(store.home, 'rollup of channel notes', { scope: S, dagLevel: 2, tags: ['dag-summary'] });
    for (const n of [1, 2, 3]) {
      seedRow(store.home, `zzgrant payroll child ${n}`, { scope: S, dagLevel: 1, dagParentId: summaryId });
    }
  });

  afterAll(async () => {
    await store.handle.stop();
  });

  it('a summary of a granted scope stands in for the overflow, and a key granted another scope gets none', async () => {
    const granted = mintKey(store.home, 'member');
    await api.authGrant(store.adminCtx, granted.keyId, S);
    const other = mintKey(store.home, 'member');
    await api.authGrant(store.adminCtx, other.keyId, T);

    const path = memories('&limit=1');
    const withGrant = await store.items(path, granted);
    expect(withGrant.find((item) => item.id === summaryId)?.isSummary).toBe(true);
    expect((await store.items(path, other)).some((item) => item.isSummary)).toBe(false);
  });
});
