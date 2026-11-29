import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import { parseCursor } from '../../src/api/cursor.js';
import { auditRowsRead } from '../../src/base/ports/store/audit.js';
import type { JsonValue } from '../../src/base/util/json.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import type { KeysetPosition } from '../../src/base/util/keyset.js';
import { MAX_AUDIT_LIMIT } from '../../src/base/util/limits.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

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

  afterEach(() => {
    vi.unstubAllEnvs();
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

  it('forget deletes the row and audits with the supplied actor', async () => {
    const { id } = await remember(apiCtx(home, 'default', { subject: 'cli', role: 'admin' }), {
      content: 'forget-me-please',
    });
    expect(readEntry(home, id)?.id).toBe(id);

    const result = await forget(apiCtx(home, 'default', { subject: 'api_key:hk_forget', role: 'admin' }), id);
    expect(result).toEqual({ ok: true, id });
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

function appendAt(db: DatabaseSyncLike, second: number, actor: string, targetId: string): void {
  vi.setSystemTime(new Date(secondAt(second)));
  appendAuditEvents(db, [{ tenantId: 'tenant-a', actor, op: 'remember', targetId }]);
}

const targetsOf = (page: AuditPage): string[] => page.items.map((row) => row.targetId ?? '');

const cursorOf = (page: AuditPage): JsonValue | null =>
  page.nextCursor === null ? null : JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8'));

async function readOn(ctx: FullContext, limit: number, first?: AuditPage): Promise<string[][]> {
  const read: string[][] = [];
  let page = first ?? (await auditPage(ctx, { limit }));
  for (let turn = 0; turn < 60; turn++) {
    read.push(targetsOf(page));
    if (page.nextCursor === null) return read;
    page = await auditPage(ctx, { limit, after: parseCursor(page.nextCursor, 'string', 'integer') });
  }
  throw new Error(`no last page after 60 pages of ${limit}`);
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
      const memberRows = (await readOn(member, 1, firstMember)).flat();
      const adminRows = (await readOn(admin, 1, firstAdmin)).flat();
      expect(memberRows).toEqual(['C', 'B', 'A']);
      expect(adminRows).toEqual(memberRows);
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage ends a page on the oldest row of a timestamp with a cursor that starts the next page at the next older timestamp', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      appendAt(db, 4, OWN, 'Y');
      appendAt(db, 5, OWN, 'A');
      appendAt(db, 5, 'cli', 'o1');
      appendAt(db, 5, OWN, 'B');
      appendAt(db, 6, OWN, 'X');
      const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
      const first = await auditPage(member, { limit: 3 });
      expect(targetsOf(first)).toEqual(['X', 'B', 'A']);
      expect(cursorOf(first)).toEqual([secondAt(5), 0]);
      const after = parseCursor(first.nextCursor, 'string', 'integer');
      const next = await auditPage(member, { limit: 3, after });
      expect(targetsOf(next)).toEqual(['Y']);
      expect(next.nextCursor).toBeNull();
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage pages a member through groups of 1, 3 and 5 own rows with other actors between them, each own row once and in order', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      const groups: readonly (readonly [number, readonly string[]])[] = [
        [1, ['g1']],
        [2, ['a1', 'a2', 'a3']],
        [4, ['b1', 'b2', 'b3', 'b4', 'b5']],
      ];
      for (const [second, targets] of groups) {
        for (const target of targets) {
          appendAt(db, second, 'cli', `x-${target}`);
          appendAt(db, second, OWN, target);
        }
        appendAt(db, second + 1, 'cli', `after-${second}`);
      }
      const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
      const expected = ['b5', 'b4', 'b3', 'b2', 'b1', 'a3', 'a2', 'a1', 'g1'];
      for (const limit of [1, 2, 3]) {
        const read = await readOn(member, limit);
        expect(read.flat()).toEqual(expected);
        for (const page of read.slice(0, -1)) expect(page).toHaveLength(limit);
      }
    } finally {
      vi.useRealTimers();
      closeHippoDb(db);
    }
  });

  it('auditPage reads a timestamp group of more than one store read, resuming and counting from the real position of the last row read', async () => {
    const newer = secondAt(8);
    const older = secondAt(7);
    const group = MAX_AUDIT_LIMIT + 2;
    const held: AuditEvent[] = Array.from({ length: group + 3 }, (_, i) => ({
      id: group + 3 - i,
      ts: i < group ? newer : older,
      tenantId: 'tenant-a',
      actor: OWN,
      op: 'remember',
      targetId: `t${i}`,
      metadata: {},
    }));
    const reads: (KeysetPosition | undefined)[] = [];
    const store = {
      listAuditEvents: async (query: { after?: KeysetPosition; limit?: number }) => {
        reads.push(query.after);
        const after = query.after;
        const below = held.filter(
          (row) => after === undefined || row.ts < after.key || (row.ts === after.key && row.id < Number(after.id)),
        );
        return below.slice(0, auditRowsRead(query.limit));
      },
    };
    const member = apiCtx(home, 'tenant-a', { subject: OWN, role: 'member' });
    const ctx = { ...member, store: { ...member.store, auditLog: store } };

    const page = await auditPage(ctx, { limit: 3, after: { key: newer, id: MAX_AUDIT_LIMIT } });

    expect(targetsOf(page)).toEqual(['t2', 't3', 't4']);
    expect(page.items.every((row) => !('id' in row))).toBe(true);
    expect(cursorOf(page)).toEqual([newer, group - 5]);
    expect(reads.slice(0, 3)).toEqual([
      { key: newer, id: Number.MAX_SAFE_INTEGER },
      { key: newer, id: held[MAX_AUDIT_LIMIT]?.id },
      { key: newer, id: held[4]?.id },
    ]);
    expect(reads.length).toBeGreaterThan(3);
  });
});
