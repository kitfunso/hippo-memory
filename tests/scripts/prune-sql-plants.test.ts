import { describe, expect, it } from 'vitest';
import { sqlVariants, tokenize } from '../../scripts/prune/sql-plants.mjs';
import { DatabaseSync } from '../../src/db/sqlite.js';

const POLICIES = `
  SELECT p.id FROM policies p
  LEFT JOIN policies s ON s.id = p.superseded_by
  WHERE p.tenant_id = ? AND p.status != 'closed' AND (p.valid_to IS NULL OR ? < p.valid_to)
  ORDER BY p.valid_from DESC, p.id DESC
  LIMIT ?`;

const labels = (sql: string) => sqlVariants(sql).map((v) => `${v.op}: ${v.clause}`);
const placeholders = (sql: string) => tokenize(sql).filter((t) => t.type === 'param').length;

describe('scripts/prune/sql-plants.mjs', () => {
  it('plants each ON and WHERE term, each OR term of a group, a flip per comparison, each ORDER BY term and LIMIT + 1, keeping every placeholder', () => {
    expect(labels(POLICIES)).toEqual([
      'drop ON AND term: s.id = p.superseded_by',
      'flip = to != in ON: s.id = p.superseded_by',
      'drop WHERE AND term: p.tenant_id = ?',
      'flip = to != in WHERE: p.tenant_id = ?',
      "drop WHERE AND term: p.status != 'closed'",
      "flip != to = in WHERE: p.status != 'closed'",
      'drop WHERE AND term: (p.valid_to IS NULL OR ? < p.valid_to)',
      'drop WHERE OR term: p.valid_to IS NULL',
      'flip IS in WHERE: p.valid_to IS NULL',
      'drop WHERE OR term: ? < p.valid_to',
      'flip < to <= in WHERE: ? < p.valid_to',
      'drop ORDER BY term: p.valid_from DESC',
      'drop ORDER BY term: p.id DESC',
      'LIMIT + 1: LIMIT ?',
    ]);
    for (const v of sqlVariants(POLICIES)) expect(placeholders(v.sql)).toBe(placeholders(POLICIES));
  });

  it('changes what a statement returns on a real database while binding the same parameters', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE cards (id TEXT PRIMARY KEY, tenant_id TEXT, status TEXT, n INTEGER)');
    const insert = db.prepare('INSERT INTO cards VALUES (?, ?, ?, ?)');
    for (const row of [
      ['a', 't', 'ready', 1],
      ['b', 't', 'blocked', 2],
      ['c', 't', 'done', 3],
      ['d', 'u', 'ready', 4],
    ]) {
      insert.run(...row);
    }
    const sql = 'SELECT id FROM cards WHERE tenant_id = ? AND status IN (?, ?) ORDER BY n DESC LIMIT ?';
    const ids = (text: string) =>
      // SAFETY: a variant keeps the select list of sql, which reads id alone
      (db.prepare(text).all('t', 'ready', 'blocked', 1) as { id: string }[]).map((r) => r.id);
    expect(ids(sql)).toEqual(['b']);
    expect(Object.fromEntries(sqlVariants(sql).map((v) => [`${v.op}: ${v.clause}`, ids(v.sql)]))).toEqual({
      'drop WHERE AND term: tenant_id = ?': ['d'],
      'flip = to != in WHERE: tenant_id = ?': ['d'],
      'drop WHERE AND term: status IN (?, ?)': ['c'],
      'flip IN in WHERE: status IN (?, ?)': ['c'],
      'drop IN element in WHERE: status IN (?, ?) without element 1': ['b'],
      'drop IN element in WHERE: status IN (?, ?) without element 2': ['a'],
      'drop ORDER BY: ORDER BY n DESC': ['a'],
      'LIMIT + 1: LIMIT ?': ['b', 'a'],
    });
    db.close();
  });

  it('leaves SET, VALUES and select-list comparisons alone, keeps BETWEEN whole and skips strings and comments', () => {
    expect(
      labels('UPDATE cards SET status = ?, n = n + 1 WHERE n BETWEEN ? AND ? AND lease IS NOT NULL -- a = 1\n'),
    ).toEqual([
      'drop WHERE AND term: n BETWEEN ? AND ?',
      'flip BETWEEN in WHERE: n BETWEEN ? AND ?',
      'drop WHERE AND term: lease IS NOT NULL',
      'flip IS NOT in WHERE: lease IS NOT NULL',
    ]);
    expect(labels("SELECT id FROM t WHERE note = 'a = b AND c'")).toEqual([
      "drop WHERE AND term: note = 'a = b AND c'",
      "flip = to != in WHERE: note = 'a = b AND c'",
    ]);
    expect(labels('INSERT INTO cards (id, status) VALUES (?, ?)')).toEqual([]);
    expect(labels('SELECT CASE WHEN a = 1 THEN 1 END FROM t')).toEqual([]);
    expect(labels('CREATE INDEX i ON cards (status)')).toEqual([]);
  });

  it('plants the WHERE of a subquery, flips EXISTS and NOT IN, drops each term of an OR chain, and does not read ON CONFLICT as a join', () => {
    expect(
      labels('INSERT INTO c (a) SELECT ? WHERE EXISTS (SELECT 1 FROM cards WHERE id = ?) ON CONFLICT (a) DO NOTHING'),
    ).toEqual([
      'drop WHERE AND term: EXISTS (SELECT 1 FROM cards WHERE id = ?)',
      'flip EXISTS in WHERE: EXISTS (SELECT 1 FROM cards WHERE id = ?)',
      'drop WHERE AND term: id = ?',
      'flip = to != in WHERE: id = ?',
    ]);
    expect(labels('SELECT id FROM t WHERE x NOT IN (?, ?) OR y = ?')).toEqual([
      'drop WHERE OR term: x NOT IN (?, ?)',
      'flip NOT IN in WHERE: x NOT IN (?, ?)',
      'drop WHERE OR term: y = ?',
      'flip = to != in WHERE: y = ?',
    ]);
  });
});
