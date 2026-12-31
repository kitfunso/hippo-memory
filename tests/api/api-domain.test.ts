import { randomBytes } from 'node:crypto';
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BadRequestError, ConflictError } from '../../src/base/errors/api-errors.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import {
  remember,
  retrieve,
  forget,
  promote,
  supersede,
  rawArchive,
  authCreate,
  authListRows,
  authRevoke,
  auditList,
  auditPage,
} from '../../src/api/index.js';
import type { AuditPage } from '../../src/api/auth/audit.js';
import { sealCursor } from '../../src/api/audit-cursor.js';
import { auditRowsRead, type QueryAuditOptions } from '../../src/base/ports/store/audit.js';
import type { AuditOp } from '../../src/base/records/audit-ops.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { makeRoot } from '../_helpers/make-root.js';
import { withByteChanged } from '../_helpers/sealed-cursor.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, forAll, pick } from '../_helpers/property.js';
import { RECALL_RECORDING } from '../../src/api/recall/finish.js';
import { KeyVerifier } from '../../src/surface/server/api-key.js';

const { writeEntry, readEntry, apiCtx } = sessionPerTest();

describe('api domain — recall/forget/promote/supersede', () => {
  let home: string;
  let globalHome: string;

  beforeEach(() => {
    home = makeRoot('api-dom');
    globalHome = makeRoot('api-glob');
    // Pin the global store to our tmpdir for promote().
    vi.stubEnv('HIPPO_HOME', globalHome);
  });

  it('recall returns BM25 candidates and audits with the supplied actor', async () => {
    await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'recall-canary alpha-token sentinel',
    });
    await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'unrelated content for noise',
    });

    const result = await retrieve(apiCtx(home, 'default', { subject: 'api_key:hk_recall', role: 'admin' }), {
      query: 'alpha-token',
    });

    // The noise row shares no term with the query, so only the canary is a candidate.
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.content).toContain('alpha-token');
    expect(result.results[0]!.id).toMatch(/^mem_/);
    expect(result.total).toBe(1);
    // estimateTokens is ceil(chars / 4): the canary's 34 characters cost 9.
    expect(result.tokens).toBe(9);

    const db = openHippoDb(home);
    try {
      const events = listAuditEvents(db, { tenantId: 'default', op: 'recall' });
      expect(events.length).toBe(1);
      expect(events[0]!.actor).toBe('api_key:hk_recall');
    } finally {
      closeHippoDb(db);
    }
  });

  it('a recorded recall that fails at its search or at its write leaves no audit row', async () => {
    const as = () => apiCtx(home, 'default', { subject: 'api_key:hk_recall', role: 'admin' });
    await remember(as(), { content: 'recall-canary alpha-token sentinel' });
    await remember(as(), { content: 'unrelated content for noise' });
    const rows = (op?: AuditOp): number => {
      const db = openHippoDb(home);
      try {
        return listAuditEvents(db, { tenantId: 'default', op }).length;
      } finally {
        closeHippoDb(db);
      }
    };
    const failing = (part: 'search' | 'write') => {
      const ctx = as();
      const fail = async (): Promise<never> => {
        throw new Error(`the recall's ${part} failed`);
      };
      const store =
        part === 'search' ? { ...ctx.store, searchRecallEntries: fail } : { ...ctx.store, finishRecall: fail };
      return { ...ctx, store } satisfies FullContext;
    };
    const trace = { recordAs: RECALL_RECORDING.http };
    await forAll(0x6202, 3, pick(['alpha-token', 'sentinel canary', 'no row holds this']), async (query) => {
      for (const part of ['search', 'write'] as const) {
        const before = rows();
        await expect(retrieve(failing(part), { query, trace })).rejects.toThrow(`the recall's ${part} failed`);
        expect({ part, written: rows() - before }).toEqual({ part, written: 0 });
      }
      const anchors = rows('recall_anchor_skipped_no_session');
      await retrieve(as(), { query, trace });
      expect(rows('recall_anchor_skipped_no_session')).toBe(anchors + 1);
    });
  });

  it('forget deletes the row and audits with the supplied actor', async () => {
    const { id } = await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'forget-me-please',
    });
    expect(readEntry(home, id)?.id).toBe(id);

    const result = await forget(apiCtx(home, 'default', { subject: 'api_key:hk_forget', role: 'admin' }), id);
    expect(result).toEqual({ ok: true, id, marked: true });
    expect(readEntry(home, id)).toBeNull();

    const db = openHippoDb(home);
    try {
      const events = listAuditEvents(db, { tenantId: 'default', op: 'forget' });
      // Task 4 dedupe: deleteEntry threads ctx.actor; exactly one event lands.
      expect(events.length).toBe(1);
      expect(events[0]!.actor).toBe('api_key:hk_forget');
      expect(events[0]!.targetId).toBe(id);
    } finally {
      closeHippoDb(db);
    }
  });

  it('promote copies a memory into the global store and audits with the supplied actor', async () => {
    const { id } = await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'promote-me-to-global',
    });

    const result = await promote(apiCtx(home, 'default', { subject: 'api_key:hk_promote', role: 'admin' }), id);
    expect(result.ok).toBe(true);
    expect(result.sourceId).toBe(id);
    expect(result.globalId).toMatch(/^g_/);

    // Global copy exists with new id.
    const globalEntry = readEntry(globalHome, result.globalId);
    expect(globalEntry?.content).toBe('promote-me-to-global');

    const db = openHippoDb(globalHome);
    try {
      const events = listAuditEvents(db, { tenantId: 'default', op: 'promote' });
      // Task 4 dedupe: exactly one 'promote' event on the global store.
      expect(events.length).toBe(1);
      expect(events[0]!.actor).toBe('api_key:hk_promote');
      expect(events[0]!.targetId).toBe(result.globalId);
      expect(events[0]!.metadata).toMatchObject({ sourceId: id });
    } finally {
      closeHippoDb(db);
    }
  });

  it('promote keeps the lead-in on the global copy', async () => {
    const lead = 'user: How often do you and Mel run?';
    const { id } = await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'Three times a week; it keeps us on track.',
      leadIn: lead,
    });

    const result = await promote(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), id);

    expect(readEntry(globalHome, result.globalId)?.leadIn).toBe(lead);
  });

  it.each([
    [
      'quarantined',
      { scope: 'quarantine:private:unscoped' },
      'promote-veto quarantined row',
      (id: string) =>
        `Refusing to promote ${id}: it is quarantined pending review. Approve it first via 'hippo quarantine approve ${id}'.`,
    ],
    [
      'personal',
      { scope: 'personal:private:alice' },
      'promote-veto personal row',
      (id: string) => `Refusing to promote ${id}: it is a personal memory and stays with its owner on this server.`,
    ],
    [
      'secret',
      {},
      'service api key sk_vendor_deadbeef123456 for the ingest worker',
      (id: string) =>
        `Refusing to promote ${id} to the global store: content matches secret material ` +
        `(pattern:sk-underscore-key). Secrets stay in their owning project's store.`,
    ],
    [
      'secret-in-lead-in',
      { leadIn: 'service api key sk_vendor_deadbeef123456 for the ingest worker' },
      'promote-veto lead-in row',
      (id: string) =>
        `Refusing to promote ${id} to the global store: content matches secret material ` +
        `(pattern:sk-underscore-key). Secrets stay in their owning project's store.`,
    ],
  ] as const)(
    'promote refuses a %s row with a 400 and its text, writing no copy and no promote row',
    async (_kind, scope, content, text) => {
      const row = createMemory(content, { tenantId: 'default', ...scope });
      writeEntry(home, row);
      const ctx = apiCtx(home, 'default', { subject: 'api_key:hk_promote', role: 'admin', owner: 'alice' });

      const err = await promote(ctx, row.id).catch((e: Error) => e);

      expect(err).toBeInstanceOf(BadRequestError);
      expect(err).toMatchObject({ status: 400, message: text(row.id) });
      const db = openHippoDb(globalHome);
      try {
        expect(listAuditEvents(db, { tenantId: 'default', op: 'promote' })).toEqual([]);
        expect(db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 0 });
      } finally {
        closeHippoDb(db);
      }
    },
  );

  it('promote refuses a superseded row with a 409 naming its successor, writing no copy and no promote row', async () => {
    const admin = apiCtx(home, 'default', { subject: 'api_key:hk_promote', role: 'admin' });
    const { id: oldId } = await remember(admin, { content: 'promote-superseded-original' });
    const { newId } = await supersede(admin, oldId, 'promote-superseded-successor');

    const err = await promote(admin, oldId).catch((e: Error) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toMatchObject({
      status: 409,
      message: `Refusing to promote ${oldId}: it is superseded by ${newId}; promote that one instead.`,
    });
    const db = openHippoDb(globalHome);
    try {
      expect(listAuditEvents(db, { tenantId: 'default', op: 'promote' })).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM memories').get()).toEqual({ n: 0 });
    } finally {
      closeHippoDb(db);
    }
  });

  it('supersede chains old -> new and audits with the supplied actor', async () => {
    const { id: oldId } = await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'original-belief',
    });

    const result = await supersede(
      apiCtx(home, 'default', { subject: 'api_key:hk_supersede', role: 'admin' }),
      oldId,
      'updated-belief',
    );
    expect(result.ok).toBe(true);
    expect(result.oldId).toBe(oldId);
    expect(result.newId).toMatch(/^mem_/);
    expect(result.newId).not.toBe(oldId);

    const oldEntry = readEntry(home, oldId);
    const newEntry = readEntry(home, result.newId);
    expect(oldEntry?.supersededBy).toBe(result.newId);
    expect(newEntry?.content).toBe('updated-belief');

    const db = openHippoDb(home);
    try {
      const events = listAuditEvents(db, { tenantId: 'default', op: 'supersede' });
      // Task 4 dedupe: exactly one 'supersede' event with the supplied actor.
      // (The two 'remember' events from the underlying writeEntry calls land
      // under op='remember' and are not counted here.)
      expect(events.length).toBe(1);
      expect(events[0]!.actor).toBe('api_key:hk_supersede');
      expect(events[0]!.targetId).toBe(oldId);
      expect(events[0]!.metadata).toMatchObject({ newId: result.newId });
    } finally {
      closeHippoDb(db);
    }
  });
});

