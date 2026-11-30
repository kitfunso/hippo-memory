import { afterEach, describe, expect, it } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { GITHUB_DLQ } from '../../src/store/sqlite/connectors/github.js';
import { SLACK_DLQ } from '../../src/store/sqlite/connectors/slack.js';
import { recordStatements, recordStatementsAsync } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { pushGoal, writeEntriesTogether } from '../_helpers/root-forms.js';
import { sqliteStore } from '../_helpers/test-session.js';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) removeDir(r);
});

function withDb<T>(root: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function planOf(db: DatabaseSyncLike, sql: string): string {
  const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 'x');
  // SAFETY: an EXPLAIN QUERY PLAN row carries a TEXT detail column.
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((row) => row.detail).join(' | ');
}

function statementOf(statements: readonly string[], pattern: RegExp): string {
  const sql = statements.find((statement) => pattern.test(statement));
  if (sql === undefined) throw new Error(`no statement matched ${pattern}`);
  return sql;
}

const DLQ = [
  ['slack_dlq', 'idx_slack_dlq_tenant_id', 'idx_slack_dlq_tenant_received', SLACK_DLQ],
  ['github_dlq', 'idx_github_dlq_tenant_id', 'idx_github_dlq_tenant_received', GITHUB_DLQ],
] as const;

