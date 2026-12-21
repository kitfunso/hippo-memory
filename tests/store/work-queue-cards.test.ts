// W2a work-queue cards (trajectories/01M2D5VSYJFK4YXQ0RG2NGCPYJ/plan.md), tests 1,2,4-5 and 12-13 with the input checks.
// Test 3 (self-heal parity) lives in tests/db/db-continuity-tables-self-heal.test.ts's CONTINUITY_TABLES.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import {
  CARD_TRANSITIONS,
  assertCardTransition,
  withCommentActivity,
  type CardStatus,
} from '../../src/base/records/card.js';
import type { Cards } from '../../src/base/ports/store/cards.js';
import { cardDetailOf } from '../_helpers/card-detail.js';
import {
  createCard,
  loadCard,
  claimCard,
  heartbeatCard,
  blockCard,
  reviewCard,
  completeCard,
  addCardComment,
} from '../_helpers/root-forms.js';
import type { HandoffOutcome } from '../../src/base/session/handoff.js';
import { assertFilled } from '../../src/store/sqlite/records/card-rows.js';
import { outcomeOf } from '../_helpers/store-conformance.js';
import { root, useCardsRoot } from '../_helpers/work-queue-cards.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { NotFoundError } from '../../src/base/errors/api-errors.js';

const ALL_STATUSES: CardStatus[] = ['backlog', 'ready', 'running', 'blocked', 'review', 'done', 'shelved'];

function countRows(db: DatabaseSyncLike, table: string): number {
  // SAFETY: COUNT(*) always returns a single row with a `c` column.
  return (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
}

useCardsRoot();

describe('status-transition matrix', () => {
  it('every (from, to) pair not in CARD_TRANSITIONS[from] throws; every pair in it does not', async () => {
    for (const from of ALL_STATUSES) {
      for (const to of ALL_STATUSES) {
        if (CARD_TRANSITIONS[from].includes(to)) {
          expect(() => assertCardTransition([from], to)).not.toThrow();
        } else {
          expect(() => assertCardTransition([from], to)).toThrow(`illegal card transition: ${from} -> ${to}`);
        }
      }
    }
  });
});

describe("addCardComment checks the card belongs to the caller's tenant", () => {
  it('throws unknown card id for a foreign-tenant card and for a missing id; happy path still works', async () => {
    const card = await createCard(root, 'default', { title: 'Commented' });

    await expect(addCardComment(root, 'tenant2', card.id, 'x', 'y')).rejects.toThrow(`unknown card id: ${card.id}`);
    await expect(addCardComment(root, 'default', 'nope', 'x', 'y')).rejects.toThrow('unknown card id: nope');
    await expect(addCardComment(root, 'default', 'nope', 'x', 'y')).rejects.toBeInstanceOf(NotFoundError);

    expect((await cardDetailOf(root, 'default', card.id))?.comments).toEqual([]);
    expect(await cardDetailOf(root, 'tenant2', card.id)).toBeNull();

    const comment = await addCardComment(root, 'default', card.id, 'x', 'y');
    expect(comment.body).toBe('y');
    expect((await cardDetailOf(root, 'default', card.id))?.comments).toHaveLength(1);
    const listed = (await sqliteStore(root).cards.list('default', { limit: 10 })).cards;
    expect(listed.map((c) => [c.commentCount, c.lastCommentAt])).toEqual([[1, comment.createdAt]]);
  });

  it('lists a plain Card row from an adapter, which a reader counts as no messages', async () => {
    const card = await createCard(root, 'default', { title: 'Plain row' });
    // Compiles only while an adapter may return Card rows without the activity fields.
    const adapterList: Cards['list'] = async () => ({ cards: [card], next: null });
    const { cards } = await adapterList('default', { limit: 10 });
    expect(cards.map(withCommentActivity).map((c) => [c.commentCount, c.lastCommentAt])).toEqual([[0, null]]);
  });
});

describe('a comment body drops control and bidi override characters', () => {
  it('keeps newline and tab, and refuses a body that holds nothing else', async () => {
    const card = await createCard(root, 'default', { title: 'Hostile text' });
    const comment = await addCardComment(root, 'default', card.id, 'x', 'a\u0000b\u001bc\nd\te\u202Ef\u2066g\u2069h');
    expect(comment.body).toBe('abc\nd\tefgh');
    await expect(addCardComment(root, 'default', card.id, 'x', '\u202E\u0007')).rejects.toThrow(
      'body must not be empty',
    );
    expect((await cardDetailOf(root, 'default', card.id))?.comments.map((c) => c.body)).toEqual(['abc\nd\tefgh']);
  });

  it('cleans a block reason the same way, and refuses one that holds nothing else before the card moves', async () => {
    const card = await createCard(root, 'default', { title: 'Blocked text' });
    await claimCard(root, 'default', card.id, 'r1');
    await expect(blockCard(root, 'default', card.id, '\u202E\u0007')).rejects.toThrow('reason must not be empty');
    expect((await cardDetailOf(root, 'default', card.id))?.card.status).toBe('running');
    await blockCard(root, 'default', card.id, 'needs\u202E input');
    expect((await cardDetailOf(root, 'default', card.id))?.comments.map((c) => c.body)).toEqual(['needs input']);
  });
});

describe('a comment and its audit row stay in the card tenant', () => {
  afterEach(() => vi.useRealTimers());

  it('writes a tenant2 card comment and its audit row under tenant2, where only tenant2 reads them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T22:10:00.000Z'));
    const card = await createCard(root, 'tenant2', { title: 'Other tenant' });
    const comment = await addCardComment(root, 'tenant2', card.id, 'x', 'hi', 'dashboard:keith');
    const rows = onHandle(root, (db) => auditRowsOn(db)).filter((row) => row.op === 'card_comment');
    expect(rows.map((row) => [row.tenantId, row.targetId])).toEqual([['tenant2', card.id]]);
    expect((await cardDetailOf(root, 'tenant2', card.id))?.comments.map((c) => c.id)).toEqual([comment.id]);
    const activity = async (tenant: string) =>
      (await sqliteStore(root).cards.list(tenant, { limit: 10 })).cards.map((c) => [
        c.id,
        c.commentCount,
        c.lastCommentAt,
      ]);
    expect(await activity('tenant2')).toEqual([[card.id, 1, comment.createdAt]]);
    expect(await activity('default')).toEqual([]);
    expect(await cardDetailOf(root, 'default', card.id)).toBeNull();

    // A later comment on a default card changes nothing for tenant2, and tenant2's earlier one nothing for default.
    vi.setSystemTime(new Date('2026-12-20T22:20:00.000Z'));
    const mine = await createCard(root, 'default', { title: 'This tenant' });
    const later = await addCardComment(root, 'default', mine.id, 'x', 'ho', 'dashboard:keith');
    expect(later.createdAt).not.toBe(comment.createdAt);
    expect(await activity('default')).toEqual([[mine.id, 1, later.createdAt]]);
    expect(await activity('tenant2')).toEqual([[card.id, 1, comment.createdAt]]);
  });
});

