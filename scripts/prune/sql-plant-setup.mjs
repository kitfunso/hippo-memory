import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, expect } from 'vitest';
import { relativeTo } from './report.mjs';
import { sqlVariants } from './sql-plants.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync, StatementSync } = require('node:sqlite');
const HOOK = Symbol.for('hippo-prune.sql-plants');
const RUNS = ['run', 'get', 'all', 'iterate'];
const FRAME = /(?:\(|at )((?:file:\/\/)?[^()\s][^()]*?):(\d+):\d+\)?$/;

function framePath(raw) {
  return raw.startsWith('file:') ? fileURLToPath(raw) : raw;
}

function siteOf(stack, root, area) {
  for (const line of stack.split('\n').slice(1)) {
    const at = FRAME.exec(line.trim());
    if (!at) continue;
    const rel = relativeTo(root, framePath(at[1]));
    if (area.some((prefix) => rel.startsWith(prefix))) return `${rel}:${at[2]}`;
  }
  return null;
}

function currentCase(root) {
  const { currentTestName, testPath } = expect.getState();
  return testPath ? `${relativeTo(root, testPath)}#${currentTestName ?? ''}` : null;
}

function discover(hook, prepare) {
  const { root, area, out } = hook;
  const statementOf = new WeakMap();
  DatabaseSync.prototype.prepare = function prepareSeen(sql) {
    const stmt = prepare.call(this, sql);
    const site = siteOf(new Error().stack ?? '', root, area);
    if (site === null) return stmt;
    statementOf.set(stmt, sql);
    const seen = hook.found.get(sql) ?? { sites: new Set(), cases: new Set(), invalid: null };
    hook.found.set(sql, seen);
    seen.sites.add(site);
    seen.invalid ??= hook.checked.get(sql) ?? check(this, prepare, sql);
    hook.checked.set(sql, seen.invalid);
    const at = currentCase(root);
    if (at) seen.cases.add(at);
    return stmt;
  };
  for (const name of RUNS) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function runSeen(...params) {
      const sql = statementOf.get(this);
      const at = sql === undefined ? null : currentCase(root);
      if (at) hook.found.get(sql)?.cases.add(at);
      return original.apply(this, params);
    };
  }
  hook.flush = () => {
    const lines = [...hook.found].map(([sql, s]) =>
      JSON.stringify({ sql, sites: [...s.sites], cases: [...s.cases], invalid: s.invalid }),
    );
    hook.found.clear();
    if (lines.length > 0) appendFileSync(join(out, `${process.pid}.jsonl`), `${lines.join('\n')}\n`);
  };
}

function check(db, prepare, sql) {
  const invalid = {};
  for (const [i, v] of sqlVariants(sql).entries()) {
    try {
      prepare.call(db, v.sql);
    } catch (error) {
      invalid[i] = error.message;
    }
  }
  return invalid;
}

function plant(hook, prepare) {
  const { sql, variant } = JSON.parse(readFileSync(hook.plantFile, 'utf8'));
  let marked = false;
  DatabaseSync.prototype.prepare = function preparePlanted(text) {
    if (text !== sql) return prepare.call(this, text);
    if (!marked) appendFileSync(hook.applied, `${process.pid}\n`);
    marked = true;
    return prepare.call(this, variant);
  };
  hook.flush = () => {};
}

function install() {
  const env = process.env;
  const hook = {
    root: env.PRUNE_SQL_ROOT,
    area: (env.PRUNE_SQL_AREA ?? '').split(',').filter(Boolean),
    out: env.PRUNE_SQL_OUT,
    plantFile: env.PRUNE_SQL_PLANT,
    applied: env.PRUNE_SQL_APPLIED,
    only: env.PRUNE_SQL_CASE,
    found: new Map(),
    checked: new Map(),
  };
  const prepare = DatabaseSync.prototype.prepare;
  if (env.PRUNE_SQL_MODE === 'discover') discover(hook, prepare);
  else if (env.PRUNE_SQL_MODE === 'plant') plant(hook, prepare);
  else {
    throw new Error(
      `PRUNE_SQL_MODE is ${env.PRUNE_SQL_MODE ?? 'unset'}; scripts/prune/clause-plants.mjs sets it to discover or plant`,
    );
  }
  return hook;
}

globalThis[HOOK] ??= install();
afterAll(() => globalThis[HOOK].flush());
beforeEach((context) => {
  const { only, root } = globalThis[HOOK];
  if (only && currentCase(root) !== only) context.skip();
});
