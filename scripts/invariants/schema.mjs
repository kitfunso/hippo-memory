import { printWhenRun } from './lib.mjs';
import { migratedDb } from './migrated.mjs';
import { rowsOfDb } from './schema-rows.mjs';

export const list = () => rowsOfDb(migratedDb());

await printWhenRun(import.meta.url, list);
