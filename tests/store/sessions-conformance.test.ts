// Sessions answers: snapshots and handoffs under continuity keys,
// events, the session-end handoff, working memory and the session-owner binding.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type { SessionHandoff } from '../../src/base/session/handoff.js';
import { SNAPSHOT_CLOSE_STATUSES, type SnapshotInput } from '../../src/base/ports/store/sessions.js';
import type { ContinuityKey } from '../../src/base/ports/store/types.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import { makeRoot } from '../_helpers/make-root.js';
import { forAll, just, map, oneOf, str } from '../_helpers/property.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
const ALICE: ContinuityKey = { owner: 'alice', project: ['proj'] };
const BOB: ContinuityKey = { owner: 'bob', project: ['proj', 'other'] };
const PARTIAL: ContinuityKey = { owner: '', project: ['proj'] };

let fixture: TwoTenantFixture;

beforeAll(() => {
  fixture = seedTwoTenants();
});

afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));

afterEach(() => vi.useRealTimers());

/** Each call one second after the one before, so the store stamps known times and orders rows by them. */
async function conforms(calls: readonly GroupCall<'sessions', unknown>[]) {
  const timed = calls.map((call, i): GroupCall<'sessions', unknown> => (group, store) => {
    vi.setSystemTime(START + i * 1000);
    return call(group, store);
  });
  const sqlite = await runOnFixture(fixture, 'sessions', timed);
  return sqlite.outcomes;
}

const snap = (task: string, session: string | null, over: Partial<SnapshotInput> = {}): SnapshotInput => ({
  task,
  summary: `${task} summary`,
  nextStep: `${task} next`,
  sessionId: session,
  ...over,
});

const handoff = (sessionId: string, summary: string, over: Partial<SessionHandoff> = {}) => ({
  version: 1 as const,
  sessionId,
  summary,
  ...over,
});

describe('Sessions snapshot close', () => {
  const T = 'default';
  const SEEDED_AT = '2026-02-01T00:00:00.000Z';
  // The snapshot rows as one JSON text, so a read of them needs no row type.
  const rowsOf = (root: string, columns = 'id, task, status, updated_at'): string =>
    onHandle(root, (db) =>
      String(
        db
          .prepare(
            `SELECT json_group_array(json_array(${columns})) AS rows FROM (SELECT * FROM task_snapshots ORDER BY id)`,
          )
          .get()?.rows,
      ),
    );
  // The port never leaves a snapshot without a successor in a status but its own, so the seed names the row.
  const seedRow = (root: string, status: string): void =>
    onHandle(root, (db) => {
      db.prepare(
        `INSERT INTO task_snapshots (tenant_id, task, summary, next_step, status, source, created_at, updated_at)
         VALUES (?, 'seeded', 's', 'n', ?, 'test', ?, ?)`,
      ).run(T, status, SEEDED_AT, SEEDED_AT);
    });

  it.each(['superseded', ...SNAPSHOT_CLOSE_STATUSES])(
    'returns 0 and touches nothing when the only snapshot is %s',
    async (status) => {
      const root = makeRoot('snapshot-close');
      seedRow(root, status);
      const before = rowsOf(root);
      const closeWith = status === 'done' ? 'cleared' : 'done';
      expect(await sqliteStore(root).sessions.clear(T, 'snapshot', { status: closeWith })).toBe(0);
      expect(rowsOf(root)).toBe(before);
    },
  );

  it('rejects any close status outside SNAPSHOT_CLOSE_STATUSES and leaves the active snapshot active', async () => {
    const badStatus = map(
      oneOf([
        just('active'),
        just('superseded'),
        just('session_end'),
        just('resolved'),
        just(''),
        str('abcdefghijklmnopqrstuvwxyz0123456789_- ', 1, 12),
      ]),
      (s) => (SNAPSHOT_CLOSE_STATUSES.some((allowed) => allowed === s) ? `${s}-bad` : s),
    );
    const root = makeRoot('snapshot-close-prop');
    const { sessions } = sqliteStore(root);
    await sessions.save(T, 'snapshot', snap('keep', 's1'), ALICE);
    const before = rowsOf(root);
    await forAll(0x3301, 20, badStatus, async (status) => {
      const refusal = `invalid task_snapshots status "${status}": use ${SNAPSHOT_CLOSE_STATUSES.join(' | ')}`;
      const outcome = (run: Promise<unknown>): Promise<string> =>
        run.then(
          (value) => `resolved ${String(value)}`,
          (error: Error) => error.message,
        );
      expect(await outcome(sessions.clear(T, 'snapshot', { status }))).toBe(refusal);
      expect(await outcome(sessions.clear(T, 'snapshot', { status, sessionId: 's1' }, ALICE))).toBe(refusal);
      expect(rowsOf(root)).toBe(before);
      expect(rowsOf(root, 'status')).toBe('[["active"]]');
    });
  });
});