describe('dead-letter reads', () => {
  function seededDlq(table: string): string {
    const root = makeRoot('v66-dlq');
    roots.push(root);
    withDb(root, (db) => {
      const insert = db.prepare(
        `INSERT INTO ${table} (tenant_id, raw_payload, error, received_at) VALUES (?, '{}', 'boom', ?)`,
      );
      for (let i = 0; i < 300; i++) insert.run('noise', `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
      for (let i = 0; i < 3; i++) insert.run('acme', `2026-01-02T00:00:0${i}.000Z`);
    });
    return root;
  }

  it.each(DLQ)('%s: an id page of one tenant seeks that tenant and needs no sort', (table, idIndex) => {
    const root = seededDlq(table);
    withDb(root, (db) => {
      const plan = planOf(db, `SELECT id FROM ${table} WHERE tenant_id = ? AND id > ? ORDER BY id ASC LIMIT ?`);
      expect(plan).toMatch(new RegExp(`USING (COVERING )?INDEX ${idIndex} \\(tenant_id=\\? AND id>\\?\\)`));
      expect(plan).not.toContain('TEMP B-TREE');
    });
  });

  it.each(DLQ)('%s: the list read seeks its tenant and needs no sort', (table, _idIndex, listIndex, access) => {
    const root = seededDlq(table);
    withDb(root, (db) => {
      const { result, statements } = recordStatements(() => access.list(db, 'acme', 2));
      expect(result.map((item) => item.id)).toHaveLength(2);
      const plan = planOf(db, statementOf(statements, new RegExp(`FROM ${table}`)));
      expect(plan).toMatch(new RegExp(`USING INDEX ${listIndex} \\(tenant_id=\\?\\)`));
      expect(plan).not.toContain('TEMP B-TREE');
    });
  });
});

const TENANT = 'default';
const BASE = Date.UTC(2026, 0, 1);
const PAGE = 5;

function entry(id: string, at: number, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    ...createMemory(`body of ${id} with some words to fill a line`, { layer: Layer.Buffer, kind: 'raw' }),
    id,
    created: new Date(at).toISOString(),
    ...extra,
  };
}

function children(parent: string, count: number, from: number): MemoryEntry[] {
  return Array.from({ length: count }, (_, i) =>
    entry(`${parent}-c${String((i * 37) % count).padStart(3, '0')}`, from + Math.floor(i / 3) * 1000, {
      dagLevel: 1,
      dagParentId: parent,
    }),
  );
}

function seededDag(): string {
  const root = makeRoot('v66-drill');
  roots.push(root);
  const noise = Array.from({ length: 400 }, (_, i) => entry(`noise-${String(i).padStart(4, '0')}`, BASE + i * 1000));
  writeEntriesTogether(root, [
    entry('sum_many', BASE, { dagLevel: 2 }),
    entry('sum_few', BASE, { dagLevel: 2 }),
    ...noise,
    ...children('sum_many', 200, BASE + 1_000_000),
    ...children('sum_few', 6, BASE + 2_000_000),
    ...['sum_many', 'sum_few'].map((parent) =>
      entry(`other-${parent}`, BASE - 5_000, { dagLevel: 1, dagParentId: parent, tenantId: 'other' }),
    ),
  ]);
  return root;
}

const expectedPage = (parent: string, all: readonly MemoryEntry[]): string[] =>
  all
    .filter((row) => row.dagParentId === parent)
    .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1))
    .slice(0, PAGE)
    .map((row) => row.id);

describe('capped drill read', () => {
  it.each([
    ['a parent with many children', 'sum_many', 200],
    ['a parent with few children in a long tenant history', 'sum_few', 6],
  ] as const)(
    '%s: returns the first page in created then id order from the new index, with no sort',
    async (_label, parent, count) => {
      const root = seededDag();
      const all = [...children('sum_many', 200, BASE + 1_000_000), ...children('sum_few', 6, BASE + 2_000_000)];
      const log = await recordStatementsAsync(() =>
        sqliteStore(root).dagReads.summaryWithDescendants(TENANT, parent, {
          depth: 1,
          admit: {},
          page: { rows: PAGE },
        }),
      );
      expect(log.result?.sizes).toEqual([count]);
      expect(log.result?.levels[0]?.map((row) => row.id)).toEqual(expectedPage(parent, all));

      const capped = statementOf(log.statements, /FROM memories WHERE .*dag_parent_id.*LIMIT \?/s);
      expect(log.reads.filter((read) => read.sql === capped).reduce((sum, read) => sum + read.rows, 0)).toBe(PAGE);
      withDb(root, (db) => {
        const plan = planOf(db, capped);
        expect(plan).toMatch(
          /USING (COVERING )?INDEX idx_memories_tenant_dag_parent_created \(tenant_id=\? AND dag_parent_id=\?\)/,
        );
        expect(plan).not.toContain('TEMP B-TREE');
      });
    },
  );

  it('a page that covers every child reads them all, in the same order', async () => {
    const root = seededDag();
    const all = children('sum_few', 6, BASE + 2_000_000);
    const walked = await sqliteStore(root).dagReads.summaryWithDescendants(TENANT, 'sum_few', {
      depth: 1,
      admit: {},
      page: { rows: 50 },
    });
    expect(walked?.levels[0]?.map((row) => row.id)).toEqual(
      all
        .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1))
        .map((row) => row.id),
    );
  });
});

describe('goal push', () => {
  it('reads the top seq of its own tenant and session from the session index, with no table scan', async () => {
    const root = makeRoot('v66-goal');
    roots.push(root);
    withDb(root, (db) => {
      const insert = db.prepare(
        `INSERT INTO goal_stack (id, session_id, tenant_id, goal_name, level, status, created_at, seq)
         VALUES (?, ?, 'noise', 'n', 0, 'completed', '2026-01-01T00:00:00.000Z', ?)`,
      );
      for (let i = 0; i < 300; i++) insert.run(`noise-${i}`, `s${i % 30}`, i + 1);
    });
    const log = await recordStatementsAsync(() =>
      pushGoal(root, { tenantId: 'acme', sessionId: 's1', goalName: 'one' }),
    );
    const plan = withDb(root, (db) => planOf(db, statementOf(log.statements, /INSERT INTO goal_stack/)));
    expect(plan).toMatch(
      /USING (COVERING )?INDEX idx_goal_stack_tenant_session_status \(tenant_id=\? AND session_id=\?\)/,
    );
    expect(plan).not.toMatch(/(SCAN|SEARCH) goal_stack(?! USING)/);
  });
});
