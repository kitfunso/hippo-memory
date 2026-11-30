import { describe, expect, it } from 'vitest';
import { flatSql, triggerStatement } from '../../scripts/invariants/sql-text.mjs';

const LINE_MARK = '-'.repeat(2);
const BLOCK_OPEN = '/'.concat('*');
const BLOCK_CLOSE = '*'.concat('/');

const TWO_BRANCH_TRIGGER = `CREATE TRIGGER guard
  BEFORE INSERT ON t
  FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN NEW.a < 0 THEN RAISE(ABORT, 'a  below zero')
    WHEN NEW.b = '' AND NEW.a > 9 THEN RAISE(ABORT, 'b blank')
  END;
END`;

describe('flatSql', () => {
  it('collapses whitespace outside quoted text and drops comments', () => {
    const sql = `a  =\n  1 ${LINE_MARK} note\n AND ${BLOCK_OPEN} gone ${BLOCK_CLOSE} b   = 2`;
    expect(flatSql(sql)).toBe('a = 1 AND b = 2');
  });

  it('keeps the whitespace inside a quoted token', () => {
    expect(flatSql("x   =  'a  b'")).toBe("x = 'a  b'");
    expect(flatSql('"two  words"  IS NULL')).toBe('"two  words" IS NULL');
  });

  it('tells two strings that differ only in inner whitespace apart', () => {
    expect(flatSql("x = 'a b'")).not.toBe(flatSql("x = 'a  b'"));
  });
});

describe('triggerStatement', () => {
  const statement = triggerStatement('guard', TWO_BRANCH_TRIGGER);

  it('names the trigger, when it fires and on what', () => {
    expect(statement).toContain('Trigger guard fires BEFORE INSERT ON t FOR EACH ROW');
  });

  it('keeps every RAISE branch with its own predicate', () => {
    expect(statement).toContain("WHEN NEW.a < 0 THEN RAISE(ABORT, 'a  below zero')");
    expect(statement).toContain("WHEN NEW.b = '' AND NEW.a > 9 THEN RAISE(ABORT, 'b blank')");
  });

  it('drops the closing END of the trigger and keeps the END of the CASE', () => {
    expect(statement.endsWith("'b blank') END")).toBe(true);
  });

  it('keeps a column named begin out of the body split', () => {
    const sql = 'CREATE TRIGGER t1 AFTER UPDATE OF begin, x ON t BEGIN UPDATE t SET x = 1; END';
    expect(triggerStatement('t1', sql)).toBe(
      'Trigger t1 fires AFTER UPDATE OF begin, x ON t, and its body is: UPDATE t SET x = 1',
    );
  });

  it('keeps a table named begin and a begin in the WHEN clause out of the body split', () => {
    const sql =
      'CREATE TRIGGER t2 BEFORE INSERT ON begin WHEN new.begin > 0 AND EXISTS (SELECT 1 FROM u WHERE begin = 1) BEGIN SELECT 1; END';
    expect(triggerStatement('t2', sql)).toBe(
      'Trigger t2 fires BEFORE INSERT ON begin WHEN new.begin > 0 AND EXISTS (SELECT 1 FROM u WHERE begin = 1), and its body is: SELECT 1',
    );
  });

  it('keeps a quoted begin and a trigger name that holds a keyword out of the split', () => {
    const sql = 'CREATE TRIGGER "on begin" AFTER UPDATE OF "begin" ON "t" BEGIN SELECT 1; END';
    expect(triggerStatement('on begin', sql)).toBe(
      'Trigger on begin fires AFTER UPDATE OF "begin" ON "t", and its body is: SELECT 1',
    );
  });

  it('throws when no BEGIN opens a body', () => {
    expect(() => triggerStatement('t3', 'CREATE TRIGGER t3 AFTER INSERT ON t')).toThrow('no BEGIN');
  });
});
