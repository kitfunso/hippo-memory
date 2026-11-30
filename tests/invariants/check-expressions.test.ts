import { describe, expect, it } from 'vitest';
import { checkExpressions } from '../../scripts/invariants/check-expressions.mjs';

const LINE_MARK = '-'.repeat(2);
const BLOCK_OPEN = '/'.concat('*');
const BLOCK_CLOSE = '*'.concat('/');

describe('checkExpressions reads each CHECK of a CREATE TABLE statement', () => {
  it('finds column and table constraints with nested parentheses', () => {
    const sql = `CREATE TABLE t (
      a INTEGER CHECK (a BETWEEN 0 AND 2),
      b TEXT,
      CONSTRAINT ok CHECK (b IN ('x', 'y') OR (a > 1 AND b IS NULL))
    )`;
    expect(checkExpressions(sql)).toEqual(['a BETWEEN 0 AND 2', "b IN ('x', 'y') OR (a > 1 AND b IS NULL)"]);
  });

  it('skips a CHECK named in a string, a quoted name or a comment', () => {
    const sql = `CREATE TABLE t (
      "check" TEXT DEFAULT 'CHECK (1)', ${LINE_MARK} CHECK (2)
      ${BLOCK_OPEN} CHECK (3) ${BLOCK_CLOSE} [check (4)] TEXT,
      c INTEGER CHECK(c > 0)
    )`;
    expect(checkExpressions(sql)).toEqual(['c > 0']);
  });

  it('keeps a parenthesis inside a string in the expression', () => {
    expect(checkExpressions(`CREATE TABLE t (s TEXT CHECK (s != ')'))`)).toEqual(["s != ')'"]);
  });

  it('finds none in a table without a CHECK', () => {
    expect(checkExpressions('CREATE TABLE t (a INTEGER PRIMARY KEY, check_in TEXT)')).toEqual([]);
  });

  it('collapses whitespace outside quoted text only, so two different strings stay different', () => {
    const [one] = checkExpressions("CREATE TABLE t (x TEXT CHECK (x  =\n 'a b'))");
    const [two] = checkExpressions("CREATE TABLE t (x TEXT CHECK (x = 'a  b'))");
    expect(one).toBe("x = 'a b'");
    expect(two).toBe("x = 'a  b'");
    expect(one).not.toBe(two);
  });
});
