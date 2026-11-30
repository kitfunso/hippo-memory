import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const LEDGER_FILE = 'tests/property/defect-ledger.json';
export const PLANTS_FILE = 'tests/property/plants/index.json';
export const PLANT_DIR = 'tests/property/plants';

export const MOVES = {
  listed: ['notabug', 'written', 'gone'],
  written: ['red', 'stuck'],
  stuck: ['written', 'noprop'],
  red: ['proved'],
  notabug: [],
  proved: [],
  noprop: [],
  gone: [],
};

export const STATES = Object.keys(MOVES);
export const FINAL_STATES = STATES.filter((state) => MOVES[state].length === 0);
export const BUILDS = ['none', 'dist', 'package'];

const STATE_FIELDS = {
  listed: [],
  written: ['test'],
  red: ['test', 'plant'],
  stuck: ['test', 'plant'],
  proved: ['test', 'plant'],
  noprop: ['test', 'reason'],
  gone: ['evidence'],
  notabug: ['reason'],
};

const REPLAYABLE = ['written', 'red', 'stuck', 'proved'];
const ROW_ID = /^DI?-\d{4}$/;
const BASE_FIELDS = ['id', 'behaviour', 'sources', 'state'];
const JSON_WIDTH = 120;

export function canMove(from, to) {
  return (MOVES[from] ?? []).includes(to);
}

export function isReplayable(row) {
  return REPLAYABLE.includes(row.state);
}