const OWN = 'api_key:m1';
const secondAt = (second: number): string => `2020-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

function appendAt(
  db: DatabaseSyncLike,
  second: number,
  actor: string,
  targetId: string,
  op: AuditOp = 'remember',
): void {
  vi.setSystemTime(new Date(secondAt(second)));
  appendAuditEvents(db, [{ tenantId: 'tenant-a', actor, op, targetId }]);
}

const targetsOf = (page: AuditPage): string[] => page.items.map((row) => row.targetId ?? '');

interface PageFilter {
  op?: AuditOp;
  since?: string;
}

async function readOn(
  ctx: FullContext,
  limit: number,
  filter: PageFilter = {},
  first?: AuditPage,
): Promise<string[][]> {
  const read: string[][] = [];
  let page = first ?? (await auditPage(ctx, { ...filter, limit }));
  for (let turn = 0; turn < 60; turn++) {
    read.push(targetsOf(page));
    if (page.nextCursor === null) return read;
    page = await auditPage(ctx, { ...filter, limit, cursor: page.nextCursor });
  }
  throw new Error(`no last page after 60 pages of ${limit}`);
}

function countingReads(ctx: FullContext) {
  const reads: number[] = [];
  const auditLog = {
    listAuditEvents: async (query: QueryAuditOptions) => {
      const rows = await ctx.store.auditLog.listAuditEvents(query);
      reads.push(rows.length);
      return rows;
    },
  };
  const counted = { ...ctx, store: { ...ctx.store, auditLog } } satisfies FullContext;
  return { ctx: counted, reads };
}

const decodedText = (cursor: string | null): string => Buffer.from(cursor ?? '', 'base64url').toString('latin1');

const rowAt = (second: number, id: number, targetId: string): AuditEvent => ({
  id,
  ts: secondAt(second),
  tenantId: 'tenant-a',
  actor: OWN,
  op: 'remember',
  targetId,
  metadata: {},
});

function serving(ctx: FullContext, rows: readonly AuditEvent[]) {
  const auditLog = {
    listAuditEvents: async ({ after, limit }: QueryAuditOptions) => {
      const from = after === undefined ? 0 : rows.findIndex((row) => row.ts === after.key && row.id === after.id) + 1;
      return rows.slice(from, limit === undefined ? undefined : from + limit);
    },
  };
  return { ...ctx, store: { ...ctx.store, auditLog } } satisfies FullContext;
}

describe('api domain — archive_raw / auth / audit', () => {
  let home: string;

  beforeEach(() => {
    home = makeRoot('api-aux');
  });

  it('rawArchive moves a kind=raw row into raw_archive and removes it from memories', async () => {
    // createMemory defaults to distilled, but archiveRawMemory only accepts
    // kind='raw'. Insert a raw row directly via SQL to seed the test.
    const db = openHippoDb(home);
    let rawId: string;
    try {
      rawId = `mem_raw_${Math.random().toString(36).slice(2, 10)}`;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO memories(
           id, created, last_retrieved, retrieval_count, strength, half_life_days, layer,
           tags_json, emotional_valence, schema_fit, source, outcome_score,
           outcome_positive, outcome_negative,
           conflicts_with_json, pinned, confidence, content,
           parents_json, starred,
           valid_from, kind, tenant_id, updated_at
         ) VALUES (?, ?, ?, 0, 0.5, 30, 'episodic',
                   '[]', 0, 0, 'manual', 0,
                   0, 0,
                   '[]', 0, 'verified', 'raw-payload-canary',
                   '[]', 0,
                   ?, 'raw', 'default', datetime('now'))`,
      ).run(rawId, now, now, now);
    } finally {
      closeHippoDb(db);
    }

    const result = await rawArchive(
      apiCtx(home, 'default', { subject: 'api_key:hk_archive', role: 'admin' }),
      rawId,
      'gdpr-request',
    );
    expect(result.ok).toBe(true);
    expect(result.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Row should be gone from memories, snapshot present in raw_archive,
    // and an archive_raw audit event with the supplied actor.
    const db2 = openHippoDb(home);
    try {
      const stillThere = db2.prepare(`SELECT id FROM memories WHERE id = ?`).get(rawId);
      expect(stillThere).toBeUndefined();

      // SAFETY: the db driver's .get() returns `unknown`; the row shape is guaranteed
      // by the `SELECT memory_id, reason, archived_by` projection above (undefined if absent).
      const archived = db2
        .prepare(`SELECT memory_id, reason, archived_by FROM raw_archive WHERE memory_id = ?`)
        .get(rawId) as { memory_id: string; reason: string; archived_by: string } | undefined;
      expect(archived?.memory_id).toBe(rawId);
      expect(archived?.reason).toBe('gdpr-request');
      expect(archived?.archived_by).toBe('api_key:hk_archive');

      const events = listAuditEvents(db2, { tenantId: 'default', op: 'archive_raw' });
      expect(events.length).toBe(1); // not double-emitted
      expect(events[0]!.actor).toBe('api_key:hk_archive');
      expect(events[0]!.targetId).toBe(rawId);
    } finally {
      closeHippoDb(db2);
    }
  });

  it('authCreate + authList + authRevoke flow with cross-tenant guard', async () => {
    const ctxA: FullContext = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
    const ctxB: FullContext = apiCtx(home, 'tenant-b', { subject: 'cli', role: 'admin' });

    const k1 = await authCreate(ctxA, { label: 'first' });
    expect(k1.keyId).toMatch(/^hk_/);
    expect(k1.plaintext).toContain(`${k1.keyId}.`);
    expect(k1.tenantId).toBe('tenant-a');

    const k2 = await authCreate(ctxA, { label: 'second' });
    const kOther = await authCreate(ctxB, { label: 'other-tenant' });

    // List active for tenant-a sees k1 + k2 only (not kOther).
    const activeA = await authListRows(ctxA, { active: true });
    const activeIds = activeA.map((r) => r.key.keyId).sort();
    expect(activeIds).toEqual([k1.keyId, k2.keyId].sort());

    // Revoke k2 as tenant-a.
    const revoked = await authRevoke(ctxA, k2.keyId);
    expect(revoked.ok).toBe(true);
    expect(revoked.revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // After revoke: active = [k1], all = [k1, k2].
    const activeAfter = await authListRows(ctxA, { active: true });
    expect(activeAfter.map((r) => r.key.keyId)).toEqual([k1.keyId]);
    const allAfter = await authListRows(ctxA, { active: false });
    expect(allAfter.map((r) => r.key.keyId).sort()).toEqual([k1.keyId, k2.keyId].sort());

    // Cross-tenant revoke must be rejected with the same "not found" message
    // as a missing key, so caller cannot probe other tenants' key_ids.
    await expect(authRevoke(ctxA, kOther.keyId)).rejects.toThrow(/Unknown key_id/);

    // kOther must still be active on tenant-b.
    const activeB = await authListRows(ctxB, { active: true });
    expect(activeB.map((r) => r.key.keyId)).toEqual([kOther.keyId]);

    // Audit: the auth_revoke event uses the KEY's tenant, not ctx.tenantId.
    // Here ctx.tenantId === key.tenant_id (both tenant-a) so the check is
    // implicit; the cross-tenant case throws before audit and so leaves no
    // audit trail.
    const db = openHippoDb(home);
    try {
      const aEvents = listAuditEvents(db, { tenantId: 'tenant-a', op: 'auth_revoke' });
      expect(aEvents.length).toBe(1);
      expect(aEvents[0]!.targetId).toBe(k2.keyId);

      const bEvents = listAuditEvents(db, { tenantId: 'tenant-b', op: 'auth_revoke' });
      expect(bEvents.length).toBe(0);
    } finally {
      closeHippoDb(db);
    }
  });

  it('an admin who signed in gets a key with an end date and none without one, and the local command still can', async () => {
    const signedIn = apiCtx(home, 'tenant-a', { subject: 'ann', role: 'admin', viaAuthResolver: true });
    const refused = authCreate(signedIn, { label: 'for good', noExpiry: true });
    await expect(refused).rejects.toThrow(BadRequestError);
    await expect(refused).rejects.toThrow('a key made through a sign-in needs an end date');
    expect((await authCreate(signedIn, { label: 'a month', ttlDays: 30 })).expiresAt).not.toBeNull();
    const local = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
    expect((await authCreate(local, { label: 'for good', noExpiry: true })).expiresAt).toBeNull();
  });

  it('a revoked key stops verifying on the very next check, and every other key keeps verifying', async () => {
    const ctx = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
    const verifier = new KeyVerifier();
    const drawn = arr(pick(['check', 'revoke 0', 'revoke 1']), 0, 4);
    await forAll(0x5808, 3, drawn, async (steps) => {
      const keys = [await authCreate(ctx, { label: 'first' }), await authCreate(ctx, { label: 'second' })];
      const revoked = new Set<number>();
      for (const [n, step] of ['check', ...steps, 'revoke 0', 'check'].entries()) {
        if (step === 'check') {
          const usable = await Promise.all(
            keys.map(async (key) => (await verifier.verify(key.plaintext, ctx.store)) !== null),
          );
          expect({ n, usable }).toEqual({ n, usable: keys.map((_, i) => !revoked.has(i)) });
          continue;
        }
        const i = Number(step.slice(-1));
        if (revoked.has(i)) continue;
        await authRevoke(ctx, keys[i]!.keyId);
        revoked.add(i);
      }
    });
  });

  it('auditList scopes to ctx.tenantId and filters by op', async () => {
    // Seed events directly so the test is independent of remember/recall.
    const db = openHippoDb(home);
    try {
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'cli', op: 'remember', targetId: 'a1' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'cli', op: 'forget', targetId: 'a2' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-b', actor: 'cli', op: 'remember', targetId: 'b1' }]);
    } finally {
      closeHippoDb(db);
    }

    const aAll = await auditList(apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' }), {});
    expect(aAll.length).toBe(2);
    expect(aAll.every((e) => e.tenantId === 'tenant-a')).toBe(true);

    const aRemember = await auditList(apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' }), { op: 'remember' });
    expect(aRemember.length).toBe(1);
    expect(aRemember[0]!.targetId).toBe('a1');

    const bAll = await auditList(apiCtx(home, 'tenant-b', { subject: 'cli', role: 'admin' }), {});
    expect(bAll.length).toBe(1);
    expect(bAll[0]!.targetId).toBe('b1');
  });

  it('auditList reads a since with no zone as UTC, as it reads a date alone', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    const ctx = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
    const db = openHippoDb(home);
    try {
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'cli', op: 'remember', targetId: 'a1' }]);
    } finally {
      closeHippoDb(db);
    }
    const [row] = await auditList(ctx, {});
    const at = (ms: number) => new Date(Date.parse(row!.ts) + ms).toISOString().replace('Z', '');
    expect(await auditList(ctx, { since: at(-60_000) })).toHaveLength(1);
    expect(await auditList(ctx, { since: at(60_000) })).toEqual([]);
  });

  it('auditList gives a member or viewer only the rows its own subject wrote', async () => {
    const db = openHippoDb(home);
    try {
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'api_key:m1', op: 'remember', targetId: 'a1' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'api_key:m2', op: 'remember', targetId: 'a2' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'viewer-1', op: 'recall', targetId: 'a3' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-a', actor: 'cli', op: 'forget', targetId: 'a4' }]);
      appendAuditEvents(db, [{ tenantId: 'tenant-b', actor: 'api_key:m1', op: 'remember', targetId: 'b1' }]);
    } finally {
      closeHippoDb(db);
    }

    const member = apiCtx(home, 'tenant-a', { subject: 'api_key:m1', role: 'member' });
    expect((await auditList(member, {})).map((e) => e.targetId)).toEqual(['a1']);

    const viewer = apiCtx(home, 'tenant-a', { subject: 'viewer-1', role: 'viewer' });
    expect((await auditList(viewer, {})).map((e) => e.targetId)).toEqual(['a3']);

    const admin = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
    expect((await auditList(admin, {})).map((e) => e.targetId)).toEqual(['a4', 'a3', 'a2', 'a1']);

    const rowByM2 = (await auditList(admin, {})).find((e) => e.targetId === 'a2')!;
    const ownRow = (await auditList(member, {}))[0]!;
    const rowInB = (await auditList(apiCtx(home, 'tenant-b', { subject: 'api_key:m1', role: 'member' }), {}))[0]!;
    const answering = (rows: AuditEvent[]) => ({
      ...member,
      store: { ...member.store, auditLog: { listAuditEvents: async () => rows } },
    });
    for (const rows of [
      [rowByM2],
      [ownRow, rowByM2],
      [rowByM2, ownRow],
      [rowInB],
      [ownRow, rowInB],
      [rowInB, ownRow],
    ]) {
      await expect(auditList(answering(rows), {})).rejects.toThrow('audit store ignored the actor or tenant filter');
    }
    expect(await auditList(answering([ownRow]), {})).toEqual([ownRow]);
  });

  it('auditPage reads on from the last row shown when its caller writes a row at the cursor timestamp between two pages, on the member and the admin path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      for (const target of ['A', 'B', 'C']) appendAt(db, 5, OWN, target);
      const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
      const admin = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
      const firstMember = await auditPage(member, { limit: 1 });
      const firstAdmin = await auditPage(admin, { limit: 1 });
      expect(targetsOf(firstMember)).toEqual(['C']);
      appendAt(db, 5, OWN, 'D');
      const memberRows = (await readOn(member, 1, {}, firstMember)).flat();
      const adminRows = (await readOn(admin, 1, {}, firstAdmin)).flat();
      expect(memberRows).toEqual(['C', 'B', 'A']);
      expect(adminRows).toEqual(memberRows);
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage pages a member through its own rows at limits 1, 2 and 3, rows of one timestamp split across pages and other actors between them, with and without op and since', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      const groups: readonly (readonly [number, readonly (readonly [string, AuditOp])[]])[] = [
        [1, [['g1', 'remember']]],
        [
          2,
          [
            ['a1', 'remember'],
            ['a2', 'forget'],
            ['a3', 'remember'],
          ],
        ],
        [
          4,
          [
            ['b1', 'remember'],
            ['b2', 'forget'],
            ['b3', 'remember'],
            ['b4', 'forget'],
            ['b5', 'remember'],
          ],
        ],
      ];
      for (const [second, rows] of groups) {
        for (const [target, op] of rows) {
          appendAt(db, second, 'cli', `x-${target}`, op === 'remember' ? 'forget' : 'remember');
          appendAt(db, second, OWN, target, op);
        }
        appendAt(db, second + 1, 'cli', `after-${second}`);
      }
      const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
      const cases: readonly (readonly [PageFilter, readonly string[]])[] = [
        [{}, ['b5', 'b4', 'b3', 'b2', 'b1', 'a3', 'a2', 'a1', 'g1']],
        [{ op: 'forget' }, ['b4', 'b2', 'a2']],
        [{ op: 'remember' }, ['b5', 'b3', 'b1', 'a3', 'a1', 'g1']],
        [{ since: secondAt(2) }, ['b5', 'b4', 'b3', 'b2', 'b1', 'a3', 'a2', 'a1']],
        [{ op: 'forget', since: secondAt(2) }, ['b4', 'b2', 'a2']],
        [{ op: 'remember', since: secondAt(4) }, ['b5', 'b3', 'b1']],
      ];
      for (const [filter, expected] of cases) {
        for (const limit of [1, 2, 3]) {
          const read = await readOn(member, limit, filter);
          expect(read.flat()).toEqual(expected);
          for (const page of read.slice(0, -1)) expect(page).toHaveLength(limit);
        }
      }
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage makes one store read of limit + 1 rows for each page, deep inside a group of 2,002 own rows at one timestamp', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      vi.setSystemTime(new Date(secondAt(5)));
      const rows = Array.from({ length: 2002 }, (_, i) => ({
        tenantId: 'tenant-a',
        actor: OWN,
        op: 'remember' as const,
        targetId: `t${i}`,
      }));
      appendAuditEvents(db, rows);
      const { ctx, reads } = countingReads(apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' }));
      const first = await auditPage(ctx, { limit: 1 });
      const second = await auditPage(ctx, { limit: 1, cursor: first.nextCursor });
      const wide = await auditPage(ctx, { limit: 1500, cursor: second.nextCursor });
      const deep = await auditPage(ctx, { limit: 1, cursor: wide.nextCursor });
      expect([first, second, deep].map(targetsOf)).toEqual([['t2001'], ['t2000'], ['t499']]);
      expect(wide.items).toHaveLength(1500);
      expect(reads).toEqual([2, 2, 1501, 2].map(auditRowsRead));
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage refuses a cursor it did not seal for the caller with a BadRequestError and reads no row', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      for (const target of ['A', 'B', 'C']) appendAt(db, 5, OWN, target);
      const member = countingReads(apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' }));
      const admin = countingReads(apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' }));
      const sealed = (await auditPage(member.ctx, { limit: 1 })).nextCursor ?? '';
      const adminCursor = (await auditPage(admin.ctx, { limit: 1 })).nextCursor ?? '';
      const last = (await auditList(admin.ctx, { limit: 1 }))[0];
      const position = { key: secondAt(5), id: last?.id ?? 0 };
      member.reads.length = 0;
      admin.reads.length = 0;
      const refused: readonly (readonly [typeof member, string])[] = [
        ...Array.from({ length: Buffer.from(sealed, 'base64url').length }, (_, i): [typeof member, string] => [
          member,
          withByteChanged(sealed, i),
        ]),
        [member, adminCursor],
        [admin, sealed],
        [member, sealCursor(position, randomBytes(32))],
        [member, ''],
        [member, 'AAAA'],
      ];
      for (const [who, cursor] of refused) {
        await expect(auditPage(who.ctx, { limit: 1, cursor })).rejects.toBeInstanceOf(BadRequestError);
      }
      expect(member.reads).toEqual([]);
      expect(admin.reads).toEqual([]);
      expect(targetsOf(await auditPage(member.ctx, { limit: 1, cursor: sealed }))).toEqual(['B']);
      expect(targetsOf(await auditPage(member.ctx, { limit: 5, cursor: sealCursor(position) }))).toEqual(['B', 'A']);
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage seals a member cursor to one length whatever the digit count of the audit id', async () => {
    const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
    const cursorAt = async (id: number): Promise<string> => {
      const page = await auditPage(serving(member, [rowAt(5, id, 'B'), rowAt(4, 1, 'A')]), { limit: 1 });
      expect(page.nextCursor).not.toBeNull();
      return page.nextCursor ?? '';
    };
    for (const [low, high] of [
      [9, 10],
      [99_999, 100_000],
      [1, Number.MAX_SAFE_INTEGER],
    ]) {
      const [short, long] = [await cursorAt(low!), await cursorAt(high!)];
      expect(short.length).toBeGreaterThan(40);
      expect(long.length).toBe(short.length);
    }
  });

  it('sealCursor seals one position twice to two different strings under two different nonces', () => {
    const NONCE_BYTES = 12;
    const position = { key: secondAt(5), id: 7 };
    const [first, second] = [sealCursor(position), sealCursor(position)] as const;
    const nonceOf = (cursor: string): string =>
      Buffer.from(cursor, 'base64url').subarray(0, NONCE_BYTES).toString('hex');
    expect(first).not.toBe(second);
    expect(nonceOf(first)).toHaveLength(NONCE_BYTES * 2);
    expect(nonceOf(first)).not.toBe(nonceOf(second));
  });

  it('auditPage gives a member a cursor for a boundary row with audit id 0 and follows it to the next page, as it does an admin', async () => {
    const rows = [rowAt(5, 0, 'B'), rowAt(4, 7, 'A')];
    const member = serving(apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' }), rows);
    const admin = serving(apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' }), rows);
    const first = await auditPage(member, { limit: 1 });
    expect(first.nextCursor).not.toBeNull();
    expect(await readOn(member, 1, {}, first)).toEqual([['B'], ['A']]);
    expect(await readOn(admin, 1)).toEqual([['B'], ['A']]);
  });

  it('auditPage sends a member no audit id in a row or in a cursor, and an admin both', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      db.prepare(
        'INSERT INTO audit_log (id, ts, tenant_id, actor, op, target_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(7_654_320, secondAt(0), 'tenant-z', 'cli', 'remember', 'seed', '{}');
      for (const target of ['A', 'B', 'C', 'D', 'E']) appendAt(db, 5, OWN, target);
      const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
      const admin = apiCtx(home, 'tenant-a', { subject: 'cli', role: 'admin' });
      const ids = (await auditList(admin, {})).map((row) => row.id);
      expect(ids).toHaveLength(5);
      expect(ids.every((id) => id > 7_654_320)).toBe(true);

      const cursors: string[] = [];
      let page = await auditPage(member, { limit: 2 });
      for (let turn = 0; turn < 10; turn++) {
        for (const row of page.items) expect(Object.keys(row)).not.toContain('id');
        if (page.nextCursor === null) break;
        cursors.push(page.nextCursor);
        page = await auditPage(member, { limit: 2, cursor: page.nextCursor });
      }
      expect(cursors).toHaveLength(2);
      for (const cursor of cursors) {
        for (const id of ids) expect(decodedText(cursor)).not.toContain(String(id));
      }

      const adminPage = await auditPage(admin, { limit: 2 });
      const adminLast = adminPage.items[1];
      expect(adminPage.items.every((row) => Number.isInteger(row.id))).toBe(true);
      expect(decodedText(adminPage.nextCursor)).toContain(String(adminLast?.id));
      expect(JSON.parse(decodedText(adminPage.nextCursor))).toEqual([adminLast?.ts, adminLast?.id]);
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });
});
