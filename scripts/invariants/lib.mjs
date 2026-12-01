import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const hash8 = (text) => createHash('sha1').update(text).digest('hex').slice(0, 8);

export function filesUnder(dir, keep) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (keep(entry.name)) out.push(path);
    }
  };
  walk(dir);
  return out.sort();
}

export const isSourceFile = (name) => /\.[cm]?ts$/.test(name) && !/\.d\.[cm]?ts$/.test(name);

const parsed = new Map();

export function parseTs(file) {
  if (!parsed.has(file)) {
    parsed.set(file, ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true));
  }
  return parsed.get(file);
}

const ONE_FILE = { noLib: true, noResolve: true, types: [] };
const checkers = new WeakMap();

function checkerOf(sf) {
  if (!checkers.has(sf)) {
    const host = ts.createCompilerHost(ONE_FILE);
    host.getSourceFile = () => sf;
    checkers.set(sf, ts.createProgram({ rootNames: [sf.fileName], options: ONE_FILE, host }).getTypeChecker());
  }
  return checkers.get(sf);
}

export function bindingOf(identifier) {
  const checker = checkerOf(identifier.getSourceFile());
  const holder = identifier.parent;
  const shorthand = holder && ts.isShorthandPropertyAssignment(holder) && holder.name === identifier;
  const symbol = shorthand
    ? checker.getShorthandAssignmentValueSymbol(holder)
    : checker.getSymbolAtLocation(identifier);
  return symbol && checker.getExportSymbolOfSymbol(symbol);
}

const modules = new WeakMap();

export function moduleBindings(sf) {
  if (!modules.has(sf)) {
    const checker = checkerOf(sf);
    const symbols = checker.getSymbolsInScope(sf, ts.SymbolFlags.Value | ts.SymbolFlags.Alias);
    modules.set(sf, new Set(symbols.map((symbol) => checker.getExportSymbolOfSymbol(symbol))));
  }
  return modules.get(sf);
}

export const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

export function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

export function withOrdinals(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const n = (seen.get(row.key) ?? 0) + 1;
    seen.set(row.key, n);
    return n === 1 ? row : { ...row, key: `${row.key}#${n}` };
  });
}

export async function printWhenRun(moduleUrl, list) {
  if (process.argv[1] === undefined || pathToFileURL(process.argv[1]).href !== moduleUrl) return;
  for (const row of await list()) console.log(row.key);
}
