import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as api from '../../src/api/index.js';
import type { AuditOp } from '../../src/base/records/audit-ops.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import type { AuditEvent, HippoStore } from '../../src/entry/store-kit.js';
import { serve, type AuthResolver, type ResolvedBearer } from '../../src/server.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { CLEARED_ENV } from '../_helpers/recall-golden-seed.js';
import { shareRoot } from '../_helpers/share-root.js';

const HOST = '__host__';
const FAR_FUTURE = '2999-01-01T00:00:00.000Z';
const VIEWER_TOKEN = 'viewer-acme';
const VIEWER: ResolvedBearer = { tenantId: 'acme', subject: 'viewer-1', role: 'viewer' };
const resolver: AuthResolver = (token) => (token === VIEWER_TOKEN ? VIEWER : null);
const at = (second: number): string => `2020-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

type KeyHolder = 'adminA' | 'memberA' | 'memberA2' | 'memberZ' | 'memberB' | 'host';
type Asker = KeyHolder | 'viewer' | 'local';

interface Fixture {
  readonly root: string;
  readonly tokens: Readonly<Record<KeyHolder, string>>;
  readonly keyIds: Readonly<Record<KeyHolder, string>>;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly next: string | null;
}

type Ask = (who: Asker, query?: string) => Promise<Reply>;

function seedFixture(root: string): Fixture {
  const db = openHippoDb(root);
  try {
    const mint = (tenantId: string, role: 'admin' | 'member', ownerSubject?: string) =>
      createApiKey(db, { tenantId, label: `${tenantId}-${role}`, role, ownerSubject, expiresAt: FAR_FUTURE });
    const minted = {
      adminA: mint('acme', 'admin'),
      memberA: mint('acme', 'member', 'person-1'),
      memberA2: mint('acme', 'member', 'person-1'),
      memberZ: mint('acme', 'member'),
      memberB: mint('globex', 'member'),
      host: mint('default', 'admin'),
    };
    const actorOf = (holder: KeyHolder): string => `api_key:${minted[holder].keyId}`;
    const rows: readonly (readonly [string, string, AuditOp, number, string])[] = [
      ['acme', actorOf('memberA'), 'remember', 1, 'm1'],
      ['acme', actorOf('memberA2'), 'remember', 2, 'x1'],
      ['acme', VIEWER.subject, 'recall', 2, 'v1'],
      ['acme', actorOf('memberA'), 'recall', 3, 'q1'],
      ['acme', actorOf('memberA'), 'forget', 3, 'm2'],
      ['acme', actorOf('adminA'), 'auth_grant', 3, minted.memberA.keyId],
      ['acme', 'sleep', 'forget', 4, 'm3'],
      ['acme', actorOf('memberA'), 'remember', 5, 'm4'],
      ['acme', actorOf('memberA2'), 'recall', 5, 'x2'],
      ['acme', actorOf('memberA'), 'pin', 6, 'p1'],
      ['globex', actorOf('memberB'), 'remember', 2, 'b1'],
      ['globex', actorOf('memberA'), 'remember', 4, 'g1'],
      [HOST, actorOf('memberA'), 'consolidate', 6, 'sleep'],
      ['default', 'localhost:cli', 'remember', 1, 'l1'],
      ['default', 'cli', 'remember', 2, 'l2'],
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [tenantId, actor, op, second, targetId] of rows) {
        vi.setSystemTime(new Date(at(second)));
        appendAuditEvents(db, [{ tenantId, actor, op, targetId }]);
      }
    } finally {
      vi.useRealTimers();
    }
    const field = (name: 'plaintext' | 'keyId') => ({
      adminA: minted.adminA[name],
      memberA: minted.memberA[name],
      memberA2: minted.memberA2[name],
      memberZ: minted.memberZ[name],
      memberB: minted.memberB[name],
      host: minted.host[name],
    });
    return { root, tokens: field('plaintext'), keyIds: field('keyId') };
  } finally {
    closeHippoDb(db);
  }
}

function rowsOf(reply: Reply): AuditEvent[] {
  expect(reply.status).toBe(200);
  // SAFETY: a 200 from this route is an array of audit rows.
  return reply.body as AuditEvent[];
}

const targetsOf = (reply: Reply): string[] => rowsOf(reply).map((row) => row.targetId ?? '');
const actorsOf = (reply: Reply): string[] => [...new Set(rowsOf(reply).map((row) => row.actor))];

async function pagesOf(ask: Ask, who: Asker, limit: number): Promise<Reply[]> {
  const pages: Reply[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const after = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const reply = await ask(who, `?limit=${limit}${after}`);
    pages.push(reply);
    cursor = reply.next;
    if (cursor === null) return pages;
  }
  throw new Error(`no last page after 20 pages of ${limit}`);
}

async function observe(ask: Ask) {
  return {
    memberA: await ask('memberA'),
    memberAOp: await ask('memberA', '?op=remember'),
    memberA2: await ask('memberA2'),
    memberB: await ask('memberB'),
    memberZ: await ask('memberZ'),
    viewer: await ask('viewer'),
    local: await ask('local'),
    pages: [await pagesOf(ask, 'memberA', 1), await pagesOf(ask, 'memberA', 2), await pagesOf(ask, 'memberA', 3)],
    memberAGlobex: await ask('memberA', '?tenant=globex'),
    memberAHost: await ask('memberA', `?tenant=${HOST}`),
    memberAOwn: await ask('memberA', '?tenant=acme'),
    viewerGlobex: await ask('viewer', '?tenant=globex'),
    adminA: await ask('adminA'),
    hostAcme: await ask('host', '?tenant=acme'),
    hostGlobex: await ask('host', '?tenant=globex'),
  };
}

type Observed = Awaited<ReturnType<typeof observe>>;

let fixture: Fixture;
let onHippoDb: Observed;
let onPort: Observed;

async function observeOnCopy(makeStore?: (root: string) => HippoStore): Promise<Observed> {
  const root = makeRoot('audit-member-rows-served', { init: false });
  copyTree(fixture.root, root);
  vi.stubEnv('HIPPO_HOME', makeRoot('audit-member-rows-global', { init: false }));
  shareRoot(root);
  const store = makeStore?.(root);
  const handle = await serve({
    hippoRoot: root,
    port: 0,
    store,
    authResolver: resolver,
    rateLimits: { perCaller: 'off', perAddress: 'off' },
  });
  try {
    const tokens = {
      ...fixture.tokens,
      viewer: VIEWER_TOKEN,
      local: readLocalKey(root),
    } satisfies Record<Asker, string | undefined>;
    return await observe(async (who, query = '') => {
      const res = await fetch(`${handle.url}/v1/audit${query}`, {
        headers: { authorization: `Bearer ${tokens[who]}` },
      });
      return { status: res.status, body: await res.json(), next: res.headers.get('x-next-cursor') };
    });
  } finally {
    await handle.stop();
    await store?.close();
  }
}

beforeAll(async () => {
  for (const name of CLEARED_ENV) vi.stubEnv(name, '');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  fixture = seedFixture(makeRoot('audit-member-rows'));
  onHippoDb = await observeOnCopy();
  onPort = await observeOnCopy(portOnlyStore);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe('GET /v1/audit for a member or viewer', () => {
  it('answers the same on hippo.db and through the port alone', () => {
    expect(onPort).toEqual(onHippoDb);
  });

  it('gives each caller only the rows its own subject wrote in its own tenant', () => {
    const memberA = `api_key:${fixture.keyIds.memberA}`;
    expect(targetsOf(onHippoDb.memberA)).toEqual(['p1', 'm4', 'm2', 'q1', 'm1']);
    expect(actorsOf(onHippoDb.memberA)).toEqual([memberA]);
    expect(targetsOf(onHippoDb.memberA)).not.toContain('g1');
    expect(targetsOf(onHippoDb.memberAOp)).toEqual(['m4', 'm1']);
    expect(targetsOf(onHippoDb.memberA2)).toEqual(['x2', 'x1']);
    expect(targetsOf(onHippoDb.memberB)).toEqual(['b1']);
    expect(targetsOf(onHippoDb.viewer)).toEqual(['v1']);
    expect(targetsOf(onHippoDb.local)).toEqual(['l1']);
    expect(onHippoDb.memberZ.status).toBe(200);
    expect(onHippoDb.memberZ.body).toEqual([]);
    expect(onHippoDb.memberZ.next).toBeNull();
  });

  it('pages a member by cursor with full pages and no row twice or missed', () => {
    for (const [index, limit] of [1, 2, 3].entries()) {
      const pages = onHippoDb.pages[index] ?? [];
      for (const page of pages.slice(0, -1)) expect(rowsOf(page)).toHaveLength(limit);
      expect(pages.flatMap(targetsOf)).toEqual(['p1', 'm4', 'm2', 'q1', 'm1']);
      expect(pages.at(-1)?.next).toBeNull();
    }
    expect((onHippoDb.pages[2] ?? []).map(targetsOf)).toEqual([
      ['p1', 'm4', 'm2'],
      ['q1', 'm1'],
    ]);
  });

  it('refuses another tenant to a member or viewer and answers the own tenant by name', () => {
    for (const refused of [onHippoDb.memberAGlobex, onHippoDb.memberAHost, onHippoDb.viewerGlobex]) {
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain('requires admin role');
    }
    expect(onHippoDb.memberAOwn.status).toBe(200);
    expect(onHippoDb.memberAOwn.body).toEqual(onHippoDb.memberA.body);
  });

  it('keeps every row of its tenant for an admin, and another tenant for a host admin', () => {
    const acme = ['p1', 'x2', 'm4', 'm3', fixture.keyIds.memberA, 'm2', 'q1', 'v1', 'x1', 'm1'];
    expect(targetsOf(onHippoDb.adminA)).toEqual(acme);
    expect(targetsOf(onHippoDb.hostAcme)).toEqual(acme);
    expect(targetsOf(onHippoDb.hostGlobex)).toEqual(['g1', 'b1']);
  });
});

describe('a viewer reading the trail of its own request', () => {
  it('finds its own recall row, and no row of anyone else', async () => {
    const root = makeRoot('audit-member-rows-viewer', { config: { embeddings: { enabled: false } } });
    vi.stubEnv('HIPPO_HOME', makeRoot('audit-member-rows-viewer-global', { init: false }));
    await api.remember(apiCtx(root, 'acme', api.adminActor('cli')), { content: 'zirconium lantern runbook' });
    const handle = await serve({
      hippoRoot: root,
      port: 0,
      authResolver: resolver,
      rateLimits: { perCaller: 'off', perAddress: 'off' },
    });
    try {
      const headers = { authorization: `Bearer ${VIEWER_TOKEN}` };
      const recalled = await fetch(`${handle.url}/v1/memories?q=zirconium`, { headers });
      expect(recalled.status).toBe(200);
      const audit = await fetch(`${handle.url}/v1/audit`, { headers });
      expect(audit.status).toBe(200);
      // SAFETY: a 200 from this route is an array of audit rows.
      const rows = (await audit.json()) as AuditEvent[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.actor === VIEWER.subject)).toBe(true);
      expect(rows.some((row) => row.op === 'recall')).toBe(true);
    } finally {
      await handle.stop();
    }
  });
});
