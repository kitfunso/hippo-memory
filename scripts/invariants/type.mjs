import ts from 'typescript';
import { bindingOf, filesUnder, isSourceFile, lineOf, parseTs, printWhenRun, visit, withOrdinals } from './lib.mjs';

const ASSERT_NAME = /^assert[A-Z0-9_]/;

const isFunctionValue = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
const isUniqueSymbol = (type) => type && ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.UniqueKeyword;

const isAmbient = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient) !== 0;

function assertName(node) {
  if (ts.isFunctionDeclaration(node) && (node.body || isAmbient(node)) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.body && ts.isIdentifier(node.name)) return node.name.text;
  const holdsFunction = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node);
  if (holdsFunction && isFunctionValue(node.initializer) && ts.isIdentifier(node.name)) return node.name.text;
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

const isSymbolName = (node) => ts.isIdentifier(node) && node.text === 'Symbol' && bindingOf(node) === undefined;
const isSymbolMaker = (node) =>
  isSymbolName(node) ||
  (ts.isPropertyAccessExpression(node) && isSymbolName(node.expression) && node.name.text === 'for');
const isSymbolCall = (node) => node && ts.isCallExpression(node) && isSymbolMaker(node.expression);
const isConst = (node) => ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;

function symbolName(node) {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return undefined;
  const inferred = node.type === undefined && isConst(node) && isSymbolCall(node.initializer);
  return isUniqueSymbol(node.type) || inferred ? node.name.text : undefined;
}

const isStatic = (member) => (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0;
const hasPrivateMember = (node) =>
  node.members.some((member) => member.name && ts.isPrivateIdentifier(member.name) && !isStatic(member));

function brandName(node) {
  if (ts.isTypeAliasDeclaration(node) && hasBrandMember(node.type)) return node.name.text;
  if (ts.isClassDeclaration(node) && node.name && hasPrivateMember(node)) return node.name.text;
  return symbolName(node);
}

function typesIn(file) {
  return typesInSource(parseTs(file), file);
}

export function typesInSource(sf, file) {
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
