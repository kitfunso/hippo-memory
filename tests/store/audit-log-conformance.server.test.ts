import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { shareRoot } from '../_helpers/share-root.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import {
  captureFailureForCaller,
  saveCompactionItemsForCaller,
  serve,
  type AuthResolver,
  type ResolvedBearer,
} from '../../src/server.js';
import { type AuditEvent, type HippoStore, type KeysetPosition } from '../../src/entry/store-kit.js';
import { CLEARED_ENV } from '../_helpers/recall-golden-seed.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import type { AuditOp } from '../../src/base/records/audit-ops.js';
import type { QueryAuditOptions } from '../../src/base/ports/store/audit.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { failure, ITEMS, PROJECT, SHARED_REACH, type CallerContext } from '../_helpers/compaction-callers.js';
import { sqliteStore } from '../_helpers/test-session.js';
import { loadConfig } from '../../src/host/config-file.js';
import * as api from '../../src/api/index.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { sealCursor } from '../../src/api/audit-cursor.js';
import { withByteChanged } from '../_helpers/sealed-cursor.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';

const HOST = '__host__';
const FAR_FUTURE = '2999-01-01T00:00:00.000Z';
const ORBIT = 'orbit';
const QUARTZ = 'quartz';
const VIEWER_TOKEN = 'viewer-orbit';
const VIEWER: ResolvedBearer = { tenantId: ORBIT, subject: 'viewer-1', role: 'viewer' };
const resolver: AuthResolver = (token) => (token === VIEWER_TOKEN ? VIEWER : null);
const at = (second: number): string => `2020-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

// tenant, op, second, target: ids run from 12 in this order, above the 10 rows seedTwoTenants leaves under ids 1 to 10.
const LOGGED: readonly (readonly [string, AuditOp, number, string])[] = [
  [TENANT_A, 'recall', 1, 'q1'],
  [TENANT_A, 'recall', 2, 'q2'],
  [TENANT_B, 'recall', 2, 'qb'],
  [TENANT_A, 'forget', 3, 'm1'],
  [TENANT_A, 'recall', 3, 'q3'],
  [TENANT_A, 'forget', 4, 'm2'],
  [TENANT_A, 'recall', 5, 'q4'],
  [TENANT_B, 'forget', 5, 'mb'],
  [HOST, 'consolidate', 6, 'sleep'],
  ['solo', 'remember', 6, 's1'],
  [TENANT_A, 'recall', 0, 'q0'],
];
const BULK_ROWS = 105;
const BULK_FIRST_ID = 12 + LOGGED.length;

/** Each tenant's ids newest first: the seed rows carry the wall clock, so they sit above every 2020 row. */
const A_IDS = [9, 7, 5, 4, 3, 1, 18, 17, 16, 15, 13, 12, 22];
const B_IDS = [10, 8, 6, 2, 19, 14];
const BULK_IDS = Array.from({ length: BULK_ROWS }, (_, i) => BULK_FIRST_ID + BULK_ROWS - 1 - i);

type Call<R> = GroupCall<'auditLog', R>;

let fixture: TwoTenantFixture;
let fixtureAudit: readonly AuditEvent[];
let hostAdminToken: string;

/** Runs the calls, asserts they wrote no audit row, and returns hippo.db's values. */
async function conforms<R>(calls: readonly Call<R>[]): Promise<R[]> {
  const sqlite = await runOnFixture(fixture, 'auditLog', calls);
  expect(sqlite.audit).toEqual(fixtureAudit);
  return sqlite.outcomes.map((o) => {
    if ('error' in o) throw new Error(o.error);
    return o.value;
  });
}

const list =
  (query: Partial<QueryAuditOptions> = {}): Call<AuditEvent[]> =>
  (g) =>
    g.listAuditEvents({ tenantId: TENANT_A, ...query });
const ids = (rows: readonly AuditEvent[]): number[] => rows.map((row) => row.id);
const below = (second: number, id: number): KeysetPosition => ({ key: at(second), id });

/** Every page of `limit` rows, each resumed from the last row of the one before, until a page comes back empty. */
const pages =
  (limit: number, tenantId = TENANT_A): Call<AuditEvent[][]> =>
  async (g) => {
    const read: AuditEvent[][] = [];
    let after: KeysetPosition | undefined;
    for (;;) {
      const page = await g.listAuditEvents({ tenantId, limit, after });
      const last = page[page.length - 1];
      if (!last) return read;
      read.push(page);
      after = { key: last.ts, id: last.id };
    }
  };

interface HolderKey {
  readonly token: string;
  readonly subject: string;
}

interface Holders {
  readonly orbitAdmin: HolderKey;
  readonly ana: HolderKey;
  readonly ana2: HolderKey;
  readonly zed: HolderKey;
  readonly quinn: HolderKey;
}

type Holder = keyof Holders;

let holders: Holders;

const MEMBER_ROWS: readonly (readonly [string, string, AuditOp, number, string])[] = [
  [ORBIT, 'ana', 'remember', 1, 'm1'],
  [ORBIT, 'ana2', 'remember', 2, 'x1'],
  [ORBIT, VIEWER.subject, 'recall', 2, 'v1'],
  [ORBIT, 'Viewer-1', 'recall', 2, 'V1'],
  [ORBIT, 'ana', 'recall', 3, 'q1'],
  [ORBIT, 'ana', 'forget', 3, 'm2'],
  [ORBIT, 'orbitAdmin', 'auth_grant', 3, 'ag'],
  [ORBIT, 'sleep', 'forget', 4, 'm3'],
  [ORBIT, 'ana', 'remember', 5, 'm4'],
  [ORBIT, 'ana2', 'recall', 5, 'x2'],
  [ORBIT, 'ana', 'pin', 6, 'p1'],
  [ORBIT, 'ana', 'remember', 8, 'z1'],
  [ORBIT, 'ana2', 'remember', 8, 'y1'],
  [ORBIT, 'ana', 'remember', 8, 'z2'],
  [ORBIT, 'sleep', 'forget', 8, 'y2'],
  [ORBIT, 'ana', 'remember', 8, 'z3'],
  [ORBIT, 'ana2', 'remember', 8, 'y3'],
  [ORBIT, 'ana', 'remember', 8, 'z4'],
  [ORBIT, 'ana', 'remember', 8, 'z5'],
  [QUARTZ, 'quinn', 'remember', 2, 'b1'],
  [QUARTZ, 'ana', 'remember', 4, 'g1'],
  ['default', 'localhost:cli', 'remember', 1, 'l1'],
  ['default', 'cli', 'remember', 2, 'l2'],
];

function seedMembers(db: DatabaseSyncLike): void {
  const mint = (tenantId: string, role: 'admin' | 'member', ownerSubject?: string): HolderKey => {
    const minted = createApiKey(db, {
      tenantId,
      label: `${tenantId}-${role}`,
      role,
      ownerSubject,
      expiresAt: FAR_FUTURE,
    });
    return { token: minted.plaintext, subject: `api_key:${minted.keyId}` };
  };
  holders = {
    orbitAdmin: mint(ORBIT, 'admin'),
    ana: mint(ORBIT, 'member', 'person-1'),
    ana2: mint(ORBIT, 'member', 'person-1'),
    zed: mint(ORBIT, 'member'),
    quinn: mint(QUARTZ, 'member'),
  };
  const subjects = new Map<string, string>(Object.entries(holders).map(([name, key]) => [name, key.subject]));
  for (const [tenantId, who, op, second, targetId] of MEMBER_ROWS) {
    vi.setSystemTime(new Date(at(second)));
    appendAuditEvents(db, [{ tenantId, actor: subjects.get(who) ?? who, op, targetId }]);
  }
}

function seedAuditRows(dir: string): void {
  const db = openHippoDb(dir);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const [tenantId, op, second, targetId] of LOGGED) {
      vi.setSystemTime(new Date(at(second)));
      appendAuditEvents(db, [{ tenantId, actor: 'cli', op, targetId, metadata: { second } }]);
    }
    vi.setSystemTime(new Date(at(30)));
    for (let i = 0; i < BULK_ROWS; i++) {
      appendAuditEvents(db, [{ tenantId: 'bulk', actor: 'cli', op: 'outcome', targetId: `b${i}` }]);
    }
    hostAdminToken = createApiKey(db, {
      tenantId: 'default',
      label: 'host-admin',
      role: 'admin',
      expiresAt: FAR_FUTURE,
    }).plaintext;
    seedMembers(db);
    fixtureAudit = auditRowsOn(db);
  } finally {
    vi.useRealTimers();
    closeHippoDb(db);
  }
}

beforeAll(() => {
  fixture = seedTwoTenants();
  seedAuditRows(fixture.dir);
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

describe('AuditLog.listAuditEvents', () => {
  it('reads nothing for a tenant with no row, and the whole row of a one-row tenant', async () => {
    const [none, one] = await conforms([list({ tenantId: 'nobody' }), list({ tenantId: 'solo' })]);
    expect(none).toEqual([]);
    expect(one).toEqual([
      { id: 21, ts: at(6), tenantId: 'solo', actor: 'cli', op: 'remember', targetId: 's1', metadata: { second: 6 } },
    ]);
  });

  it("lists a tenant newest first, by id inside a shared timestamp, and never another tenant's rows", async () => {
    const got = await conforms([list(), list({ tenantId: TENANT_B }), list({ tenantId: HOST })]);
    expect(got.map(ids)).toEqual([A_IDS, B_IDS, [20]]);
  });

  it('keeps the newest rows at, under and over the limit, and one row for a limit below one', async () => {
    const n = A_IDS.length;
    const got = await conforms([
      list({ limit: n }),
      list({ limit: n - 1 }),
      list({ limit: n + 1 }),
      list({ limit: 1 }),
      list({ limit: 0 }),
      list({ limit: -3 }),
    ]);
    expect(got.map(ids)).toEqual([A_IDS, A_IDS.slice(0, n - 1), A_IDS, [9], [9], [9]]);
  });

  it('reads 100 rows with no limit given, and every row under a limit above the count', async () => {
    const got = await conforms([
      list({ tenantId: 'bulk' }),
      list({ tenantId: 'bulk', limit: BULK_ROWS }),
      list({ tenantId: 'bulk', limit: 20_000 }),
    ]);
    expect(got.map(ids)).toEqual([BULK_IDS.slice(0, 100), BULK_IDS, BULK_IDS]);
  });

  it('narrows by op alone and by since alone, a row at the since bound kept', async () => {
    const seeded = A_IDS.slice(0, 6);
    const got = await conforms([
      list({ op: 'recall' }),
      list({ op: 'promote' }),
      list({ since: at(3) }),
      list({ since: '2020-01-01T00:00:03.001Z' }),
      list({ since: '2999-01-01T00:00:00.000Z' }),
    ]);
    expect(got.map(ids)).toEqual([[18, 16, 13, 12, 22], [], [...seeded, 18, 17, 16, 15], [...seeded, 18, 17], []]);
  });

  it('resumes below a position alone, between two rows sharing a timestamp and inside the asking tenant', async () => {
    const got = await conforms([
      list({ after: below(3, 16) }),
      list({ after: below(3, 15) }),
      list({ after: below(3, 999) }),
      list({ after: below(0, 22) }),
      list({ tenantId: TENANT_B, after: below(3, 16) }),
    ]);
    expect(got.map(ids)).toEqual([[15, 13, 12, 22], [13, 12, 22], [16, 15, 13, 12, 22], [], [14]]);
  });

  it('applies op, since, limit and a position together', async () => {
    const got = await conforms([
      list({ op: 'recall', since: at(2), limit: 2 }),
      list({ op: 'recall', since: at(2), limit: 2, after: below(3, 16) }),
      list({ op: 'forget', since: at(4), after: below(5, 18) }),
      list({ op: 'forget', since: at(1), limit: 1 }),
    ]);
    expect(got.map(ids)).toEqual([[18, 16], [13], [17], [17]]);
  });

  it('pages a tenant by cursor with no row twice and none missed, a page boundary falling inside a shared timestamp', async () => {
    const got = await conforms([pages(9), pages(4), pages(1), pages(50, 'bulk'), pages(5, 'nobody')]);
    const idPages = got.map((read) => read.map(ids));
    expect(idPages[0]).toEqual([A_IDS.slice(0, 9), [15, 13, 12, 22]]);
    expect(idPages[1]).toEqual([A_IDS.slice(0, 4), A_IDS.slice(4, 8), A_IDS.slice(8, 12), [22]]);
    expect(idPages[2]).toEqual(A_IDS.map((id) => [id]));
    expect(idPages[3]).toEqual([BULK_IDS.slice(0, 50), BULK_IDS.slice(50, 100), BULK_IDS.slice(100)]);
    expect(idPages[4]).toEqual([]);
  });
});

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly next: string | null;
}
type Asker = 'adminA' | 'memberA' | 'host';

const SERVED: readonly (readonly [Asker, string, number])[] = [
  ['adminA', '', 200],
  ['adminA', '?op=recall', 200],
  ['adminA', `?since=${encodeURIComponent(at(3))}&op=forget`, 200],
  ['adminA', '?limit=9', 200],
  ['adminA', '?limit=9&cursor=', 200],
  ['host', `?tenant=${TENANT_A}&limit=4`, 200],
  ['host', `?tenant=${HOST}`, 200],
  ['host', '?tenant=bulk&limit=10000', 200],
  ['adminA', `?tenant=${TENANT_B}`, 403],
  ['memberA', `?tenant=${HOST}`, 403],
  ['adminA', '?limit=0', 400],
];

type Ask = (token: string | undefined, query?: string) => Promise<Reply>;

interface ServedOptions {
  readonly makeStore?: (root: string) => HippoStore;
  readonly authResolver?: AuthResolver;
}

async function withServed<T>(options: ServedOptions, use: (ask: Ask, root: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'hippo-audit-served-'));
  try {
    const root = join(home, 'store');
    copyTree(fixture.dir, root);
    vi.stubEnv('HIPPO_HOME', join(home, 'global'));
    shareRoot(root);
    const store = options.makeStore?.(root);
    const handle = await serve({ hippoRoot: root, port: 0, store, authResolver: options.authResolver });
    const ask: Ask = async (token, query = '') => {
      const res = await fetch(`${handle.url}/v1/audit${query}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: res.status, body: await res.json(), next: res.headers.get('x-next-cursor') };
    };
    try {
      return await use(ask, root);
    } finally {
      await handle.stop();
      await store?.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function runServed(makeStore?: (root: string) => HippoStore): Promise<Reply[]> {
  const tokens = {
    adminA: fixture.tokens.adminA,
    memberA: fixture.tokens.memberA,
    host: hostAdminToken,
  } satisfies Record<Asker, string>;
  return withServed({ makeStore }, async (ask) => {
    const replies: Reply[] = [];
    for (const [asker, query] of SERVED) {
      const cursor = query.endsWith('cursor=') ? encodeURIComponent(replies[replies.length - 1]?.next ?? '') : '';
      replies.push(await ask(tokens[asker], `${query}${cursor}`));
    }
    return replies;
  });
}

describe('GET /v1/audit over serve()', () => {
  beforeEach(() => {
    for (const k of CLEARED_ENV) vi.stubEnv(k, '');
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    vi.stubEnv('HIPPO_V1_RPS', '0');
  });

  it('answers the same on hippo.db and through the port alone', async () => {
    const onHippoDb = await runServed();
    expect(onHippoDb.map((r) => r.status)).toEqual(SERVED.map(([, , status]) => status));
    // SAFETY: each reply read here answered 200 above, and a 200 from this route is an array of audit rows.
    const idsAt = (i: number): number[] => ids(onHippoDb[i]?.body as AuditEvent[]);
    expect([0, 1, 2, 3, 4, 5, 6].map(idsAt)).toEqual([
      A_IDS,
      [18, 16, 13, 12, 22],
      [17, 15],
      A_IDS.slice(0, 9),
      [15, 13, 12, 22],
      A_IDS.slice(0, 4),
      [20],
    ]);
    expect(idsAt(7)).toEqual(BULK_IDS);
    expect(onHippoDb.map((r) => r.next !== null)).toEqual([
      false,
      false,
      false,
      true,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(await runServed(portOnlyStore)).toEqual(onHippoDb);
  });
});

type MemberAsker = Holder | 'viewer' | 'local' | 'host';

interface MemberView {
  readonly ana: Reply;
  readonly anaOp: Reply;
  readonly ana2: Reply;
  readonly quinn: Reply;
  readonly zed: Reply;
  readonly viewer: Reply;
  readonly local: Reply;
  readonly pages: readonly (readonly Reply[])[];
  readonly anaQuartz: Reply;
  readonly anaHost: Reply;
  readonly anaOwn: Reply;
  readonly viewerQuartz: Reply;
  readonly orbitAdmin: Reply;
  readonly adminPage: Reply;
  readonly hostOrbit: Reply;
  readonly hostQuartz: Reply;
}

async function observeMembers(makeStore?: (root: string) => HippoStore): Promise<MemberView> {
  return withServed({ makeStore, authResolver: resolver }, async (ask, root) => {
    const tokens = {
      orbitAdmin: holders.orbitAdmin.token,
      ana: holders.ana.token,
      ana2: holders.ana2.token,
      zed: holders.zed.token,
      quinn: holders.quinn.token,
      viewer: VIEWER_TOKEN,
      local: readLocalKey(root),
      host: hostAdminToken,
    } satisfies Record<MemberAsker, string | undefined>;
    const as = (who: MemberAsker, query?: string): Promise<Reply> => ask(tokens[who], query);
    const pagesFor = async (who: MemberAsker, limit: number): Promise<Reply[]> => {
      const read: Reply[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 20; i++) {
        const after = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
        const reply = await as(who, `?limit=${limit}${after}`);
        read.push(reply);
        cursor = reply.next;
        if (cursor === null) return read;
      }
      throw new Error(`no last page after 20 pages of ${limit}`);
    };
    return {
      ana: await as('ana'),
      anaOp: await as('ana', '?op=remember'),
      ana2: await as('ana2'),
      quinn: await as('quinn'),
      zed: await as('zed'),
      viewer: await as('viewer'),
      local: await as('local'),
      pages: [await pagesFor('ana', 1), await pagesFor('ana', 2), await pagesFor('ana', 3)],
      anaQuartz: await as('ana', `?tenant=${QUARTZ}`),
      anaHost: await as('ana', `?tenant=${HOST}`),
      anaOwn: await as('ana', `?tenant=${ORBIT}`),
      viewerQuartz: await as('viewer', `?tenant=${QUARTZ}`),
      orbitAdmin: await as('orbitAdmin'),
      adminPage: await as('orbitAdmin', '?limit=5'),
      hostOrbit: await as('host', `?tenant=${ORBIT}`),
      hostQuartz: await as('host', `?tenant=${QUARTZ}`),
    };
  });
}

const sealedAway = (reply: Reply): Reply => ({ ...reply, next: reply.next === null ? null : 'sealed' });

function withoutSealedCursors(view: MemberView): MemberView {
  return {
    ...view,
    ana: sealedAway(view.ana),
    anaOp: sealedAway(view.anaOp),
    ana2: sealedAway(view.ana2),
    quinn: sealedAway(view.quinn),
    zed: sealedAway(view.zed),
    viewer: sealedAway(view.viewer),
    local: sealedAway(view.local),
    anaQuartz: sealedAway(view.anaQuartz),
    anaHost: sealedAway(view.anaHost),
    anaOwn: sealedAway(view.anaOwn),
    viewerQuartz: sealedAway(view.viewerQuartz),
    pages: view.pages.map((read) => read.map(sealedAway)),
  };
}

function rowsOf(reply: Reply): AuditEvent[] {
  expect(reply.status).toBe(200);
  // SAFETY: a 200 from this route is an array of audit rows.
  return reply.body as AuditEvent[];
}

const targetsOf = (reply: Reply): string[] => rowsOf(reply).map((row) => row.targetId ?? '');
const actorsOf = (reply: Reply): string[] => [...new Set(rowsOf(reply).map((row) => row.actor))];
const cursorOf = (reply: Reply | undefined): JsonValue | null =>
  reply?.next == null ? null : JSON.parse(Buffer.from(reply.next, 'base64url').toString('utf8'));

function appendLateRow(storeDir: string): void {
  const db = openHippoDb(storeDir);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(at(8)));
    appendAuditEvents(db, [{ tenantId: ORBIT, actor: holders.ana.subject, op: 'remember', targetId: 'z6' }]);
  } finally {
    vi.useRealTimers();
    closeHippoDb(db);
  }
}

async function readThroughLateRow(
  who: 'ana' | 'orbitAdmin',
  makeStore?: (root: string) => HippoStore,
): Promise<string[]> {
  return withServed({ makeStore, authResolver: resolver }, async (ask, root) => {
    const read: string[] = [];
    let cursor: string | null = null;
    for (let turn = 0; turn < 20; turn++) {
      const after = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const reply = await ask(holders[who].token, `?limit=2${after}`);
      read.push(...targetsOf(reply));
      if (turn === 0) appendLateRow(root);
      cursor = reply.next;
      if (cursor === null) return read;
    }
    throw new Error('no last page after 20 pages of 2');
  });
}

function callerContext(storeDir: string, subject: string, owner: string): CallerContext {
  const store = sqliteStore(storeDir);
  const config = loadConfig(storeDir);
  const ledger = { ledger: store.ledger, folderFiles: store.folderFiles, config };
  return {
    store,
    config,
    tenantId: ORBIT,
    actor: { subject, role: 'member', owner },
    reach: { ...SHARED_REACH, ledger },
  };
}

const ANA = ['z5', 'z4', 'z3', 'z2', 'z1', 'p1', 'm4', 'm2', 'q1', 'm1'];
const ORBIT_ROWS = 'z5 z4 y3 z3 y2 z2 y1 z1 p1 x2 m4 m3 ag m2 q1 V1 v1 x1 m1'.split(' ');

describe('GET /v1/audit for a member or viewer', () => {
  let onHippoDb: MemberView;
  let onPort: MemberView;

  beforeAll(async () => {
    for (const name of CLEARED_ENV) vi.stubEnv(name, '');
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    vi.stubEnv('HIPPO_V1_RPS', '0');
    onHippoDb = await observeMembers();
    onPort = await observeMembers(portOnlyStore);
  });

  restubBeforeEach(...CLEARED_ENV, 'HIPPO_SKIP_AUTO_INTEGRATIONS', 'HIPPO_V1_RPS', 'HIPPO_HOME');

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('answers the same on hippo.db and through the port alone', () => {
    expect(withoutSealedCursors(onPort)).toEqual(withoutSealedCursors(onHippoDb));
  });

  it('gives each caller only the rows its own subject wrote in its own tenant', () => {
    expect(targetsOf(onHippoDb.ana)).toEqual(ANA);
    expect(actorsOf(onHippoDb.ana)).toEqual([holders.ana.subject]);
    expect(targetsOf(onHippoDb.ana)).not.toContain('g1');
    expect(targetsOf(onHippoDb.anaOp)).toEqual(['z5', 'z4', 'z3', 'z2', 'z1', 'm4', 'm1']);
    expect(targetsOf(onHippoDb.ana2)).toEqual(['y3', 'y1', 'x2', 'x1']);
    expect(targetsOf(onHippoDb.quinn)).toEqual(['b1']);
    expect(targetsOf(onHippoDb.viewer)).toEqual(['v1']);
    expect(targetsOf(onHippoDb.local)).toEqual(['l1']);
    expect(onHippoDb.zed.status).toBe(200);
    expect(onHippoDb.zed.body).toEqual([]);
    expect(onHippoDb.zed.next).toBeNull();
  });

  it('answers 500 for a store that keeps the actor but drops the tenant', async () => {
    const dropsTenant = (root: string): HippoStore => {
      const inner = portOnlyStore(root);
      const listAuditEvents: HippoStore['auditLog']['listAuditEvents'] = (query) =>
        inner.auditLog.listAuditEvents({ ...query, tenantId: QUARTZ });
      return { ...inner, auditLog: { listAuditEvents } };
    };
    const reply = await withServed({ makeStore: dropsTenant }, (ask) => ask(holders.ana.token));
    expect(reply.status).toBe(500);
  });

  it('sends a member no audit id in a row, and a cursor that is sealed bytes, not JSON of a timestamp and an id', () => {
    const everyReply = [onHippoDb.ana, onHippoDb.anaOp, onHippoDb.ana2, onHippoDb.viewer, onHippoDb.local];
    for (const reply of [...everyReply, ...onHippoDb.pages.flat()]) {
      for (const row of rowsOf(reply)) expect(Object.keys(row)).not.toContain('id');
    }
    const cursors = (onHippoDb.pages[1] ?? []).map((reply) => reply.next);
    expect(cursors.map((cursor) => cursor !== null)).toEqual([true, true, true, true, false]);
    for (const cursor of cursors) {
      if (cursor !== null) expect(() => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toThrow();
    }
  });

  it('answers 400 with no row for a cursor the server did not seal for the caller, and 200 for one it did', async () => {
    const { refusals, accepted } = await withServed({ authResolver: resolver }, async (ask) => {
      const memberFirst = await ask(holders.ana.token, '?limit=2');
      const adminFirst = await ask(holders.orbitAdmin.token, '?limit=2');
      const newest = rowsOf(adminFirst)[0];
      const position = { key: newest?.ts ?? '', id: newest?.id ?? 0 };
      const sealed = memberFirst.next ?? '';
      const size = Buffer.from(sealed, 'base64url').length;
      const refused: readonly (readonly [Holder, string])[] = [
        ['ana', withByteChanged(sealed, 0)],
        ['ana', withByteChanged(sealed, size >> 1)],
        ['ana', withByteChanged(sealed, size - 1)],
        ['ana', adminFirst.next ?? ''],
        ['orbitAdmin', sealed],
        ['ana', sealCursor(position, randomBytes(32))],
      ];
      const refusals: Reply[] = [];
      for (const [who, cursor] of refused) {
        refusals.push(await ask(holders[who].token, `?limit=2&cursor=${encodeURIComponent(cursor)}`));
      }
      const accepted = await ask(holders.ana.token, `?limit=2&cursor=${encodeURIComponent(sealCursor(position))}`);
      return { refusals, accepted };
    });
    expect(refusals.map((reply) => reply.status)).toEqual([400, 400, 400, 400, 400, 400]);
    for (const reply of refusals) {
      expect(Array.isArray(reply.body)).toBe(false);
      expect(reply.next).toBeNull();
    }
    expect(targetsOf(accepted)).toEqual(['z4', 'z3']);
  });

  it('pages a member by cursor with full pages and no row twice or missed, five rows sharing one second', () => {
    for (const [index, limit] of [1, 2, 3].entries()) {
      const read = onHippoDb.pages[index] ?? [];
      for (const page of read.slice(0, -1)) expect(rowsOf(page)).toHaveLength(limit);
      expect(read.flatMap(targetsOf)).toEqual(ANA);
      expect(read.at(-1)?.next).toBeNull();
    }
    expect((onHippoDb.pages[1] ?? []).map(targetsOf)).toEqual([
      ['z5', 'z4'],
      ['z3', 'z2'],
      ['z1', 'p1'],
      ['m4', 'm2'],
      ['q1', 'm1'],
    ]);
    expect((onHippoDb.pages[2] ?? []).map(targetsOf)).toEqual([
      ['z5', 'z4', 'z3'],
      ['z2', 'z1', 'p1'],
      ['m4', 'm2', 'q1'],
      ['m1'],
    ]);
  });

  it('reads on from the last row shown when a row lands at the cursor timestamp between two pages, as the admin keyset does, on both stores', async () => {
    const onDb = { member: await readThroughLateRow('ana'), admin: await readThroughLateRow('orbitAdmin') };
    expect(onDb.member).toEqual(ANA);
    expect(onDb.admin).toEqual(ORBIT_ROWS);
    expect(onDb.admin.filter((target) => ANA.includes(target))).toEqual(onDb.member);
    const onPortOnly = {
      member: await readThroughLateRow('ana', portOnlyStore),
      admin: await readThroughLateRow('orbitAdmin', portOnlyStore),
    };
    expect(onPortOnly).toEqual(onDb);
  });

  it('refuses another tenant to a member or viewer and answers the own tenant by name', () => {
    for (const refused of [onHippoDb.anaQuartz, onHippoDb.anaHost, onHippoDb.viewerQuartz]) {
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).toContain('requires admin role');
    }
    expect(onHippoDb.anaOwn.status).toBe(200);
    expect(onHippoDb.anaOwn.body).toEqual(onHippoDb.ana.body);
  });

  it('keeps every row and its id for an admin, with a cursor of timestamp and id, and another tenant for a host admin', () => {
    expect(targetsOf(onHippoDb.orbitAdmin)).toEqual(ORBIT_ROWS);
    expect(targetsOf(onHippoDb.hostOrbit)).toEqual(ORBIT_ROWS);
    expect(targetsOf(onHippoDb.hostQuartz)).toEqual(['g1', 'b1']);
    const rows = rowsOf(onHippoDb.adminPage);
    expect(rows.map((row) => Number.isInteger(row.id))).toEqual([true, true, true, true, true]);
    const last = rows[4];
    expect(cursorOf(onHippoDb.adminPage)).toEqual([last?.ts, last?.id]);
  });

  it('lets a viewer find its own recall row in the trail of its own request, and no row of anyone else', async () => {
    const root = makeRoot('audit-viewer-trail', { config: { embeddings: { enabled: false } } });
    vi.stubEnv('HIPPO_HOME', makeRoot('audit-viewer-trail-global', { init: false }));
    await api.remember(apiCtx(root, ORBIT, api.adminActor('cli')), { content: 'zirconium lantern runbook' });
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

  it('lets an owned key read the failure and compaction capture rows it caused, filed under its own subject', async () => {
    const ownedStore = makeRoot('audit-owned-capture', { config: { embeddings: { enabled: false } } });
    shareRoot(ownedStore);
    vi.stubEnv('HIPPO_HOME', makeRoot('audit-owned-capture-global', { init: false }));
    const db = openHippoDb(ownedStore);
    const key = createApiKey(db, {
      tenantId: ORBIT,
      label: 'owned',
      role: 'member',
      ownerSubject: 'person-1',
      expiresAt: FAR_FUTURE,
    });
    closeHippoDb(db);
    const subject = `api_key:${key.keyId}`;
    const ctx = callerContext(ownedStore, subject, 'person-1');
    expect(await captureFailureForCaller(ctx, failure())).toEqual({ outcome: 'stored' });
    const items = { sessionId: 'sA', project: PROJECT, trigger: 'auto', items: ITEMS, requestId: 'cmp-1' };
    const { written } = await saveCompactionItemsForCaller(ctx, items);
    expect(written).toBeGreaterThan(0);
    const handle = await serve({
      hippoRoot: ownedStore,
      port: 0,
      rateLimits: { perCaller: 'off', perAddress: 'off' },
    });
    try {
      const res = await fetch(`${handle.url}/v1/audit?op=remember`, {
        headers: { authorization: `Bearer ${key.plaintext}` },
      });
      const rows = rowsOf({ status: res.status, body: await res.json(), next: null });
      expect(rows.map((row) => row.actor)).toEqual(Array.from({ length: written + 1 }, () => subject));
    } finally {
      await handle.stop();
    }
  });
});
