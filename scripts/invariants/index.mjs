#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib.mjs';
import { inScope } from './scope.mjs';

const SOURCES = ['schema', 'sort', 'type', 'crosslayer', 'trigger', 'transition', 'doc', 'boundary', 'defect'];
const STATUSES = ['proved', 'bounded', 'open', 'broken'];
const LISTED = ['schema', 'sort', 'type', 'trigger', 'doc'];
const DEFAULT_CATALOGUE = join(ROOT, 'tests/invariants/catalogue.json');

const pairOf = (row) => `${row.source}|${row.key}`;

function compare(listed, catalogue) {
  const keyed = catalogue.filter((row) => row.key !== undefined);
  const listedPairs = new Set(listed.map(pairOf));
  const cataloguedPairs = new Set(keyed.map(pairOf));
  const seen = new Set();
  const duplicates = [];
  for (const row of keyed) {
    if (seen.has(pairOf(row))) duplicates.push(row.key);
    seen.add(pairOf(row));
  }
  return {
    missing: listed.filter((row) => inScope(row) && !cataloguedPairs.has(pairOf(row))),
    stale: keyed.filter((row) => LISTED.includes(row.source) && !listedPairs.has(pairOf(row))).map((row) => row.key),
    keyedWithoutLister: keyed.filter((row) => !LISTED.includes(row.source)).map((row) => `${row.id} (${row.source})`),
    keylessWithLister: catalogue
      .filter((row) => LISTED.includes(row.source) && row.key === undefined)
      .map((row) => row.id),
    duplicates,
  };
}

function countsBySource(listed, catalogue, missing) {
  return SOURCES.map((source) => {
    const rows = catalogue.filter((row) => row.source === source);
    return {
      source,
      listed: LISTED.includes(source) ? listed.filter((row) => row.source === source).length : null,
      inScope: LISTED.includes(source) ? listed.filter((row) => row.source === source && inScope(row)).length : null,
      missing: LISTED.includes(source) ? missing.filter((row) => row.source === source).length : null,
      ...Object.fromEntries(STATUSES.map((status) => [status, rows.filter((row) => row.status === status).length])),
    };
  });
}

function renderTable(counts) {
  const cell = (value) => String(value ?? '-').padStart(9);
  const header = ['source', 'listed', 'in scope', 'missing', ...STATUSES];
  const lines = [header.map((name, i) => (i === 0 ? name.padEnd(11) : name.padStart(9))).join('')];
  for (const row of counts) {
    const values = [row.listed, row.inScope, row.missing, ...STATUSES.map((status) => row[status])];
    lines.push(row.source.padEnd(11) + values.map(cell).join(''));
  }
  const total = (name) => counts.reduce((sum, row) => sum + (row[name] ?? 0), 0);
  const values = ['listed', 'inScope', 'missing', ...STATUSES].map(total);
  lines.push('total'.padEnd(11) + values.map(cell).join(''));
  return lines.join('\n');
}

async function listAll() {
  if (!existsSync(join(ROOT, 'dist/db/open.js'))) {
    console.error(
      'dist/ is missing; run `npm run build` first, since the schema and trigger listers open a migrated store.',
    );
    process.exit(2);
  }
  const listers = await Promise.all(LISTED.map((name) => import(`./${name}.mjs`)));
  return listers.flatMap((lister) => lister.list());
}

function addMissing(catalogue, missing, path) {
  const last = Math.max(0, ...catalogue.map((row) => Number(row.id.slice(2))));
  const added = missing.map((row, i) => ({
    id: `I-${String(last + i + 1).padStart(4, '0')}`,
    key: row.key,
    statement: row.text,
    source: row.source,
    where: row.where,
    status: 'open',
    why: 'not linked',
  }));
  writeFileSync(path, `${JSON.stringify([...catalogue, ...added], null, 2)}\n`);
  return added.length;
}

function report({ missing, stale, duplicates, keyedWithoutLister, keylessWithLister }) {
  for (const row of missing) console.error(`missing from the catalogue: ${row.key}`);
  for (const key of stale) console.error(`in the catalogue but no longer listed: ${key}`);
  for (const key of duplicates) console.error(`listed twice in the catalogue: ${key}`);
  for (const id of keyedWithoutLister) console.error(`has a key, but its source has no lister: ${id}`);
  for (const id of keylessWithLister) console.error(`has no key, but its source has a lister: ${id}`);
  console.error(
    'Fix: `npm run invariants -- --add` appends the missing rows as open; write each one a statement and a status.',
  );
}

async function main(args) {
  const at = args.indexOf('--catalogue');
  const path = at === -1 ? DEFAULT_CATALOGUE : args[at + 1];
  const catalogue = JSON.parse(readFileSync(path, 'utf8'));
  const listed = await listAll();
  const found = compare(listed, catalogue);
  if (args.includes('--add')) {
    console.log(`added ${addMissing(catalogue, found.missing, path)} rows to ${path}`);
    return 0;
  }
  const counts = countsBySource(listed, catalogue, found.missing);
  console.log(args.includes('--json') ? JSON.stringify({ counts, ...found }) : renderTable(counts));
  const failed = Object.values(found).some((problems) => problems.length > 0);
  if (!args.includes('--check')) return 0;
  if (failed) report(found);
  else console.log('Invariant catalogue OK: every listed row in scope is catalogued.');
  return failed ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
