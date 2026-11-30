import { printWhenRun } from './lib.mjs';
import { migratedDb } from './migrated.mjs';

const RAISE = "RAISE(ABORT, '";

function effectOf(body) {
  const at = body.indexOf(RAISE);
  if (at === -1) {
    const [first, ...rest] = body
      .split(';')
      .map((step) => step.trim())
      .filter(Boolean);
    return `runs ${first}${rest.length === 0 ? '' : ` and ${rest.length} more`}`;
  }
  const message = body.slice(at + RAISE.length, body.indexOf("')", at));
  return `aborts the statement with "${message}"`;
}

function statementOf(name, sql) {
  const flat = sql.split(/\s+/).join(' ');
  const begin = flat.search(/\bBEGIN\b/);
  const header = flat.slice(flat.indexOf(name) + name.length, begin).trim();
  const body = flat
    .slice(begin + 5)
    .replace(/;?\s*END;?$/, '')
    .trim();
  return `Trigger ${name} fires ${header}, and its body ${effectOf(body)}`;
}

export function list() {
  return migratedDb()
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
    .map(({ name, tbl_name: table, sql }) => ({
      key: `trigger:${name}`,
      source: 'trigger',
      where: `hippo.db:${table}`,
      text: statementOf(name, sql),
    }));
}

await printWhenRun(import.meta.url, list);