export function pathTo(from, to) {
  const queue = [[from]];
  const seen = new Set([from]);
  for (let path = queue.shift(); path; path = queue.shift()) {
    const last = path[path.length - 1];
    if (last === to) return path.slice(1);
    for (const next of MOVES[last] ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return null;
}

export function advance(row, target, plant) {
  const path = pathTo(row.state, target);
  if (path === null) return null;
  const { id, behaviour, sources } = row;
  const next = { id, behaviour, sources, state: target };
  for (const field of STATE_FIELDS[target]) next[field] = field === 'test' ? plant.owner : plant.patch;
  return { row: next, path };
}

const isText = (value) => String(value) === value && value.trim() !== '';
const isObject = (value) => Object(value) === value;

export function rowProblems(row) {
  const where = `row ${row?.id ?? '(no id)'}`;
  if (!isObject(row) || Array.isArray(row)) return [`${where} is not an object`];
  const problems = [];
  if (!ROW_ID.test(row.id)) problems.push(`${where}: id must look like D-0001 or DI-0001`);
  if (!isText(row.behaviour)) problems.push(`${where}: behaviour is empty`);
  if (!Array.isArray(row.sources) || row.sources.length === 0 || !row.sources.every(isText)) {
    problems.push(`${where}: sources must list at least one non-empty source`);
  }
  if (!STATES.includes(row.state)) {
    return [...problems, `${where}: state ${row.state} is not one of ${STATES.join(', ')}`];
  }
  const allowed = [...BASE_FIELDS, ...STATE_FIELDS[row.state]];
  for (const field of STATE_FIELDS[row.state]) {
    if (!isText(row[field])) problems.push(`${where}: state ${row.state} needs ${field}`);
  }
  for (const field of Object.keys(row).filter((key) => !allowed.includes(key))) {
    problems.push(`${where}: state ${row.state} does not carry ${field}`);
  }
  if (isText(row.plant) && row.plant !== `${PLANT_DIR}/${row.id}.patch`) {
    problems.push(`${where}: plant must be ${PLANT_DIR}/${row.id}.patch`);
  }
  return problems;
}

function numstatNames(patchFile, reverse) {
  const args = ['apply', ...(reverse ? ['-R'] : []), '--numstat', '-z', patchFile];
  const folder = dirname(patchFile);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(folder) };
  let out;
  try {
    out = execFileSync('git', args, { cwd: folder, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const why = String(err.stderr ?? err.message)
      .trim()
      .split('\n')[0];
    throw new Error(`git cannot read ${patchFile}: ${why}`, { cause: err });
  }
  return out
    .split('\0')
    .filter(Boolean)
    .map((record) => record.replace(/^(?:\d+|-)\t(?:\d+|-)\t/, ''));
}

export function patchFiles(patchFile) {
  const file = resolve(patchFile);
  return [...new Set([...numstatNames(file, false), ...numstatNames(file, true)])].sort();
}

const PROTECTED_PATHS = [/^tests\//, /^vitest(\.[\w-]+)?\.config\./, /^scripts\/lib\/test-/];

export function protectedFiles(files) {
  return files.filter((file) => PROTECTED_PATHS.some((pattern) => pattern.test(file)));
}

export function pinProblems(entry) {
  const where = `plant ${entry?.id}`;
  return ['assertion', 'failure']
    .filter((field) => !isText(entry?.[field]))
    .map((field) => `${where}: ${field} must be text that is not blank`);
}

export function ownerClass(file) {
  return /\.(process|server)\.test\.ts$/.exec(file)?.[1] ?? 'unit';
}

function patchProblems(where, patchFile, files) {
  let touched;
  try {
    touched = patchFiles(patchFile);
  } catch (err) {
    return [`${where}: ${err.message}`];
  }
  const problems = protectedFiles(touched).map((file) => `${where}: the patch changes ${file}, which a plant may not`);
  if (JSON.stringify(touched) !== JSON.stringify([...files].sort())) {
    problems.push(
      `${where}: files ${JSON.stringify(files)} differ from the patch, which touches ${JSON.stringify(touched)}`,
    );
  }
  return problems;
}

function plantProblems(root, entry, rowOf) {
  const where = `plant ${entry.id}`;
  const problems = [];
  const row = rowOf.get(entry.id);
  if (!row) return [`${where}: no ledger row has this id`];
  if (!isReplayable(row)) problems.push(`${where}: row is ${row.state}, which has no plant`);
  if (row.test !== entry.owner) problems.push(`${where}: row test ${row.test} is not the owner ${entry.owner}`);
  if (row.plant !== undefined && row.plant !== entry.patch) problems.push(`${where}: row plant is not ${entry.patch}`);
  if (entry.patch !== `${PLANT_DIR}/${entry.id}.patch`) {
    problems.push(`${where}: patch must be ${PLANT_DIR}/${entry.id}.patch`);
  }
  if (!BUILDS.includes(entry.build)) problems.push(`${where}: build must be one of ${BUILDS.join(', ')}`);
  if (entry.build === 'none' && ownerClass(entry.owner) !== 'unit') {
    problems.push(`${where}: a ${ownerClass(entry.owner)} owner runs dist, so build cannot be none`);
  }
  problems.push(...pinProblems(entry));
  for (const file of [entry.patch, entry.owner]) {
    if (!existsSync(join(root, file))) problems.push(`${where}: ${file} does not exist`);
  }
  if (existsSync(join(root, entry.owner)) && isText(entry.assertion)) {
    if (!readFileSync(join(root, entry.owner), 'utf8').includes(entry.assertion)) {
      problems.push(`${where}: ${entry.owner} has no test titled ${entry.assertion}`);
    }
  }
  if (existsSync(join(root, entry.patch))) {
    problems.push(...patchProblems(where, join(root, entry.patch), entry.files));
  }
  for (const file of entry.files) {
    if (!existsSync(join(root, file))) problems.push(`${where}: ${file} does not exist`);
  }
  return problems;
}

export function ledgerProblems(root, ledger, plants) {
  const problems = [];
  const rows = [...ledger.rows, ...ledger.intake];
  const seen = new Set();
  for (const row of rows) {
    problems.push(...rowProblems(row));
    if (seen.has(row.id)) problems.push(`row ${row.id}: id used twice`);
    seen.add(row.id);
  }
  for (const row of ledger.rows) {
    if (!row.id?.startsWith('D-')) problems.push(`row ${row.id}: rows hold D- ids; DI- ids go in intake`);
  }
  for (const row of ledger.intake) {
    if (!row.id?.startsWith('DI-')) problems.push(`row ${row.id}: intake holds DI- ids`);
  }
  for (const row of rows) {
    if (isText(row.test) && !existsSync(join(root, row.test))) {
      problems.push(`row ${row.id}: ${row.test} does not exist`);
    }
    if (isText(row.plant) && !plants.some((entry) => entry.id === row.id)) {
      problems.push(`row ${row.id}: plant ${row.plant} has no entry in ${PLANTS_FILE}`);
    }
  }
  const rowOf = new Map(rows.map((row) => [row.id, row]));
  const ids = new Set();
  for (const entry of plants) {
    if (ids.has(entry.id)) problems.push(`plant ${entry.id}: listed twice`);
    ids.add(entry.id);
    problems.push(...plantProblems(root, entry, rowOf));
  }
  return problems;
}

function readJson(root, file) {
  return JSON.parse(readFileSync(join(root, file), 'utf8'));
}

export function readLedger(root) {
  return readJson(root, LEDGER_FILE);
}

export function readPlants(root) {
  return readJson(root, PLANTS_FILE);
}

function formatValue(value, indent, used) {
  const pad = '  '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const flat = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
    if (!value.some(isObject) && used + flat.length <= JSON_WIDTH) return flat;
    const items = value.map((item) => `${pad}  ${formatValue(item, indent + 1, pad.length + 3)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    const lines = keys.map((key) => {
      const head = `${pad}  ${JSON.stringify(key)}: `;
      return head + formatValue(value[key], indent + 1, head.length + 1);
    });
    return `{\n${lines.join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
}

export function formatJson(value) {
  return `${formatValue(value, 0, 0)}\n`;
}

export function writeLedger(root, ledger) {
  writeFileSync(join(root, LEDGER_FILE), formatJson(ledger));
}
