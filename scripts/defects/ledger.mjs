import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { projectOfName } from '../lib/test-project.mjs';
import { pinnedTestProblem } from './pinned-test.mjs';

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

const ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const CHANGE_LINES = ['old mode ', 'new mode ', 'new file mode ', 'deleted file mode ', 'rename from ', 'copy from '];
const BINARY_HUNK = /^(?:literal|delta) (\d+)$/;
const BASE85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';
const NAME_LINES = [
  ['diff --git ', null],
  ['--- ', 1],
  ['+++ ', 1],
  ['rename from ', 0],
  ['rename to ', 0],
  ['copy from ', 0],
  ['copy to ', 0],
];

function unquote(text, where) {
  const bytes = [];
  let at = 1;
  for (; at < text.length && text[at] !== '"'; at++) {
    if (text[at] !== '\\') {
      const char = String.fromCodePoint(text.codePointAt(at));
      bytes.push(...Buffer.from(char, 'utf8'));
      at += char.length - 1;
      continue;
    }
    const next = text[++at];
    if (/[0-7]/.test(next ?? '')) {
      bytes.push(Number.parseInt(text.slice(at, at + 3), 8));
      at += 2;
    } else if (next in ESCAPES) bytes.push(ESCAPES[next]);
    else throw new Error(`${where}: unknown escape \\${next} in ${text}`);
  }
  if (text[at] !== '"') throw new Error(`${where}: unclosed quote in ${text}`);
  return { name: Buffer.from(bytes).toString('utf8'), rest: text.slice(at + 1) };
}

function stripPrefix(name, where) {
  const slash = name.indexOf('/');
  if (slash < 0) throw new Error(`${where}: ${name} has no a/ or b/ prefix to strip`);
  return name.slice(slash + 1);
}

function fileName(text, strip, where) {
  const raw = text.startsWith('"') ? unquote(text, where).name : text.split('\t')[0];
  if (raw === '/dev/null') return [];
  return [strip ? stripPrefix(raw, where) : raw];
}

function headerNames(rest, where) {
  const strip = (name) => stripPrefix(name, where);
  if (rest.startsWith('"')) {
    const first = unquote(rest, where);
    return [first.name, ...fileName(first.rest.trimStart(), false, where)].map(strip);
  }
  const quoted = rest.indexOf(' "');
  if (quoted >= 0) return [rest.slice(0, quoted), unquote(rest.slice(quoted + 1), where).name].map(strip);
  for (let at = rest.indexOf(' '); at >= 0; at = rest.indexOf(' ', at + 1)) {
    const left = rest.slice(0, at);
    const right = rest.slice(at + 1);
    if (left.includes('/') && right.includes('/') && strip(left) === strip(right)) return [strip(left)];
  }
  return [];
}

function skipHunk(lines, start, header, where) {
  const [, old = '1', fresh = '1'] = HUNK.exec(header) ?? [];
  let oldLeft = Number(old);
  let newLeft = Number(fresh);
  let at = start;
  for (; at < lines.length - 1 && (oldLeft > 0 || newLeft > 0); at++) {
    const mark = lines[at][0] ?? ' ';
    if (mark === '\\') continue;
    if (mark !== ' ' && mark !== '-' && mark !== '+') break;
    if (mark !== '+') oldLeft--;
    if (mark !== '-') newLeft--;
  }
  if (oldLeft > 0 || newLeft > 0) {
    throw new Error(`${where}: the hunk at line ${start} ends before its ${old} old and ${fresh} new lines`);
  }
  return at;
}

function lineBytes(mark) {
  if (mark >= 'A' && mark <= 'Z') return mark.charCodeAt(0) - 64;
  if (mark >= 'a' && mark <= 'z') return mark.charCodeAt(0) - 70;
  return 0;
}

