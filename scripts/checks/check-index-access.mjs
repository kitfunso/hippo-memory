#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import ts from 'typescript';
import { isMainModule } from '../lib/is-main-module.mjs';
import { programFromConfig } from './check-floating-promises.mjs';

const BASELINE = '.index-access-baseline.json';
const STRICT_INDEX_OPTIONS = { noUncheckedIndexedAccess: true, noEmit: true };
const FIX =
  'Fix: handle the undefined an index read can give (a check, `.at()`, or a default), and do not add `!` to an element read.';

const relativeKey = (root, fileName) => relative(root, fileName).split(sep).join('/');

const withoutParens = (node) => (ts.isParenthesizedExpression(node) ? withoutParens(node.expression) : node);

export function nonNullElementReads(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isNonNullExpression(node) && ts.isElementAccessExpression(withoutParens(node.expression))) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const byFile = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

export function countIndexAccess(program, root) {
  const hits = new Map();
  const faults = [];
  const add = (fileName) => {
    const key = relativeKey(root, fileName);
    hits.set(key, (hits.get(key) ?? 0) + 1);
  };
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    if (diagnostic.file) add(diagnostic.file.fileName);
    else {
      faults.push(
        `tsc gave a diagnostic with no file: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
      );
    }
  }
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile || !relativeKey(root, sourceFile.fileName).startsWith('src/')) continue;
    nonNullElementReads(sourceFile).forEach(() => add(sourceFile.fileName));
  }
  return { counts: Object.fromEntries([...hits].sort(byFile)), faults };
}

const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

if (isMainModule(import.meta.url)) {
  const { counts, faults } = countIndexAccess(programFromConfig('tsconfig.json', STRICT_INDEX_OPTIONS), process.cwd());
  if (faults.length > 0) {
    for (const fault of faults) console.error(fault);
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const rose = Object.entries(counts).filter(([file, n]) => n > (baseline[file] ?? 0));
  const lines = rose.map(([file, n]) => `${file}: ${baseline[file] ?? 0} -> ${n}`);
  if (process.argv.includes('--update')) {
    if (rose.length > 0) {
      console.error(`refusing to raise a number:\n${lines.join('\n')}`);
      process.exit(1);
    }
    writeFileSync(BASELINE, `${JSON.stringify(counts, null, 2)}\n`);
    console.log(`Wrote ${BASELINE}: ${sum(counts)} reads over ${Object.keys(counts).length} files.`);
  } else if (rose.length > 0) {
    console.error(`${lines.join('\n')}\n${FIX}`);
    process.exit(1);
  } else {
    const fell = Object.keys(baseline).filter((file) => (counts[file] ?? 0) < baseline[file]);
    if (fell.length > 0) {
      console.log(
        `${fell.length} files fell below the baseline; run \`node scripts/checks/check-index-access.mjs --update\` to lock that in.`,
      );
    }
    console.log(`Index access ratchet OK: ${sum(counts)} reads, none above ${BASELINE}.`);
  }
}
