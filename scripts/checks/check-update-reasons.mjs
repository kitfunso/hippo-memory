#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { programFromConfig } from './check-floating-promises.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

export const LIST_PATH = 'docs/store-updates.json';
const MIGRATIONS = 'src/db/migrations/';
const HOLE = '\0';
const DYNAMIC_TABLE = '<dynamic table>';
const UNKNOWN_TABLE = '<unknown table>';
const VERBS = ['UPDATE', 'DELETE', 'REPLACE', 'UPSERT'];
const PART = String.raw`["\[]?[\w\0]+["\]]?`;
const NAME = String.raw`(${PART}(?:\.${PART})?)`;
const UPDATE_RE = new RegExp(String.raw`\bUPDATE\s+(?:OR\s+\w+\s+)?${NAME}\s+SET\s+(?:${NAME})?`, 'gi');
const DELETE_RE = new RegExp(String.raw`\bDELETE\s+FROM\s+${NAME}`, 'gi');
const REPLACE_RE = new RegExp(String.raw`\bINSERT\s+OR\s+REPLACE\s+INTO\s+${NAME}`, 'gi');
const INSERT_RE = new RegExp(String.raw`\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+${NAME}`, 'gi');
const UPSERT_RE = new RegExp(
  String.raw`\bON\s+CONFLICT\b(?:(?!\bDO\b)[\s\S])*?\bDO\s+UPDATE\s+SET\s+(?:${NAME})?`,
  'gi',
);

const isStringPart = (node) =>
  ts.isStringLiteralLike(node) ||
  ts.isTemplateExpression(node) ||
  (ts.isParenthesizedExpression(node) && isStringPart(node.expression)) ||
  (ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (isStringPart(node.left) || isStringPart(node.right)));

function stringText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => HOLE + span.literal.text).join('');
  }
  if (ts.isParenthesizedExpression(node)) return stringText(node.expression);
  const partText = (part) => (isStringPart(part) ? stringText(part) : HOLE);
  return partText(node.left) + partText(node.right);
}

function holesOf(node, out = []) {
  if (ts.isTemplateExpression(node)) {
    for (const span of node.templateSpans) out.push(span.expression);
  } else if (ts.isParenthesizedExpression(node)) {
    holesOf(node.expression, out);
  } else if (ts.isBinaryExpression(node)) {
    for (const part of [node.left, node.right]) {
      if (isStringPart(part)) holesOf(part, out);
      else out.push(part);
    }
  }
  return out;
}

const propName = (name) => (ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : name.getText());

function ownerName(member) {
  const owner = member.parent;
  if (!ts.isClassLike(owner)) return undefined;
  return owner.name?.text ?? '<anonymous class>';
}

function functionName(fn) {
  if (ts.isFunctionDeclaration(fn) || (ts.isFunctionExpression(fn) && fn.name)) return fn.name?.text;
  if (ts.isConstructorDeclaration(fn)) return `${ownerName(fn)}.constructor`;
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessor(fn) || ts.isSetAccessor(fn)) {
    const owner = ownerName(fn);
    return owner ? `${owner}.${propName(fn.name)}` : propName(fn.name);
  }
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent)) return propName(parent.name);
  if (ts.isPropertyDeclaration(parent)) return `${ownerName(parent)}.${propName(parent.name)}`;
  return undefined;
}

const isFunctionNode = (node) =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isGetAccessor(node) ||
  ts.isSetAccessor(node);

/**
 * The code that holds a node: the nearest named function (`name()`, `Class.method()` for a method), else the
 * outermost module const (`NAME`, with its declaration), else `<module>`.
 * @param {ts.Node} node a node of a bound program, so its parents are set
 * @returns {{ name: string, decl?: ts.VariableDeclaration }}
 */
export function writerOf(node) {
  let decl;
  for (let up = node.parent; up; up = up.parent) {
    if (isFunctionNode(up)) {
      const name = functionName(up);
      if (name !== undefined) return { name: `${name}()` };
    } else if (ts.isVariableDeclaration(up) && ts.isIdentifier(up.name)) {
      decl = up;
    }
  }
  return decl ? { name: decl.name.text, decl } : { name: '<module>' };
}

