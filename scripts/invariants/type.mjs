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

const WRAPPERS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);

function unwrapped(node) {
  let inner = node;
  while (inner && WRAPPERS.has(inner.kind)) inner = inner.expression;
  return inner;
}

function outermost(node) {
  let outer = node;
  while (WRAPPERS.has(outer.parent.kind)) outer = outer.parent;
  return outer;
}

const isGlobal = (identifier) => (bindingOf(identifier)?.declarations ?? []).length === 0;
const isNamed = (node, name) => ts.isIdentifier(node) && node.text === name && isGlobal(node);

function isTypeName(node) {
  const holder = node.parent;
  return ts.isTypeReferenceNode(holder) || ts.isTypeQueryNode(holder) || ts.isQualifiedName(holder);
}

function isSymbolReference(node) {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === 'Symbol' && isNamed(unwrapped(node.expression), 'globalThis');
  }
  if (!ts.isIdentifier(node) || node.text !== 'Symbol' || isTypeName(node)) return false;
  const holder = node.parent;
  const named = (holder.name === node && !ts.isShorthandPropertyAssignment(holder)) || holder.propertyName === node;
  return !named && isGlobal(node);
}

const isSymbolName = (node) => isSymbolReference(unwrapped(node));
const isSymbolMaker = (node) => {
  const inner = unwrapped(node);
  const made = ts.isPropertyAccessExpression(inner) && inner.name.text === 'for';
  return isSymbolName(inner) || (made && isSymbolName(inner.expression));
};
const isSymbolCall = (node) => {
  const inner = unwrapped(node);
  return inner !== undefined && ts.isCallExpression(inner) && isSymbolMaker(inner.expression);
};
const isConst = (node) => ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;

function symbolName(node) {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return undefined;
  const inferred = node.type === undefined && isConst(node) && isSymbolCall(node.initializer);
  return isUniqueSymbol(node.type) || inferred ? node.name.text : undefined;
}

const isCallee = (node) =>
  ts.isCallExpression(outermost(node).parent) && outermost(node).parent.expression === outermost(node);

function readsSymbol(reference) {
  let node = outermost(reference);
  const holder = node.parent;
  if (ts.isPropertyAccessExpression(holder) && holder.expression === node) {
    if (holder.name.text !== 'for') return !isCallee(holder);
    node = outermost(holder);
  }
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.expression !== node) return false;
  const declaration = outermost(call).parent;
  return (
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    declaration.initializer === outermost(call)
  );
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
  const add = (kind, name, node, text, unsupported) => {
    const where = `${file}:${lineOf(sf, node)}`;
    found.push({
      key: `type:${kind}:${file}:${name}`,
      source: 'type',
      where,
      text,
      ...(unsupported && { unsupported }),
    });
  };
  visit(sf, (node) => {
    const assert = assertName(node);
    if (assert && ASSERT_NAME.test(assert)) add('assert', assert, node, `${assert} throws on an input it refuses`);
    const brand = brandName(node);
    if (brand) add('brand', brand, node, `${brand} is a nominal type: no value of another type is assignable to it`);
    if (!isSymbolReference(node) || readsSymbol(node)) return;
    const why = `${node.getText(sf)} is used in a form the type lister does not read, so a brand it makes is not listed`;
    add('unsupported', 'Symbol', node, why, why);
  });
  return found;
}

export function list() {
  return withOrdinals(filesUnder('src', isSourceFile).flatMap(typesIn));
}

await printWhenRun(import.meta.url, list);
