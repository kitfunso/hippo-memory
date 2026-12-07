#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { isMainModule } from '../lib/is-main-module.mjs';
import { memoryIdFinder, memoryIdTypeIn } from '../lib/memory-id-brand.mjs';
import { entryFiles } from '../lib/published-entries.mjs';

const DIST = 'dist';
const BRAND_FILE = 'base/memory/memory-id.d.ts';
const TYPE_SYMBOLS = ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum;
const VALUE_SYMBOLS = ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum;
const NAMESPACE_SYMBOLS = ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule;

/**
 * Every export of the entry files whose type holds MemoryId at any depth, a parameter included, since a package
 * user could not make one.
 * @param {ts.Program} program
 * @param {string[]} entries absolute paths of the entry declaration files
 * @param {string} brandFile absolute path of the declaration file that exports MemoryId
 * @returns {{ entry: string, name: string, path: string }[]}
 */
export function findPublicBrands(program, entries, brandFile) {
  const checker = program.getTypeChecker();
  const holds = memoryIdFinder(program, memoryIdTypeIn(program, brandFile));
  const hits = [];
  for (const entry of entries) {
    const sf = program.getSourceFile(entry);
    const module = sf && checker.getSymbolAtLocation(sf);
    if (!module) throw new Error(`${entry} is not a module the program can read`);
    const seen = new Set();
    const visit = (symbol, name) => {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      if (seen.has(target)) return;
      seen.add(target);
      const types = [];
      if (target.flags & TYPE_SYMBOLS) types.push(checker.getDeclaredTypeOfSymbol(target));
      if (target.flags & VALUE_SYMBOLS) types.push(checker.getTypeOfSymbol(target));
      for (const type of types) {
        const path = holds(type);
        if (path !== undefined) hits.push({ entry, name, path });
      }
      if (target.flags & NAMESPACE_SYMBOLS) {
        for (const inner of checker.getExportsOfModule(target)) visit(inner, `${name}.${inner.name}`);
      }
    };
    for (const symbol of checker.getExportsOfModule(module)) visit(symbol, symbol.name);
  }
  return hits.sort((a, b) => a.entry.localeCompare(b.entry) || a.name.localeCompare(b.name));
}

/** A program over the given files that reads tsconfig.json for its options. */
function programOver(files) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    'tsconfig.json',
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!parsed) throw new Error('cannot read tsconfig.json');
  return ts.createProgram(files, parsed.options);
}

if (isMainModule(import.meta.url)) {
  if (!existsSync(DIST)) {
    console.error(`check-public-brands: ${DIST} does not exist; run npm run build first`);
    process.exit(2);
  }
  const entries = entryFiles(DIST).map((f) => resolve(DIST, f).replace(/\\/g, '/'));
  const brandFile = resolve(DIST, BRAND_FILE).replace(/\\/g, '/');
  const missing = [...entries, brandFile].filter((f) => !existsSync(f));
  if (missing.length > 0) {
    console.error(`check-public-brands: ${missing.join(', ')} does not exist; run npm run build first`);
    process.exit(2);
  }
  const hits = findPublicBrands(programOver([...entries, brandFile]), entries, brandFile);
  if (hits.length > 0) {
    console.error('\nExports of a published entry whose type holds MemoryId:');
    for (const h of hits) {
      const entry = relative('.', h.entry).replace(/\\/g, '/');
      console.error(`  ${entry}: ${h.name}  (MemoryId at ${h.path || 'the type itself'})`);
    }
    console.error('\nFix: keep the exported type as string and parse the id inside, with parseMemoryId.\n');
    process.exit(1);
  }
  console.log(`No export of the ${entries.length} published entries holds MemoryId. OK.`);
}
