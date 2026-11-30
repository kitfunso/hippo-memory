import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';

function onRoot<T>(root: string, run: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return run(db);
  } finally {
    closeHippoDb(db);
  }
}

export function breakWritesAndFreeing(root: string, table: string): void {
  onRoot(root, (db) =>
    db.exec(`
      CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'write failed'); END;
      CREATE TRIGGER hold_stuck BEFORE DELETE ON meta WHEN old.key LIKE 'delivery_hold:%'
        BEGIN SELECT RAISE(ABORT, 'hold stuck'); END;
    `),
  );
}

export function mendWritesAndFreeing(root: string, table: string): void {
  onRoot(root, (db) => db.exec(`DROP TRIGGER fail_${table}; DROP TRIGGER hold_stuck;`));
}

export function breakWrites(root: string, table: string): void {
  onRoot(root, (db) =>
    db.exec(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'write failed'); END;`),
  );
}

export function mendWrites(root: string, table: string): void {
  onRoot(root, (db) => db.exec(`DROP TRIGGER fail_${table};`));
}

export function holdCount(root: string, keyLike: string): number {
  return onRoot(
    root,
    (db) => db.prepare('SELECT key FROM meta WHERE key LIKE ?').all(`delivery_hold:${keyLike}`).length,
  );
}

export function rowCount(root: string, table: string): number {
  return onRoot(root, (db) => db.prepare(`SELECT 1 FROM ${table}`).all().length);
}

export function plantHold(root: string, key: string, expiresAtMs: number): void {
  onRoot(root, (db) =>
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`delivery_hold:${key}`, String(expiresAtMs)),
  );
}