describe('Sessions events', () => {
  it('lists the newest events a session id, task and limit narrow, oldest first, per tenant', async () => {
    const outcomes = await conforms([
      (g) =>
        g.save(TENANT_A, 'event', {
          sessionId: 's1',
          eventType: 'note',
          content: 'first',
          task: 'ship',
          metadata: { n: 1 },
        }),
      (g) => g.save(TENANT_A, 'event', { sessionId: 's1', eventType: 'note', content: 'second' }),
      (g) =>
        g.save(TENANT_A, 'event', {
          sessionId: 's2',
          eventType: 'decision',
          content: 'third',
          task: 'ship',
          source: 'hook',
          scope: 'team:ops',
        }),
      (g) => g.save(TENANT_B, 'event', { sessionId: 's1', eventType: 'note', content: 'tenant b' }),
      (g) => g.read(TENANT_A, 'event', { sessionId: 's1' }),
      (g) => g.read(TENANT_A, 'event', { task: 'ship' }),
      (g) => g.read(TENANT_A, 'event', { limit: 2 }),
      (g) => g.read(TENANT_A, 'event', { limit: 0 }),
      (g) => g.read(TENANT_A, 'event', {}),
      (g) => g.read(TENANT_B, 'event', {}),
      (g) => g.read(TENANT_A, 'event', { sessionId: 'none' }),
    ]);
    const contents = (o: (typeof outcomes)[number]) =>
      'value' in o && Array.isArray(o.value) ? o.value.map((e: { content: string }) => e.content) : o;
    expect(outcomes.slice(4).map(contents)).toEqual([
      ['first', 'second'],
      ['first', 'third'],
      ['second', 'third'],
      ['third'],
      ['first', 'second', 'third'],
      ['tenant b'],
      [],
    ]);
  });
});

describe('Sessions handoffs', () => {
  it('reads the newest handoff each filter and key admits, by id per tenant, and stamps an outcome once', async () => {
    const outcomes = await conforms([
      (g) => g.save(TENANT_A, 'handoff', { handoff: handoff('s1', 'first') }, ALICE),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          { handoff: handoff('s1', 'second', { outcome: 'success', taskId: 'ship' }) },
          ALICE,
        ),
      (g) => g.save(TENANT_A, 'handoff', { handoff: handoff('s2', 'private', { scope: 'team:Private:ops' }) }, ALICE),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          {
            handoff: handoff('s3', 'bob', {
              repoRoot: '/repo',
              nextAction: 'merge',
              artifacts: ['a.txt'],
              constraints: ['no force push'],
              evidence: { gitRef: 'abc', dirtyTree: false, testStatus: 'pass' },
              targetRuntime: 'codex',
              cardId: 'card-1',
            }),
          },
          BOB,
        ),
      (g) => g.save(TENANT_B, 'handoff', { handoff: handoff('s1', 'tenant b') }, null),
      (g) => g.save(TENANT_A, 'handoff', { handoff: handoff('s4', 'partial') }, PARTIAL),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: 's1' }, ALICE),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null }, ALICE),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null, scopeFilter: 'default-deny' }, ALICE),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null, unfinishedOnly: true, excludeSessionId: 's2' }, ALICE),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null, unfinishedOnly: true }, ALICE),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null, maxAgeMs: 8000 }, null),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: null, maxAgeMs: 1000 }, null),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: 's1' }, BOB),
      (g) => g.read(TENANT_A, 'handoff', { id: 1 }),
      (g) => g.read(TENANT_B, 'handoff', { id: 1 }),
      (g) => g.read(TENANT_B, 'handoff', { id: 5 }),
      (g) => g.save(TENANT_A, 'handoff', { sessionId: 's2', outcome: 'partial' }),
      (g) => g.save(TENANT_A, 'handoff', { sessionId: 's2', outcome: 'failure' }),
      (g) => g.save(TENANT_A, 'handoff', { sessionId: 's1', outcome: 'failure' }),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: 's2', unfinishedOnly: true }, ALICE),
    ]);
    expect(outcomes[5]).toHaveProperty('error');
    expect(outcomes[6]).toMatchObject({ value: { summary: 'second', outcome: 'success' } });
    expect(outcomes[8]).toMatchObject({ value: { summary: 'second' } });
    expect(outcomes[9]).toEqual({ value: null });
    expect(outcomes.slice(17, 20)).toEqual([{ value: 1 }, { value: 0 }, { value: 0 }]);
    expect(outcomes[20]).toMatchObject({ value: { summary: 'private', outcome: 'partial' } });
  });
});

