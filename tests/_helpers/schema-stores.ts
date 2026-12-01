import { afterAll, beforeAll } from 'vitest';
import { closeHippoDb, getHippoDbPath, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { initStore } from '../../src/store/sqlite/runtime/handles.js';
import { makeRoot } from './make-root.js';

export const V1_DDL = `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, created TEXT NOT NULL, last_retrieved TEXT NOT NULL,
    retrieval_count INTEGER NOT NULL, strength REAL NOT NULL, half_life_days REAL NOT NULL,
    layer TEXT NOT NULL, tags_json TEXT NOT NULL, emotional_valence TEXT NOT NULL,
    schema_fit REAL NOT NULL, source TEXT NOT NULL, outcome_score REAL,
    conflicts_with_json TEXT NOT NULL, pinned INTEGER NOT NULL, confidence TEXT NOT NULL,
    content TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_memories_layer_created ON memories(layer, created);
  CREATE INDEX idx_memories_last_retrieved ON memories(last_retrieved);
  CREATE TABLE consolidation_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL,
    decayed INTEGER NOT NULL, merged INTEGER NOT NULL, removed INTEGER NOT NULL
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta (key, value) VALUES ('schema_version', '1');
  PRAGMA user_version = 1;
`;

export const STORE_KINDS = ['fresh', 'v1'] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

export function storeOfKind(kind: StoreKind, label: string): string {
  if (kind === 'fresh') return makeRoot(`${label}-fresh`);
  const root = makeRoot(`${label}-v1`, { init: false });
  const old = new DatabaseSync(getHippoDbPath(root));
  try {
    old.exec(V1_DDL);
  } finally {
    old.close();
  }
  initStore(root);
  return root;
}

export interface KindStore {
  readonly kind: StoreKind;
  readonly root: string;
  readonly db: DatabaseSyncLike;
}

export function storesOfEveryKind(label: string): () => readonly KindStore[] {
  let stores: KindStore[] = [];
  beforeAll(() => {
    stores = STORE_KINDS.map((kind) => {
      const root = storeOfKind(kind, label);
      return { kind, root, db: openHippoDb(root) };
    });
  });
  afterAll(() => {
    for (const { db } of stores.splice(0)) closeHippoDb(db);
  });
  return () => stores;
}

export function attempt(db: DatabaseSyncLike, sql: string, values: readonly SqlParam[] = []): string | null {
  try {
    db.prepare(sql).run(...values);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export type SqlParam = string | number | Uint8Array | null;

export function rolledBack<T>(db: DatabaseSyncLike, fn: () => T): T {
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    db.exec('ROLLBACK');
  }
}

export async function onStore<T>(kind: StoreKind, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${kind} store: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function dropTriggersOn(db: DatabaseSyncLike, table: string): void {
  // SAFETY: the SELECT names one TEXT column, name.
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table) as {
    name: string;
  }[];
  for (const { name } of rows) db.exec(`DROP TRIGGER "${name}"`);
}
