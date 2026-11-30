import ts from 'typescript';
import { filesUnder, isSourceFile, lineOf, parseTs, printWhenRun, visit, withOrdinals } from './lib.mjs';

const ASSERT_NAME = /^assert[A-Z0-9_]/;

const isFunctionValue = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
const isUniqueSymbol = (type) => type && ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.UniqueKeyword;

function assertName(node) {
  if (ts.isFunctionDeclaration(node) && node.body && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.body && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node) && isFunctionValue(node.initializer) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  return undefined;
}

function hasBrandMember(type) {
  if (!ts.isIntersectionTypeNode(type)) return false;
  return type.types.some(
    (part) =>
      ts.isTypeLiteralNode(part) &&
      part.members.some((m) => m.name && (ts.isComputedPropertyName(m.name) || /brand/i.test(m.name.getText()))),
  );
}

function brandName(node) {
  if (ts.isTypeAliasDeclaration(node) && hasBrandMember(node.type)) return node.name.text;
  if (ts.isVariableDeclaration(node) && isUniqueSymbol(node.type) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function typesIn(file) {
  const sf = parseTs(file);
  const found = [];
  const add = (kind, name, node, text) =>
    found.push({ key: `type:${kind}:${file}:${name}`, source: 'type', where: `${file}:${lineOf(sf, node)}`, text });
  visit(sf, (node) => {
    const assert = assertName(node);
    if (assert && ASSERT_NAME.test(assert)) add('assert', assert, node, `${assert} throws on an input it refuses`);
    const brand = brandName(node);
    if (brand) add('brand', brand, node, `${brand} is a nominal type: no value of another type is assignable to it`);
  });
  return found;
}

export function list() {
  return withOrdinals(filesUnder('src', isSourceFile).flatMap(typesIn));
}

await printWhenRun(import.meta.url, list);
