// All that a store keeps, as text, so a test can say "as before" or "no word of it is left".
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listTableNames, tableColumns } from '../../src/db/tables.js';
import { onHandle } from './test-session.js';

// The log, the settings with the list of files still to write, and the inner tables of the search indexes.
const LEFT_OUT = /^(meta|audit_log|memories_(fts|trigram)_.*)$/;

/** Each row of every other table, the words of the search index included. */
export function storeTables(root: string): Record<string, string[]> {
  return onHandle(root, (db) =>
    Object.fromEntries(
      // listTableNames leaves out the virtual tables that hold the search words.
      [...listTableNames(db), 'memories_fts', 'memories_trigram']
        .filter((name) => !LEFT_OUT.test(name))
        .map((table) => {
          const cols = [...tableColumns(db, table)].map((c) => `quote("${c}")`).join(` || ',' || `);
          const rows = db.prepare(`SELECT ${cols} AS r FROM "${table}" ORDER BY 1`).all() as { r: string }[];
          return [table, rows.map((row) => row.r)];
        }),
    ),
  );
}

// A recall leaves these lines of a note's file behind its row until the next write.
const USE_LINES = /^(last_retrieved|retrieval_count|half_life_days|strength): .*$/gm;

/** The note files under a store, by path. */
export function noteFiles(root: string): Record<string, string> {
  const paths = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.md'));
  return Object.fromEntries(
    paths.sort().map((name) => [name, readFileSync(join(root, name), 'utf8').replace(USE_LINES, '')]),
  );
}

export const storeContents = (root: string) => ({ tables: storeTables(root), files: noteFiles(root) });
