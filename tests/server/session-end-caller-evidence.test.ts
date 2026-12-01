import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sessionEndHandoffForCaller, type JsonValue } from '../../src/server.js';
import { blockHash } from '../../src/base/util/token-text.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import {
  PROJECT,
  SHARED_REACH,
  STATE,
  TENANT,
  owned,
  root,
  useCallerStore,
  withDb,
} from '../_helpers/compaction-callers.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

useCallerStore();

const BLOCK_A = blockHash('a block the owner sent');
const BLOCK_B = blockHash('another block the owner sent');
const REF_1 = 'github://acme/api/pull/1';
const REF_2 = 'github://ghe.example.com/acme/api/pull/2';

let stderr: string[];

beforeEach(() => {
  fs.writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ sharedStore: true, deliveryLedger: { enabled: true } }),
  );
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

let tick = 0;

const at = (n: number): string => new Date(Date.now() - 3_600_000 + n * 10_000).toISOString();

function sent(emittedHash: string, sessionId = 'sA'): number {
  tick += 1;
  return withDb((db) =>
    Number(
      db
        .prepare(
          `INSERT INTO delivery_events (ts, ledger_version, tenant_id, runtime, event_type, surface, store_hash,
             write_store, session_id, session_state, block_state, turn_seq, emitted_hash)
           VALUES (?, 4, ?, 'claude-code', 'prompt-submit', 'hook', 'h', 'local', ?, 'payload', 'sent', ?, ?)`,
        )
        .run(at(tick), TENANT, sessionId, tick, emittedHash).lastInsertRowid,
    ),
  );
}

interface LinkRow {
  event_type: string;
  artifact_ref: string | null;
  confirms_event_id: number | null;
  duplicate_of: number | null;
}

const evidenceRows = (): LinkRow[] =>
  withDb(
    (db: DatabaseSyncLike) =>
      // SAFETY: the SELECT names exactly LinkRow's four columns.
      db
        .prepare(
          `SELECT event_type, artifact_ref, confirms_event_id, duplicate_of FROM delivery_events
           WHERE event_type IN ('session-link', 'delivery-confirm') ORDER BY id`,
        )
        .all() as LinkRow[],
  );

interface RuntimeRow {
  runtime: string;
}

const evidenceRuntimes = (): string[] =>
  withDb((db: DatabaseSyncLike) =>
    // SAFETY: the SELECT names exactly RuntimeRow's one column.
    (
      db
        .prepare(
          `SELECT runtime FROM delivery_events WHERE event_type IN ('session-link', 'delivery-confirm') ORDER BY id`,
        )
        .all() as RuntimeRow[]
    ).map((r) => r.runtime),
  );

type EndExtra = { links?: unknown; seen?: unknown; payload?: Record<string, JsonValue> };

const end = (ctx: Parameters<typeof sessionEndHandoffForCaller>[0], extra: EndExtra = {}) =>
  // SAFETY: a forwarded body is JSON a sender built, so a test sends the fields as any sender might.
  sessionEndHandoffForCaller(ctx, {
    sessionId: 'sA',
    project: PROJECT,
    workingState: STATE,
    evidence: null,
    ...(extra as { links?: string[]; seen?: string[]; payload?: Record<string, JsonValue> }),
  });

