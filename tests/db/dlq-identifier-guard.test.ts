import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { dlqAccess, type DlqColumn, type DlqTable } from '../../src/store/sqlite/connectors/dlq.js';
import { makeRoot } from '../_helpers/make-root.js';

type Row = Record<string, string | number | null>;
type Insert = Record<string, string | null>;

const COLUMNS: readonly DlqColumn[] = [
  { field: 'id', column: 'id', kind: 'int' },
  { field: 'tenantId', column: 'tenant_id', kind: 'text', insert: true },
  { field: 'rawPayload', column: 'raw_payload', kind: 'text', insert: true },
  { field: 'error', column: 'error', kind: 'text', insert: true },
];

// SAFETY: deliberately outside the union, to prove the runtime check holds when the types are bypassed.
const tableNamed = (name: string): DlqTable => name as DlqTable;

const TABLE_NAMES = [
  'slack_dlq',
  'github_dlq',
  '',
  'SLACK_DLQ',
  'Github_dlq',
  'slack_dlq ',
  ' github_dlq',
  'slack_dlq\n',
  'slack_dlq\u0000',
  'slack_dl',
  'slack_dlqs',
  'github_dlq;',
  'main.slack_dlq',
  '"slack_dlq"',
  'memories',
  'sqlite_master',
  '\u017flack_dlq',
];
const ASCII_CHARS = ['^', '_', '`', 'a', 'z', '{', 'A', 'Z', '0', ' ', '\n', ',', ';'];
const COLUMN_CHARS = [...ASCII_CHARS, '\u017f', '\u212a', '\u{1d41a}'];
const COLUMN_NAMES = ['', ...COLUMN_CHARS, ...COLUMN_CHARS.flatMap((a) => COLUMN_CHARS.map((b) => a + b))];
const isPlainColumn = (name: string): boolean =>
  name.length > 0 && [...name].every((c) => c === '_' || (c.charCodeAt(0) >= 97 && c.charCodeAt(0) <= 122));

function refusedWith(pattern: string, call: () => void): boolean {
  try {
    call();
    return false;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return err.message.startsWith(pattern);
  }
}

describe('dlq identifier guard', () => {
  let root: string;
  let db: DatabaseSyncLike;
  const badTable = tableNamed('slack_dlq; DROP TABLE memories');
  beforeEach(() => {
    root = makeRoot('dlq-guard');
    db = openHippoDb(root);
  });
  afterEach(() => {
    closeHippoDb(db);
  });

  it('accepts the real tables and columns', () => {
    const dlq = dlqAccess<Row, Insert>('slack_dlq', COLUMNS);
    const id = dlq.insert(db, { tenantId: 't', rawPayload: '{}', error: 'e' });
    expect(dlq.list(db, 't', 5)).toHaveLength(1);
    expect(dlq.get(db, 't', id)).not.toBeNull();
    expect(dlq.get(db, 'other', id)).toBeNull();
    dlq.markRetried(db, 't', id);
  });

  it('refuses a table outside the union', () => {
    const dlq = dlqAccess<Row, Insert>(badTable, COLUMNS);
    expect(() => dlq.insert(db, { tenantId: 't' })).toThrow(/Invalid DLQ table/);
    expect(() => dlq.list(db, 't', 1)).toThrow(/Invalid DLQ table/);
    expect(() => dlq.get(db, 't', 1)).toThrow(/Invalid DLQ table/);
    expect(() => dlq.markRetried(db, 't', 1)).toThrow(/Invalid DLQ table/);
  });

  it('refuses a column that is not a plain identifier', () => {
    const injected = (column: string): DlqColumn[] => [{ field: 'x', column, kind: 'text', insert: true }];
    expect(() =>
      dlqAccess<Row, Insert>('slack_dlq', injected('tenant_id) VALUES (1); --')).insert(db, { x: 't' }),
    ).toThrow(/Invalid DLQ column/);
    expect(() => dlqAccess<Row, Insert>('slack_dlq', injected('(SELECT 1)')).list(db, 't', 1)).toThrow(
      /Invalid DLQ column/,
    );
    expect(() => dlqAccess<Row, Insert>('slack_dlq', injected('id FROM memories --')).get(db, 't', 1)).toThrow(
      /Invalid DLQ column/,
    );
  });

  it('type:assert:src/store/sqlite/connectors/dlq.ts:assertTable', () => {
    const refusals = TABLE_NAMES.map((name) => {
      const dlq = dlqAccess<Row, Insert>(tableNamed(name), COLUMNS);
      const calls = [
        () => dlq.insert(db, { tenantId: 't', rawPayload: '{}', error: 'e' }),
        () => dlq.list(db, 't', 1),
        () => dlq.get(db, 't', 1),
        () => dlq.markRetried(db, 't', 1),
      ];
      return [name, calls.map((call) => refusedWith(`Invalid DLQ table: ${name}`, call))];
    });
    const real = new Set(['slack_dlq', 'github_dlq']);
    expect(refusals).toEqual(TABLE_NAMES.map((name) => [name, Array(4).fill(!real.has(name))]));
  });

  it('type:assert:src/store/sqlite/connectors/dlq.ts:assertColumns', () => {
    const refusals = COLUMN_NAMES.map((column) => {
      const dlq = dlqAccess<Row, Insert>('slack_dlq', [{ field: 'x', column, kind: 'text', insert: true }]);
      return [column, refusedWith(`Invalid DLQ column name: ${column}`, () => dlq.insert(db, { x: 't' }))];
    });
    expect(refusals).toEqual(COLUMN_NAMES.map((column) => [column, !isPlainColumn(column)]));
  });
});