const countLines = (text, end) => text.slice(0, end).split('\n').length - 1;
const bareSqlName = (raw) => raw.replace(/["[\]]/g, '');
const tableName = (raw) => (raw.includes(HOLE) ? DYNAMIC_TABLE : bareSqlName(raw));
const columnName = (raw) => (raw === undefined || raw.includes(HOLE) ? undefined : bareSqlName(raw));

function* sqlWrites(text) {
  for (const m of text.matchAll(UPDATE_RE)) {
    yield { verb: 'UPDATE', index: m.index, table: tableName(m[1]), column: columnName(m[2]) };
  }
  for (const m of text.matchAll(DELETE_RE)) yield { verb: 'DELETE', index: m.index, table: tableName(m[1]) };
  for (const m of text.matchAll(REPLACE_RE)) yield { verb: 'REPLACE', index: m.index, table: tableName(m[1]) };
  const inserts = [...text.matchAll(INSERT_RE)];
  for (const m of text.matchAll(UPSERT_RE)) {
    const into = inserts.filter((i) => i.index < m.index).at(-1);
    yield {
      verb: 'UPSERT',
      index: m.index,
      table: into ? tableName(into[1]) : UNKNOWN_TABLE,
      column: columnName(m[1]),
    };
  }
}

const writeKey = (writer, w) => `${writer.name}: ${w.verb} ${w.table}${w.column ? `.${w.column}` : ''}`;

function scanFile(sf, file, writes, inserts) {
  const scanString = (expr) => {
    const text = stringText(expr);
    const writer = writerOf(expr);
    const line = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1;
    for (const w of sqlWrites(text)) {
      writes.push({
        file,
        line: line + countLines(text, w.index),
        verb: w.verb,
        table: w.table,
        column: w.column,
        writer,
        key: writeKey(writer, w),
      });
    }
    for (const m of text.matchAll(INSERT_RE)) {
      const at = `${file}\n${writer.name}`;
      inserts.set(at, (inserts.get(at) ?? new Set()).add(bareSqlName(m[1]).toLowerCase()));
    }
  };
  const visit = (node) => {
    if (!isStringPart(node)) return ts.forEachChild(node, visit);
    scanString(node);
    holesOf(node).forEach(visit);
  };
  visit(sf);
}

/**
 * Every UPDATE, DELETE, INSERT OR REPLACE and ON CONFLICT DO UPDATE that a string, template or `+` chain in src
 * spells, outside src/db/migrations, with the writer that holds it. A word like UPDATE in message text is no write.
 * @param {ts.Program} program
 * @param {string} root the directory that holds src/
 */
export function writesIn(program, root) {
  const base = resolve(root).replace(/\\/g, '/');
  program.getTypeChecker();
  const files = program
    .getSourceFiles()
    .filter(
      (sf) =>
        !sf.isDeclarationFile &&
        sf.fileName.startsWith(`${base}/src/`) &&
        !sf.fileName.startsWith(`${base}/${MIGRATIONS}`),
    );
  const writes = [];
  const inserts = new Map();
  for (const sf of files) scanFile(sf, sf.fileName.slice(base.length + 1), writes, inserts);
  writes.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { program, base, files, writes, inserts, srcFiles: new Set(files), edges: new Map() };
}

const relFile = (found, sf) => sf.fileName.slice(found.base.length + 1);

function functionInitializer(decl) {
  const holds = ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl);
  return holds && decl.initializer && isFunctionNode(decl.initializer) ? decl.initializer : undefined;
}

function declKey(decl) {
  const fn = isFunctionNode(decl) ? decl : functionInitializer(decl);
  if (fn) {
    const name = functionName(fn);
    return name === undefined ? writerOf(fn).name : `${name}()`;
  }
  return ts.isVariableDeclaration(decl) && decl.initializer ? writerOf(decl.initializer).name : undefined;
}

function isCalleeOrArgument(id) {
  const expr = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
  const call = expr.parent;
  return ts.isCallExpression(call) && (call.expression === expr || call.arguments.includes(expr));
}

const readsConst = (decl) =>
  ts.isVariableDeclaration(decl) && decl.initializer !== undefined && !isFunctionNode(decl.initializer);

function targetsOf(found, id) {
  const checker = found.program.getTypeChecker();
  let symbol = checker.getSymbolAtLocation(id);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const call = isCalleeOrArgument(id);
  return (symbol?.declarations ?? []).flatMap((decl) => {
    const sf = decl.getSourceFile();
    if (!found.srcFiles.has(sf) || decl.name === id || !(call || readsConst(decl))) return [];
    const name = declKey(decl);
    return name === undefined ? [] : [{ file: relFile(found, sf), name }];
  });
}

function edgesIn(found, file) {
  const cached = found.edges.get(file);
  if (cached) return cached;
  const edges = new Map();
  const sf = found.files.find((f) => relFile(found, f) === file);
  const visit = (node) => {
    if (ts.isIdentifier(node) && isUse(node)) {
      const from = writerOf(node).name;
      const out = edges.get(from) ?? new Map();
      for (const to of targetsOf(found, node)) out.set(`${to.file}\n${to.name}`, to);
      edges.set(from, out);
    }
    ts.forEachChild(node, visit);
  };
  if (sf) visit(sf);
  found.edges.set(file, edges);
  return edges;
}

/**
 * Whether the code `at` holds INSERTs into `table`, itself or through a function it calls or hands to a call, or
 * a SQL const it reads, followed across files by the type checker.
 * @param {ReturnType<typeof writesIn>} found
 * @param {{ file: string, name: string }} at
 * @param {string} table lower case
 */
export function insertsInto(found, at, table, seen = new Set()) {
  const key = `${at.file}\n${at.name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  if (found.inserts.get(key)?.has(table)) return true;
  const next = edgesIn(found, at.file).get(at.name) ?? new Map();
  return [...next.values()].some((to) => insertsInto(found, to, table, seen));
}

const isUse = (id) =>
  !ts.isImportSpecifier(id.parent) && !ts.isExportSpecifier(id.parent) && !ts.isImportClause(id.parent);

function runnersOf(found, decl, seen = new Set()) {
  if (seen.has(decl)) return [];
  seen.add(decl);
  const checker = found.program.getTypeChecker();
  const target = checker.getSymbolAtLocation(decl.name);
  const runners = new Map();
  for (const sf of found.files) {
    const file = sf.fileName.slice(found.base.length + 1);
    const visit = (node) => {
      if (ts.isIdentifier(node) && node.text === decl.name.text && node !== decl.name && isUse(node)) {
        let symbol = checker.getSymbolAtLocation(node);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const writer = symbol === target ? writerOf(node) : undefined;
        if (writer?.decl) {
          for (const r of runnersOf(found, writer.decl, seen)) runners.set(`${r.file}\n${r.name}`, r);
        } else if (writer) {
          runners.set(`${file}\n${writer.name}`, { file, name: writer.name });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...runners.values()];
}

/**
 * Why an "event" entry does not hold, or [] when it does: the writer, or each function that runs the writer's
 * module const, must INSERT into the event table, itself or through a function it calls.
 * @param {ReturnType<typeof writesIn>} found
 * @param {{ file: string, writer: { name: string, decl?: ts.VariableDeclaration } }} write
 * @param {string} table
 * @returns {string[]}
 */
export function eventGaps(found, write, table) {
  const want = table.toLowerCase();
  const has = (file, name) => insertsInto(found, { file, name }, want);
  const { writer } = write;
  if (!writer.decl) {
    return has(write.file, writer.name) ? [] : [`${writer.name} has no INSERT into ${table}`];
  }
  const runners = runnersOf(found, writer.decl);
  if (runners.length === 0) return [`no function runs ${writer.name}`];
  return runners
    .filter((r) => !has(r.file, r.name))
    .map((r) => `${r.name} in ${r.file} runs ${writer.name} and has no INSERT into ${table}`);
}

const isRecord = (value) => value?.constructor === Object;
const isText = (value) => value?.constructor === String && value.trim() !== '';

function entryProblem(entry) {
  if (!isRecord(entry)) return 'must be { "event": "<table>" } or { "reason": "<one sentence>" }';
  const extra = Object.keys(entry).filter((k) => k !== 'event' && k !== 'reason');
  if (extra.length > 0) return `has the unknown key ${extra[0]}`;
  if ((entry.event === undefined) === (entry.reason === undefined)) return 'needs exactly one of "event" and "reason"';
  const field = entry.event === undefined ? 'reason' : 'event';
  return isText(entry[field]) ? undefined : `has an empty ${field}`;
}

/**
 * The problems of a store-updates list against the writes found: a write with no entry, an entry with no valid
 * shape, an "event" entry whose writer has no INSERT into its table, and an entry that matches no write.
 * @param {ReturnType<typeof writesIn>} found
 * @param {unknown} list the parsed docs/store-updates.json, checked here
 * @returns {{ file: string, line: number, text: string }[]}
 */
export function checkWrites(found, list) {
  if (!isRecord(list) || !Object.values(list).every(isRecord)) {
    throw new Error(`${LIST_PATH} must map each file to an object of entries, each keyed by its write`);
  }
  const problems = [];
  const matched = new Set();
  for (const w of found.writes) {
    const entry = list[w.file]?.[w.key];
    matched.add(`${w.file}\n${w.key}`);
    const bad = entry === undefined ? 'has no entry' : entryProblem(entry);
    if (bad) {
      problems.push({ file: w.file, line: w.line, text: `${w.key} ${bad}` });
    } else if (entry.event !== undefined) {
      for (const gap of eventGaps(found, w, entry.event)) {
        problems.push({ file: w.file, line: w.line, text: `${w.key}: the event table ${entry.event}: ${gap}` });
      }
    }
  }
  for (const [file, entries] of Object.entries(list)) {
    for (const key of Object.keys(entries)) {
      if (!matched.has(`${file}\n${key}`)) problems.push({ file, line: 0, text: `the entry ${key} matches no write` });
    }
  }
  return problems;
}

/** The parsed list, or undefined when the file does not exist. */
export function readList(root) {
  const path = resolve(root, LIST_PATH);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${LIST_PATH} is not valid JSON`, { cause: err });
  }
}

