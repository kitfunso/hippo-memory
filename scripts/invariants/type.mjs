import ts from 'typescript';
import { bindingOf, filesUnder, isSourceFile, lineOf, parseTs, printWhenRun, visit, withOrdinals } from './lib.mjs';

const ASSERT_NAME = /^assert[A-Z0-9_]/;

const isFunctionValue = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
const isUniqueSymbol = (type) => type && ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.UniqueKeyword;

const isAmbient = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient) !== 0;

function literalName(name) {
  const key = name && ts.isComputedPropertyName(name) ? name.expression : name;
  const literal = key && (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key));
  return literal || (key && ts.isIdentifier(key) && key === name) ? key.text : undefined;
}

function assertName(node) {
  if (ts.isFunctionDeclaration(node) && (node.body || isAmbient(node)) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.body) return literalName(node.name);
  const holdsFunction = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node);
  return holdsFunction && isFunctionValue(node.initializer) ? literalName(node.name) : undefined;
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
const WELL_KNOWN = new Set([
  'asyncDispose',
  'asyncIterator',
  'dispose',
  'hasInstance',
  'isConcatSpreadable',
  'iterator',
  'match',
  'matchAll',
  'metadata',
  'replace',
  'search',
  'species',
  'split',
  'toPrimitive',
  'toStringTag',
  'unscopables',
]);

function unwrapped(node) {
  let inner = node;
  while (WRAPPERS.has(inner.kind)) inner = inner.expression;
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

function memberKey(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const key = ts.isElementAccessExpression(node) ? unwrapped(node.argumentExpression) : undefined;
  return key && ts.isStringLiteralLike(key) ? key.text : undefined;
}

const GLOBAL_OBJECTS = new Set(['globalThis', 'global']);

function isGlobalReference(node, names) {
  if (!ts.isIdentifier(node) || !names.has(node.text) || isTypeName(node)) return false;
  const holder = node.parent;
  const named = (holder.name === node && !ts.isShorthandPropertyAssignment(holder)) || holder.propertyName === node;
  return !named && isGlobal(node);
}

const isGlobalObject = (node) => GLOBAL_OBJECTS.has(node.text) && isGlobalReference(node, GLOBAL_OBJECTS);

function isSymbolReference(node) {
  if (memberKey(node) === 'Symbol') return isGlobalObject(unwrapped(node.expression));
  return isGlobalReference(node, new Set(['Symbol']));
}

function isMemberRead(reference) {
  const outer = outermost(reference);
  const holder = outer.parent;
  if (!(ts.isPropertyAccessExpression(holder) || ts.isElementAccessExpression(holder))) return false;
  return holder.expression === outer && memberKey(holder) !== undefined;
}

const isConst = (node) => ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
const isMaker = (callee) =>
  isNamed(callee, 'Symbol') ||
  (ts.isPropertyAccessExpression(callee) && callee.name.text === 'for' && isNamed(callee.expression, 'Symbol'));

function symbolCall(node) {
  let value = node.initializer;
  while (value && ts.isParenthesizedExpression(value)) value = value.expression;
  return value && ts.isCallExpression(value) && isMaker(value.expression) ? value : undefined;
}

function symbolName(node) {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return undefined;
  const statement = isConst(node) && ts.isVariableStatement(node.parent.parent);
  const inferred = node.type === undefined && statement && symbolCall(node) !== undefined;
  return isUniqueSymbol(node.type) || inferred ? node.name.text : undefined;
}

function isWellKnown(reference) {
  const outer = outermost(reference);
  const holder = outer.parent;
  return ts.isPropertyAccessExpression(holder) && holder.expression === outer && WELL_KNOWN.has(holder.name.text);
}

function makesBrand(reference) {
  const holder = reference.parent;
  const made = ts.isPropertyAccessExpression(holder) && holder.expression === reference && holder.name.text === 'for';
  const callee = made ? holder : reference;
  let declaration = callee.parent;
  if (!ts.isCallExpression(declaration) || declaration.expression !== callee) return false;
  while (ts.isParenthesizedExpression(declaration.parent)) declaration = declaration.parent;
  return ts.isVariableDeclaration(declaration.parent) && symbolName(declaration.parent) !== undefined;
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
    if (isGlobalObject(node) && !isMemberRead(node)) {
      const why = `${node.text} is used in a form the type lister does not read, so a Symbol taken from it is not followed`;
      add('unsupported', 'Symbol', node, why, why);
    }
    if (!isSymbolReference(node) || isWellKnown(node) || makesBrand(node)) return;
    const why = `${node.getText(sf)} is used in a form the type lister does not read, so a brand it makes is not listed`;
    add('unsupported', 'Symbol', node, why, why);
  });
  return found;
}

export function list() {
  return withOrdinals(filesUnder('src', isSourceFile).flatMap(typesIn));
}

await printWhenRun(import.meta.url, list);
