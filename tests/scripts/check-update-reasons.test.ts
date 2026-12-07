import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { checkWrites, writesIn } from '../../scripts/checks/check-update-reasons.mjs';

interface ListEntry {
  event?: string;
  reason?: string;
  why?: string;
}
type ListFile = Record<string, Record<string, ListEntry>>;

const DB = 'declare const db: { prepare(sql: string): { run(): void } };';

describe('check-update-reasons', { timeout: 30_000 }, () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'update-reasons-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function scan(files: Record<string, string>) {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body, 'utf8');
    }
    const program = ts.createProgram(
      Object.keys(files).map((name) => join(dir, name)),
      { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, noEmit: true, noLib: true },
    );
    return writesIn(program, dir);
  }

  function problemsFor(files: Record<string, string>, list: ListFile): string[] {
    return checkWrites(scan(files), list).map((p) => p.text);
  }

  it('keys each write by its writer, verb, table and first column', () => {
    const body = [
      DB,
      'declare const table: string;',
      'declare const suffix: string;',
      'declare const cols: string;',
      'export function supersede(): void {',
      "  db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run();",
      "  db.prepare('DELETE FROM links WHERE id = ?').run();",
      "  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run();",
      "  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = 1').run();",
      '}',
      'export class Store {',
      '  rename(): void {',
      '    db.prepare(`UPDATE ${table} SET status = ? WHERE id = ?`).run();',
      '    db.prepare(`UPDATE memories_${suffix} SET ${cols}`).run();',
      '    [1].map(() => db.prepare(`DELETE FROM ${table}`).run());',
      '  }',
      '}',
      "export const PRUNE_SQL = 'DELETE FROM ' + 'events WHERE ts < ?';",
      "export const SET_SQL = 'UPDATE t SET ' + cols;",
    ].join('\n');
    expect(scan({ 'src/a.ts': body }).writes.map((w) => w.key)).toEqual([
      'supersede(): UPDATE memories.superseded_by',
      'supersede(): DELETE links',
      'supersede(): REPLACE meta',
      'supersede(): UPSERT meta.value',
      'Store.rename(): UPDATE <dynamic table>.status',
      'Store.rename(): UPDATE <dynamic table>',
      'Store.rename(): DELETE <dynamic table>',
      'PRUNE_SQL: DELETE events',
      'SET_SQL: UPDATE t',
    ]);
  });

  it('keys a schema-qualified or quoted table by its full name', () => {
    const body = [
      DB,
      'export function stage(): void {',
      "  db.prepare('UPDATE temp.staged SET dim = 1').run();",
      '  db.prepare(\'DELETE FROM main."links"\').run();',
      "  db.prepare('INSERT OR REPLACE INTO [temp].[staged] (a) VALUES (1)').run();",
      '}',
    ].join('\n');
    expect(scan({ 'src/a.ts': body }).writes.map((w) => w.key)).toEqual([
      'stage(): UPDATE temp.staged.dim',
      'stage(): DELETE main.links',
      'stage(): REPLACE temp.staged',
    ]);
  });

  it('reports the line of the write inside a multi-line template', () => {
    const body = [
      DB,
      'export function f(): void {',
      '  db.prepare(`',
      '    UPDATE t',
      '    SET a = 1`).run();',
      '}',
    ].join('\n');
    expect(scan({ 'src/a.ts': body }).writes.map((w) => [w.file, w.line])).toEqual([['src/a.ts', 4]]);
  });

  it('fails a write that the list does not name', () => {
    const files = { 'src/a.ts': `${DB}\nexport function f(): void { db.prepare('UPDATE t SET a = 1').run(); }` };
    expect(problemsFor(files, { 'src/a.ts': {} })).toEqual(['f(): UPDATE t.a has no entry']);
    expect(problemsFor(files, {})).toEqual(['f(): UPDATE t.a has no entry']);
    expect(problemsFor(files, { 'src/a.ts': { 'f(): UPDATE t.a': { reason: 'a counter' } } })).toEqual([]);
  });

  it('fails an event entry whose writer has no INSERT into the event table', () => {
    const body = [
      DB,
      'export function good(): void {',
      "  db.prepare('UPDATE t SET a = 1').run();",
      "  db.prepare('INSERT INTO t_events(a) VALUES (1)').run();",
      '}',
      'export function bad(): void {',
      "  db.prepare('UPDATE t SET b = 1').run();",
      "  db.prepare('INSERT INTO other(a) VALUES (1)').run();",
      '}',
    ].join('\n');
    const list = {
      'src/a.ts': {
        'good(): UPDATE t.a': { event: 't_events' },
        'bad(): UPDATE t.b': { event: 't_events' },
      },
    };
    expect(problemsFor({ 'src/a.ts': body }, list)).toEqual([
      'bad(): UPDATE t.b: the event table t_events: bad() has no INSERT into t_events',
    ]);
  });

  it('holds each function that runs a module const to the event entry, across files', () => {
    const files = {
      'src/sql.ts': "export const SQL = 'UPDATE t SET a = 1';\nexport const DEAD = 'DELETE FROM t';",
      'src/use.ts': [
        "import { SQL } from './sql';",
        DB,
        'export function runs(): void {',
        '  db.prepare(SQL).run();',
        "  db.prepare('INSERT INTO ev(a) VALUES (1)').run();",
        '}',
        'export function runsToo(): void {',
        '  db.prepare(SQL).run();',
        '}',
      ].join('\n'),
    };
    const list = { 'src/sql.ts': { 'SQL: UPDATE t.a': { event: 'ev' }, 'DEAD: DELETE t': { event: 'ev' } } };
    expect(problemsFor(files, list)).toEqual([
      'SQL: UPDATE t.a: the event table ev: runsToo() in src/use.ts runs SQL and has no INSERT into ev',
      'DEAD: DELETE t: the event table ev: no function runs DEAD',
    ]);
  });

  const helper = (name: string, table: string, calls = ''): string =>
    [
      calls,
      DB,
      `export function ${name}(): void {`,
      `  db.prepare('INSERT INTO ${table}(op) VALUES (1)').run();`,
      '}',
    ].join('\n');
  const caller = (imports: string, call: string): string =>
    [imports, DB, 'export function w(): void {', "  db.prepare('UPDATE t SET a = 1').run();", `  ${call}`, '}'].join(
      '\n',
    );
  const auditList = { 'src/a.ts': { 'w(): UPDATE t.a': { event: 'audit_log' } } };

  it('holds an event entry when the writer calls a helper in another file that INSERTs into the table', () => {
    const files = {
      'src/audit.ts': helper('appendAudit', 'audit_log'),
      'src/a.ts': caller("import { appendAudit } from './audit';", 'appendAudit();'),
    };
    expect(problemsFor(files, auditList)).toEqual([]);
  });

  it('fails an event entry when the helper the writer calls INSERTs only into another table', () => {
    const files = {
      'src/notes.ts': helper('note', 'notes'),
      'src/a.ts': caller("import { note } from './notes';", 'note();'),
    };
    expect(problemsFor(files, auditList)).toEqual([
      'w(): UPDATE t.a: the event table audit_log: w() has no INSERT into audit_log',
    ]);
  });

  it('follows a chain of helpers to a SQL const that INSERTs into the table', () => {
    const files = {
      'src/deep.ts': [
        "const INSERT_SQL = 'INSERT INTO audit_log(op) VALUES (1)';",
        DB,
        'export function deep(): void {',
        '  db.prepare(INSERT_SQL).run();',
        '}',
      ].join('\n'),
      'src/mid.ts': "import { deep } from './deep';\nexport function mid(): void {\n  [1].forEach(() => deep());\n}",
      'src/a.ts': caller("import { mid } from './mid';", 'mid();'),
    };
    expect(problemsFor(files, auditList)).toEqual([]);
  });

  it('does not count a message that holds the word UPDATE as a write', () => {
    const body = [
      "export function f(): never {\n  throw new Error('cannot UPDATE memories: the store is read-only');\n}",
      "export const NOTE = `no row to UPDATE in ${'t'} yet`;",
      "export const OTHER = 'Do not DELETE the file; REPLACE it';",
      '// UPDATE memories SET a = 1',
      '/** DELETE FROM memories */',
    ].join('\n');
    expect(scan({ 'src/a.ts': body }).writes).toEqual([]);
  });

  it('fails a list entry that matches no write', () => {
    const files = { 'src/a.ts': `${DB}\nexport function f(): void { db.prepare('UPDATE t SET a = 1').run(); }` };
    const list = {
      'src/a.ts': { 'f(): UPDATE t.a': { reason: 'a counter' }, 'gone(): UPDATE t.a': { reason: 'old' } },
      'src/none.ts': { 'x(): DELETE y': { reason: 'old' } },
    };
    expect(problemsFor(files, list)).toEqual([
      'the entry gone(): UPDATE t.a matches no write',
      'the entry x(): DELETE y matches no write',
    ]);
  });

  it('fails an entry that has no valid shape', () => {
    const files = { 'src/a.ts': `${DB}\nexport function f(): void { db.prepare('DELETE FROM t').run(); }` };
    const badEntries = [{ event: 'ev', reason: 'both' }, { reason: '  ' }, { why: 'unknown key' }, {}];
    const problems = badEntries.map((entry) => problemsFor(files, { 'src/a.ts': { 'f(): DELETE t': entry } }));
    expect(problems.map((p) => p.length)).toEqual([1, 1, 1, 1]);
    const notAnObject = checkWrites(scan(files), { 'src/a.ts': { 'f(): DELETE t': 'a string' } });
    expect(notAnObject.map((p) => p.text)).toEqual([
      'f(): DELETE t must be { "event": "<table>" } or { "reason": "<one sentence>" }',
    ]);
    expect(problems[0][0]).toContain('needs exactly one of "event" and "reason"');
    expect(problems[1][0]).toContain('has an empty reason');
    expect(problems[2][0]).toContain('has the unknown key why');
  });

  it('skips src/db/migrations, which run once', () => {
    const body = `${DB}\nexport function up(): void { db.prepare('UPDATE t SET a = 1').run(); }`;
    expect(scan({ 'src/db/migrations/v1.ts': body, 'src/b.ts': body }).writes.map((w) => w.file)).toEqual(['src/b.ts']);
  });
});