describe('sessionEndHandoffForCaller with links and seen blocks', () => {
  it("books the session's pull request links and confirms the rows whose blocks the host showed", async () => {
    sent(BLOCK_A);
    const b = sent(BLOCK_B);
    expect(await end(owned('alice'), { links: [REF_1, REF_2], seen: [BLOCK_B] })).toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 2,
      confirmed: 1,
      dropped: 0,
    });
    expect(evidenceRows()).toEqual([
      { event_type: 'session-link', artifact_ref: REF_1, confirms_event_id: null, duplicate_of: null },
      { event_type: 'session-link', artifact_ref: REF_2, confirms_event_id: null, duplicate_of: null },
      { event_type: 'delivery-confirm', artifact_ref: null, confirms_event_id: b, duplicate_of: null },
    ]);
  });

  it('a retry books only duplicate rows and counts nothing again', async () => {
    sent(BLOCK_A);
    await end(owned('alice'), { links: [REF_1], seen: [BLOCK_A] });
    expect(await end(owned('alice'), { links: [REF_1], seen: [BLOCK_A] })).toMatchObject({
      handoffWritten: false,
      linksBooked: 0,
      confirmed: 0,
    });
    expect(evidenceRows().map((r) => r.duplicate_of === null)).toEqual([true, true, false, false]);
  });

  it('drops and counts a bad ref, a bad hash and items past the caps, and never answers 400', async () => {
    sent(BLOCK_A);
    const badLinks = [
      'https://github.com/acme/api/pull/3',
      'github://acme/api/issue/4',
      'github://acme/api/pull/1/review_comment/2',
      'github://acme/../pull/5',
      'github://Acme/api/pull/06',
      `github://${'h'.repeat(600)}.example.com/acme/api/pull/7`,
      42,
      { toString: 1 },
      null,
    ];
    const badSeen = ['zz', BLOCK_A.toUpperCase(), 7, `${BLOCK_A}0`];
    const result = await end(owned('alice'), { links: [REF_1, REF_1, ...badLinks], seen: [BLOCK_A, ...badSeen] });
    expect(result).toMatchObject({ handoffWritten: true, linksBooked: 1, confirmed: 1 });
    expect(result.dropped).toBe(badLinks.length + badSeen.length);

    const many = Array.from({ length: 101 }, (_, i) => `github://acme/api/pull/${i + 10}`);
    const seenMany = Array.from({ length: 1001 }, () => BLOCK_B);
    const capped = await end(owned('alice'), { links: many, seen: seenMany });
    expect([capped.linksBooked, capped.dropped]).toEqual([100, 2]);
    expect(await end(owned('alice'), { links: 'github://acme/api/pull/1', seen: { 0: BLOCK_A } })).toMatchObject({
      dropped: 2,
      linksBooked: 0,
      confirmed: 0,
    });
  });

  it('stores only github:// pull refs, never the text a sender put in links', async () => {
    const raw = ['opened https://github.com/acme/api/pull/5 for review', 'gh pr create --fill', REF_1];
    await end(owned('alice'), { links: raw });
    expect(evidenceRows().map((r) => r.artifact_ref)).toEqual([REF_1]);
    const stored = withDb((db) => JSON.stringify(db.prepare('SELECT * FROM delivery_events').all()));
    expect(stored).not.toContain('https://');
    expect(stored).not.toContain('gh pr create');
  });

  it('a store with no ledger group still writes the handoff and closes the snapshot', async () => {
    const ctx = owned('alice');
    const { ledger: _ledger, ...store } = ctx.store;
    await expect(end({ ...ctx, store, reach: SHARED_REACH }, { links: [REF_1], seen: [BLOCK_A] })).resolves.toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 0,
      confirmed: 0,
      dropped: 0,
    });
    expect(evidenceRows()).toEqual([]);
  });

  it('a write fault never fails the session end', async () => {
    sent(BLOCK_A);
    withDb((db) =>
      db.exec(
        `CREATE TRIGGER no_evidence BEFORE INSERT ON delivery_events WHEN NEW.event_type = 'session-link'
         BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      ),
    );
    await expect(end(owned('alice'), { links: [REF_1], seen: [BLOCK_A] })).resolves.toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 0,
      confirmed: 0,
      dropped: 0,
    });
    expect(stderr.filter((l) => l.includes('session evidence: a ledger write failed'))).toHaveLength(1);
  });

  it('a sender that sends neither field books nothing and gives no canary warning', async () => {
    sent(BLOCK_A);
    expect(await end(owned('alice'))).toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 0,
      confirmed: 0,
      dropped: 0,
    });
    expect(evidenceRows()).toEqual([]);
    expect(stderr.join('')).not.toContain('session evidence');
  });

  it('drops and counts a ref whose host is not a plain host name', async () => {
    const odd = [
      'github://ghe_x.example.com/acme/api/pull/3',
      'github://ghe.example.com:8443/acme/api/pull/4',
      'github://ghe example.com/acme/api/pull/5',
      'github://GHE.example.com/acme/api/pull/6',
    ];
    const result = await end(owned('alice'), { links: [REF_2, ...odd] });
    expect(result).toMatchObject({ linksBooked: 1, dropped: odd.length });
    expect(evidenceRows().map((r) => r.artifact_ref)).toEqual([REF_2]);
  });

  it('stamps the runtime the session-end payload shows, and unknown with no payload', async () => {
    await end(owned('alice'), { links: [REF_1], payload: { session_id: 'sA', hook_event_name: 'SessionEnd' } });
    await end(owned('alice'), { links: ['github://acme/api/pull/7'] });
    expect(evidenceRuntimes()).toEqual(['claude-code', 'unknown']);
  });

  it('a folder lookup that rejects logs one line and still returns the close result', async () => {
    sent(BLOCK_A);
    const { reach: _reach, ...ctx } = owned('alice');
    const folderFiles = { ...ctx.store.folderFiles, home: () => Promise.reject(new Error('no home')) };
    const faulty = { ...ctx, store: { ...ctx.store, folderFiles } };
    await expect(end(faulty, { links: [REF_1], seen: [BLOCK_A] })).resolves.toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 0,
      confirmed: 0,
      dropped: 0,
    });
    expect(evidenceRows()).toEqual([]);
    expect(stderr.filter((l) => l.includes('caller session end'))).toHaveLength(1);
    expect(stderr.filter((l) => l.includes('caller session end: session evidence not booked'))).toHaveLength(1);
  });

  it('a folder config that cannot be read logs one line and still returns the close result', async () => {
    sent(BLOCK_A);
    const { reach: _reach, ...ctx } = owned('alice');
    fs.writeFileSync(path.join(root, 'config.json'), '{ not json');
    await expect(end(ctx, { links: [REF_1], seen: [BLOCK_A] })).resolves.toEqual({
      handoffWritten: true,
      snapshotsClosed: 0,
      linksBooked: 0,
      confirmed: 0,
      dropped: 0,
    });
    expect(evidenceRows()).toEqual([]);
    expect(stderr.filter((l) => l.includes('caller session end'))).toHaveLength(1);
    expect(stderr.filter((l) => l.includes('caller session end: session evidence not booked'))).toHaveLength(1);
  });

  it('an entry context with no reach books in the store its own folder and config name', async () => {
    const b = sent(BLOCK_B);
    const { reach: _reach, ...ctx } = owned('alice');
    expect(await end(ctx, { links: [REF_1], seen: [BLOCK_B] })).toMatchObject({ linksBooked: 1, confirmed: 1 });
    expect(evidenceRows()).toEqual([
      { event_type: 'session-link', artifact_ref: REF_1, confirms_event_id: null, duplicate_of: null },
      { event_type: 'delivery-confirm', artifact_ref: null, confirms_event_id: b, duplicate_of: null },
    ]);
  });
});
