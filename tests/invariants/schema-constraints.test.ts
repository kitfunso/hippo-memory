import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkCheck,
  checkNotNull,
  checkUnique,
  listedText,
  parseSchemaKey,
  uniqueKeyOf,
} from '../_helpers/schema-checks.js';
import { checkForeignKey, foreignKeyOf } from '../_helpers/schema-fk-checks.js';
import { onStore, storesOfEveryKind, type KindStore } from '../_helpers/schema-stores.js';

type CatalogueRow = { key?: string; source: string; statement: string };

// SAFETY: tests/invariants/catalogue.test.ts holds the catalogue to this shape.
const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, 'catalogue.json'), 'utf8')) as CatalogueRow[];
const rows = catalogue.filter((row) => row.source === 'schema');
const keys = rows.map((row) => row.key!);
const statements = new Map(rows.map((row) => [row.key!, row.statement]));

const stores = storesOfEveryKind('schema-invariants');

function catalogueDeleteAction(key: string): string {
  const action = /; on delete: ([A-Z ]+)$/.exec(statements.get(key)!)?.[1];
  if (action === undefined) throw new Error(`the catalogue names no delete action for ${key}`);
  return action;
}

function claimedWhere(key: string): string {
  return /, among the rows where (.+)$/.exec(statements.get(key)!)?.[1] ?? '1';
}

function holds(store: KindStore, key: string): void {
  const parsed = parseSchemaKey(key);
  const { db } = store;
  expect(listedText(db, key)).toBeDefined();
  expect(listedText(db, key)).toBe(listedText(stores()[0]!.db, key));
  if (parsed.kind === 'fk') {
    expect(foreignKeyOf(db, parsed.table, parsed.id).onDelete).toBe(catalogueDeleteAction(key));
  }
  if (parsed.kind === 'notnull') checkNotNull(db, parsed.table, parsed.id);
  else if (parsed.kind === 'fk') checkForeignKey(db, parsed.table, parsed.id);
  else if (parsed.kind === 'check') checkCheck(db, parsed.table, parsed.id);
  else checkUnique(db, { ...uniqueKeyOf(db, parsed), where: claimedWhere(key) });
}

describe('every schema constraint holds on a fresh store and on a store migrated from v1', () => {
  for (const key of keys) {
    it(key, async () => {
      for (const store of stores()) await onStore(store.kind, () => holds(store, key));
    });
  }
});
