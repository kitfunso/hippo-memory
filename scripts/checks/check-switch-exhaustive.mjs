#!/usr/bin/env node
import { basename, resolve } from 'node:path';
import ts from 'typescript';
import { isMainModule } from '../lib/is-main-module.mjs';
import { programFromConfig } from './check-floating-promises.mjs';

const UNIT_FLAGS =
  ts.TypeFlags.StringLiteral |
  ts.TypeFlags.NumberLiteral |
  ts.TypeFlags.BigIntLiteral |
  ts.TypeFlags.BooleanLiteral |
  ts.TypeFlags.Null |
  ts.TypeFlags.Undefined;

const isUnitType = (type) => (type.flags & UNIT_FLAGS) !== 0 && !type.isUnion();

function unitMembers(type) {
  const parts = type.isUnion() ? type.types : [type];
  return parts.every(isUnitType) ? parts : undefined;
}

function typeKey(checker, type) {
  return checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
}

function typeLabel(checker, type) {
  const plain = type.isStringLiteral() && (type.flags & ts.TypeFlags.EnumLiteral) === 0;
  return plain ? type.value : typeKey(checker, type);
}

function closedMembers(switchNode, checker) {
  const type = checker.getTypeAtLocation(switchNode.expression);
  return type.isUnion() ? unitMembers(type) : undefined;
}

function coveredKeys(switchNode, checker) {
  const keys = new Set();
  for (const clause of switchNode.caseBlock.clauses) {
    if (!ts.isCaseClause(clause)) continue;
    const covered = unitMembers(checker.getTypeAtLocation(clause.expression));
    if (covered === undefined) return undefined;
    for (const member of covered) keys.add(typeKey(checker, member));
  }
  return keys;
}

/**
 * The names of the members of a closed-union discriminant that no case names; empty for any other switch.
 * @param {ts.SwitchStatement} switchNode
 * @param {ts.TypeChecker} checker
 * @returns {string[]}
 */
export function missedMembers(switchNode, checker) {
  const members = closedMembers(switchNode, checker);
  const covered = members === undefined ? undefined : coveredKeys(switchNode, checker);
  if (members === undefined || covered === undefined) return [];
  return members.filter((m) => !covered.has(typeKey(checker, m))).map((m) => typeLabel(checker, m));
}

function callsAssertNever(node) {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'assertNever') {
    return true;
  }
  return ts.forEachChild(node, callsAssertNever) === true;
}

/**
 * Every hit in the program's files under `srcDir`: a closed-union switch with a member no case names, or with a default that does not call assertNever.
 * @param {ts.Program} program
 * @param {string} srcDir
 * @returns {{ hits: { file: string, line: number, text: string }[], files: number, switches: number }}
 */
export function findSwitchHits(program, srcDir) {
  const root = resolve(srcDir).replace(/\\/g, '/');
  const checker = program.getTypeChecker();
  const hits = [];
  let files = 0;
  let switches = 0;
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || !sf.fileName.startsWith(`${root}/`)) continue;
    files += 1;
    const file = `${basename(root)}/${sf.fileName.slice(root.length + 1)}`;
    const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const visit = (node) => {
      if (ts.isSwitchStatement(node) && closedMembers(node, checker) !== undefined) {
        switches += 1;
        const expr = node.expression.getText(sf).replace(/\s+/g, ' ');
        for (const member of missedMembers(node, checker)) {
          hits.push({ file, line: lineOf(node), text: `${expr} has no case for '${member}'` });
        }
        const fallback = node.caseBlock.clauses.find(ts.isDefaultClause);
        if (fallback !== undefined && !callsAssertNever(fallback)) {
          hits.push({ file, line: lineOf(fallback), text: `${expr} has a default that does not call assertNever` });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { hits, files, switches };
}

if (isMainModule(import.meta.url)) {
  const flags = process.argv.slice(2);
  const unknown = flags.filter((flag) => flag !== '--report');
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(' ')}; the only flag is --report`);
  const { hits, files, switches } = findSwitchHits(programFromConfig('tsconfig.json'), 'src');
  if (files === 0 || switches === 0) {
    throw new Error(
      `read ${files} src files and ${switches} closed-union switches; a run that reads none proves nothing`,
    );
  }
  const lines = hits.map((h) => `${h.file}:${h.line} ${h.text}`);
  if (flags.includes('--report')) {
    for (const line of lines) console.log(line);
    console.log(`${hits.length} hits in ${switches} closed-union switches of ${files} files`);
  } else if (hits.length > 0) {
    for (const line of lines) console.error(line);
    console.error(
      `\n${hits.length} hits. Fix: add a case for each missed member, and end each default with assertNever(value) from src/base/util/assert-never.ts.`,
    );
    process.exit(1);
  } else {
    console.log(
      `Every one of ${switches} closed-union switches in src names each member and ends any default in assertNever. OK.`,
    );
  }
}
