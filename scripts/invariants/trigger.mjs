import { printWhenRun } from './lib.mjs';
import { migratedDb } from './migrated.mjs';
import { triggerStatement } from './sql-text.mjs';

export function list() {
  return migratedDb()
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
    .map(({ name, tbl_name: table, sql }) => ({
      key: `trigger:${name}`,
      source: 'trigger',
      where: `hippo.db:${table}`,
      text: triggerStatement(name, sql),
    }));
}

await printWhenRun(import.meta.url, list);