function base85Line(line) {
  const bytes = lineBytes(line[0] ?? '');
  const data = line.slice(1);
  if (bytes === 0 || data.length !== Math.ceil(bytes / 4) * 5) return null;
  const out = [];
  for (let at = 0; at < data.length; at += 5) {
    let value = 0;
    for (const char of data.slice(at, at + 5)) {
      const digit = BASE85.indexOf(char);
      if (digit < 0) return null;
      value = value * 85 + digit;
    }
    if (value > 0xffffffff) return null;
    out.push(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  }
  return out.slice(0, bytes);
}

function inflatedSize(data, problem) {
  try {
    return inflateSync(Buffer.from(data)).length;
  } catch (err) {
    throw new Error(`${problem}: ${err.message}`, { cause: err });
  }
}

function skipBinaryHunk(lines, start, where) {
  const [, size] = BINARY_HUNK.exec(lines[start] ?? '') ?? [];
  if (size === undefined) throw new Error(`${where}: line ${start + 1} starts no literal or delta binary hunk`);
  const data = [];
  let at = start + 1;
  for (; at < lines.length - 1 && lines[at] !== ''; at++) {
    const bytes = base85Line(lines[at]);
    if (!bytes) throw new Error(`${where}: line ${at + 1} is not a whole line of base85 binary patch data`);
    data.push(...bytes);
  }
  if (at >= lines.length - 1) {
    throw new Error(`${where}: the binary hunk at line ${start + 1} ends before the blank line after its data`);
  }
  const problem = `${where}: the binary hunk at line ${start + 1} does not inflate to its ${size} bytes`;
  const inflated = inflatedSize(data, problem);
  if (inflated !== Number(size)) throw new Error(`${problem}; it inflates to ${inflated}`);
  return at + 1;
}

function skipBinary(lines, start, where) {
  const at = skipBinaryHunk(lines, start, where);
  return BINARY_HUNK.test(lines[at] ?? '') ? skipBinaryHunk(lines, at, where) : at;
}

export function patchFiles(patchFile) {
  const file = resolve(patchFile);
  const where = `cannot read ${file}`;
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''));
  const sections = [];
  let section = null;
  for (let at = 0; at < lines.length;) {
    const line = lines[at++];
    if (HUNK.test(line)) {
      at = skipHunk(lines, at, line, where);
      if (section) section.changes = true;
      continue;
    }
    if (line === 'GIT binary patch') {
      at = skipBinary(lines, at, where);
      if (section) section.changes = true;
      continue;
    }
    if (line.startsWith('diff --git ') || (line.startsWith('--- ') && (section === null || section.changes))) {
      section = { names: [], changes: false };
      sections.push(section);
    }
    if (section && CHANGE_LINES.some((start) => line.startsWith(start))) section.changes = true;
    const hit = NAME_LINES.find(([start]) => line.startsWith(start));
    if (!hit || !section) continue;
    const text = line.slice(hit[0].length);
    section.names.push(...(hit[1] === null ? headerNames(text, where) : fileName(text, hit[1] === 1, where)));
  }
  const named = sections.filter((entry) => entry.names.length > 0);
  if (named.length === 0) throw new Error(`${where}: it names no file`);
  const bare = named.find((entry) => !entry.changes);
  if (bare) {
    throw new Error(
      `${where}: it names ${bare.names[0]} but holds no hunk, no binary patch and no mode, rename or copy line for it`,
    );
  }
  return [...new Set(named.flatMap((entry) => entry.names))].sort();
}

const PROTECTED_PATHS = [
  /^tests\//,
  /^vitest(\.[\w-]+)?\.config\./,
  /^scripts\/lib\/test-/,
  /^scripts\/defects\//,
  /(^|\/)package\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
];

export function protectedFiles(files) {
  return files.filter((file) => PROTECTED_PATHS.some((pattern) => pattern.test(file)));
}

export function pinProblems(entry) {
  const where = `plant ${entry?.id}`;
  return ['assertion', 'failure']
    .filter((field) => !isText(entry?.[field]))
    .map((field) => `${where}: ${field} must be text that is not blank`);
}

export function entryProblems(entry, row) {
  const where = `plant ${entry?.id}`;
  const problems = [];
  if (row.test !== entry.owner) problems.push(`${where}: row test ${row.test} is not the owner ${entry.owner}`);
  if (!BUILDS.includes(entry.build)) problems.push(`${where}: build must be one of ${BUILDS.join(', ')}`);
  const project = projectOfName(entry.owner);
  if (entry.build === 'none' && (project === 'process' || project === 'server')) {
    problems.push(`${where}: a ${project} owner runs dist, so build cannot be none`);
  }
  return [...problems, ...pinProblems(entry)];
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

function plantProblems(root, entry, rowOf, ts) {
  const where = `plant ${entry.id}`;
  const problems = [];
  const row = rowOf.get(entry.id);
  if (!row) return [`${where}: no ledger row has this id`];
  if (!isReplayable(row)) problems.push(`${where}: row is ${row.state}, which has no plant`);
  if (row.plant !== undefined && row.plant !== entry.patch) problems.push(`${where}: row plant is not ${entry.patch}`);
  if (entry.patch !== `${PLANT_DIR}/${entry.id}.patch`) {
    problems.push(`${where}: patch must be ${PLANT_DIR}/${entry.id}.patch`);
  }
  problems.push(...entryProblems(entry, row));
  for (const file of [entry.patch, entry.owner]) {
    if (!existsSync(join(root, file))) problems.push(`${where}: ${file} does not exist`);
  }
  if (existsSync(join(root, entry.owner)) && isText(entry.assertion)) {
    const unpinned = pinnedTestProblem(ts, join(root, entry.owner), entry.assertion);
    if (unpinned) problems.push(`${where}: ${entry.owner} ${unpinned}`);
  }
  if (existsSync(join(root, entry.patch))) {
    problems.push(...patchProblems(where, join(root, entry.patch), entry.files));
  }
  for (const file of entry.files) {
    if (!existsSync(join(root, file))) problems.push(`${where}: ${file} does not exist`);
  }
  return problems;
}

export function ledgerProblems(root, ledger, plants, ts) {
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
    problems.push(...plantProblems(root, entry, rowOf, ts));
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