describe('a comment with an actor writes its audit row in the same transaction', () => {
  it('audits the comment as the actor, and a failed audit write leaves no comment behind', async () => {
    const card = await createCard(root, 'default', { title: 'Audited' });
    const comment = await addCardComment(root, 'default', card.id, 'keith', 'one', 'dashboard:keith');
    const audits = () => onHandle(root, (db) => auditRowsOn(db)).filter((row) => row.op === 'card_comment');
    expect(audits().map((row) => [row.actor, row.targetId, row.metadata])).toEqual([
      ['dashboard:keith', card.id, { commentId: comment.id }],
    ]);

    onHandle(root, (db) =>
      db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit refused'); END"),
    );
    await expect(addCardComment(root, 'default', card.id, 'keith', 'two', 'dashboard:keith')).rejects.toThrow(
      'audit refused',
    );
    expect((await cardDetailOf(root, 'default', card.id))?.comments.map((c) => c.body)).toEqual(['one']);
    expect(audits()).toHaveLength(1);
  });
});

describe('claim/block/review/complete throw on an unknown card id, keep null for the wrong state', () => {
  it('claimCard throws for a nonexistent id and for a card read under another tenant', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    await expect(claimCard(root, 'default', 'nope', 'r1')).rejects.toThrow('unknown card id: nope');
    await expect(claimCard(root, 'tenant2', card.id, 'r1')).rejects.toThrow(`unknown card id: ${card.id}`);
  });

  it('blockCard throws for a nonexistent id and for a card read under another tenant', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    await claimCard(root, 'default', card.id, 'r1');
    await expect(blockCard(root, 'default', 'nope', 'why')).rejects.toThrow('unknown card id: nope');
    await expect(blockCard(root, 'tenant2', card.id, 'why')).rejects.toThrow(`unknown card id: ${card.id}`);
  });

  it('reviewCard throws for a nonexistent id and for a card read under another tenant', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    await claimCard(root, 'default', card.id, 'r1');
    await expect(reviewCard(root, 'default', 'nope')).rejects.toThrow('unknown card id: nope');
    await expect(reviewCard(root, 'tenant2', card.id)).rejects.toThrow(`unknown card id: ${card.id}`);
  });

  it('completeCard throws for a nonexistent id and for a card read under another tenant', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    await claimCard(root, 'default', card.id, 'r1');
    await reviewCard(root, 'default', card.id);
    await expect(completeCard(root, 'default', 'nope', 'success')).rejects.toThrow('unknown card id: nope');
    await expect(completeCard(root, 'tenant2', card.id, 'success')).rejects.toThrow(`unknown card id: ${card.id}`);
  });
});