function printList(found, list) {
  const files = new Set();
  const counts = Object.fromEntries(VERBS.map((v) => [v, 0]));
  let listed = 0;
  let dynamic = 0;
  for (const w of found.writes) {
    const isListed = list[w.file]?.[w.key] !== undefined;
    console.log(`${w.file}:${w.line}  ${w.key}  ${isListed ? 'listed' : 'no entry'}`);
    files.add(w.file);
    counts[w.verb] += 1;
    if (isListed) listed += 1;
    if (w.table === DYNAMIC_TABLE) dynamic += 1;
  }
  const byVerb = VERBS.map((v) => `${counts[v]} ${v}`).join(', ');
  console.log(
    `${byVerb}: ${found.writes.length} writes in ${files.size} files, ${listed} listed, ${dynamic} with a dynamic table`,
  );
}

function run(root) {
  const found = writesIn(programFromConfig('tsconfig.json'), root);
  if (found.writes.length === 0) throw new Error('found no SQL write in src, so the scan is broken');
  const list = readList(root);
  if (process.argv.includes('--list')) return printList(found, list ?? {});
  if (list === undefined) {
    throw new Error(`${LIST_PATH} is missing. Fix: run with --list, then add each write under its file.`);
  }
  const problems = checkWrites(found, list);
  if (problems.length > 0) {
    console.error('\nWrites in src that the store-updates list does not hold:');
    for (const p of problems) console.error(`  ${p.file}${p.line > 0 ? `:${p.line}` : ''}  ${p.text}`);
    console.error(
      `\nFix: under its file in ${LIST_PATH}, give the write { "event": "<a table the writer, or a function it calls, INSERTs into>" } or { "reason": "<one sentence>" }. Delete an entry that matches no write. \`--list\` shows each write and its key.\n`,
    );
    process.exit(1);
  }
  console.log(`Every write in src has an event or a reason in ${LIST_PATH}. OK.`);
}

if (isMainModule(import.meta.url)) run(resolve('.'));