describe('Sessions, the session-end handoff', () => {
  const derived = (summary: string) => ({ task: 'transcript task', summary, nextStep: 'carry on' });

  it('writes from the active snapshot or the transcript, once per change, and rewrites a transcript read in place', async () => {
    const outcomes = await conforms([
      (g) => g.save(TENANT_A, 'snapshot', snap('ship', 's1'), ALICE),
      (g) => g.save(TENANT_A, 'event', { sessionId: 's1', eventType: 'session_complete', content: 'success' }),
      (g) => g.save(TENANT_A, 'handoff', { sessionEnd: { sessionId: 's1', evidence: { gitRef: 'abc' } } }, ALICE),
      (g) => g.save(TENANT_A, 'handoff', { sessionEnd: { sessionId: 's1', evidence: null } }, ALICE),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          { sessionEnd: { sessionId: 's9', evidence: null, derived: derived('read one') } },
          ALICE,
        ),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          {
            sessionEnd: { sessionId: 's9', evidence: { dirtyTree: true }, derived: derived('read two'), inPlace: true },
          },
          ALICE,
        ),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          { sessionEnd: { sessionId: 's9', evidence: null, derived: derived('read two') } },
          ALICE,
        ),
      (g) => g.save(TENANT_A, 'handoff', { sessionEnd: { sessionId: 's9', evidence: null } }, null),
      (g) => g.read(TENANT_A, 'handoff', { sessionId: 's9' }, ALICE),
      (g) => g.save(TENANT_A, 'handoff', { sessionEnd: { sessionId: 's1', evidence: null } }, PARTIAL),
      (g) => g.save(TENANT_A, 'snapshot', snap('compacted', 's5', { source: 'pre-compact' }), BOB),
      (g) =>
        g.save(
          TENANT_A,
          'handoff',
          { sessionEnd: { sessionId: 's5', evidence: null, derived: derived('after compaction'), inPlace: true } },
          BOB,
        ),
      (g) => g.save(TENANT_B, 'handoff', { sessionEnd: { sessionId: 's1', evidence: null } }, null),
    ]);
    expect(outcomes[2]).toMatchObject({ value: { taskId: 'ship', outcome: 'success' } });
    expect(outcomes[3]).toEqual({ value: null });
    expect(outcomes[6]).toEqual({ value: null });
    expect(outcomes[7]).toEqual({ value: null });
    expect(outcomes[8]).toMatchObject({ value: { summary: 'read two', evidence: { derivedFrom: 'transcript' } } });
    expect(outcomes[9]).toHaveProperty('error');
    expect(outcomes[11]).toMatchObject({ value: { summary: 'after compaction' } });
    expect(outcomes[12]).toEqual({ value: null });
  });
});