const TRIM_SPACE = [
  0x9, 0xa, 0xb, 0xc, 0xd, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
  0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];
const RUN_IDS = [
  1,
  2,
  Number.MAX_SAFE_INTEGER,
  0,
  -0,
  -1,
  -Number.MAX_SAFE_INTEGER,
  0.5,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  2 ** 53 + 2,
  Number.MIN_VALUE,
  NaN,
  Infinity,
  -Infinity,
];
const isRunId = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= 2 ** 53 - 1;
const refusal = async (pattern: string, run: () => Promise<object | null>): Promise<boolean> => {
  const outcome = await outcomeOf(run);
  return 'error' in outcome && outcome.error.startsWith(`Error: ${pattern}`);
};
// SAFETY: values outside the union, as a caller outside TypeScript can send them, to prove the runtime check.
const outcomeNamed = (text: string | undefined): HandoffOutcome => text as HandoffOutcome;

describe('catalogue rows: the card input checks hold on every input of their grids', () => {
  it('type:assert:src/store/sqlite/records/card-rows.ts:assertFilled', () => {
    const space = new Set(TRIM_SPACE);
    const wrong: string[] = [];
    const refuses = (value: string): boolean => {
      try {
        assertFilled('title', value);
        return false;
      } catch (err) {
        if (!(err instanceof Error) || err.message !== 'title must not be empty') throw err;
        return true;
      }
    };
    if (!refuses('')) wrong.push('empty');
    for (let unit = 0; unit <= 0xffff; unit++) {
      const char = String.fromCharCode(unit);
      const blank = space.has(unit);
      const answers = [refuses(char), refuses(` ${char}\t`), refuses(`x${char}`)];
      if (answers.join() !== [blank, blank, false].join()) wrong.push(unit.toString(16));
    }
    for (const char of ['\u{10000}', '\u{e0020}', '\u{1d159}']) if (refuses(char)) wrong.push(char);
    expect(wrong).toEqual([]);
  });

  it('type:assert:src/store/sqlite/records/card-runs.ts:assertRunId', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    const answers = [];
    for (const runId of RUN_IDS) {
      const calls = [
        () => heartbeatCard(root, 'default', card.id, runId),
        () => blockCard(root, 'default', card.id, 'r', runId),
        () => reviewCard(root, 'default', card.id, runId),
        () => completeCard(root, 'default', card.id, 'success', runId),
      ];
      const refused = [];
      for (const call of calls) refused.push(await refusal(`Invalid run id: ${runId} `, call));
      answers.push([runId, refused]);
    }
    expect(answers).toEqual(RUN_IDS.map((runId) => [runId, Array(4).fill(!isRunId(runId))]));
    expect((await loadCard(root, 'default', card.id))?.status).toBe('ready');
  });

  it('type:assert:src/store/sqlite/records/card-runs.ts:assertCardOutcome', async () => {
    const card = await createCard(root, 'default', { title: 'x' });
    const outcomes = ['success', 'failure', 'partial', 'Success', '', ' success', 'success ', 'done', 'shelved'];
    const answers = [];
    for (const text of [...outcomes, undefined]) {
      const complete = () => completeCard(root, 'default', card.id, outcomeNamed(text));
      answers.push(await refusal('invalid card outcome', complete));
    }
    expect(answers).toEqual([false, false, false, ...Array(7).fill(true)]);
    expect((await loadCard(root, 'default', card.id))?.status).toBe('ready');
  });

  it('type:assert:src/store/sqlite/records/cards.ts:assertCardCreate', async () => {
    const budgets = [undefined, 1, 2, Number.MAX_SAFE_INTEGER, 0, -0, -1, 1.5, 2 ** 53, NaN, Infinity];
    const answers = [];
    for (const title of ['x', '', ' \n']) {
      for (const budget of budgets) {
        const outcome = await outcomeOf(() => createCard(root, 'default', { title, budget }));
        answers.push('error' in outcome ? outcome.error.split(':')[1]!.trim() : 'created');
      }
    }
    const forBudget = (budget: number | undefined) =>
      budget === undefined || isRunId(budget) ? 'created' : 'Invalid budget';
    const blank = budgets.map(() => 'title must not be empty');
    expect(answers).toEqual([...budgets.map(forBudget), ...blank, ...blank]);
    const db = openHippoDb(root);
    try {
      expect(countRows(db, 'cards')).toBe(budgets.filter((budget) => forBudget(budget) === 'created').length);
    } finally {
      closeHippoDb(db);
    }
  });
});
