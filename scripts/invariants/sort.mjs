import ts from 'typescript';
import { bindingOf, filesUnder, isSourceFile, lineOf, moduleBindings, parseTs, printWhenRun, visit } from './lib.mjs';

const SORTS = new Set(['sort', 'toSorted']);
const COMPARATOR_CHARS = 100;

const isFunctionValue = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

function nameOfFunction(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  const holder = node.parent;
  if (!isFunctionValue(node) || !holder) return undefined;
  const holdsName = ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder);
  return holdsName && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
}

export function scopeNames(node) {
  const names = [];
  for (let up = node.parent; up; up = up.parent) {
    const name = nameOfFunction(up);
    if (name) names.unshift(name);
  }
  return names;
}

function scopeOf(node) {
  const names = scopeNames(node);
  return names.length === 0 ? '<module>' : names.join('>');
}

const isPropertyName = (node) => {
  const holder = node.parent;
  if (ts.isBindingElement(holder) && holder.propertyName === node) return true;
  const named = ts.isPropertyAccessExpression(holder) || ts.isPropertyAssignment(holder);
  return (named || ts.isMethodDeclaration(holder) || ts.isPropertyDeclaration(holder)) && holder.name === node;
};

const bindsThis = (node) => (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node);

function declaredOutside(identifier, argument, modules) {
  const binding = bindingOf(identifier);
  if (binding === undefined || modules.has(binding)) return false;
  return !(binding.declarations ?? []).every((d) => d.pos >= argument.pos && d.end <= argument.end);
}

const isArguments = (node) => node.text === 'arguments' && (bindingOf(node)?.declarations ?? []).length === 0;

function insideFunction(node) {
  for (let up = node.parent; up; up = up.parent) if (ts.isFunctionLike(up) && !ts.isArrowFunction(up)) return true;
  return false;
}

function localNames(argument) {
  if (!argument) return [];
  const modules = moduleBindings(argument.getSourceFile());
  const enclosed = insideFunction(argument);
  const used = new Set();
  const isLocal = (node, ownThis) =>
    declaredOutside(node, argument, modules) || (enclosed && !ownThis && isArguments(node));
  const walk = (node, ownThis) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && !isPropertyName(node) && isLocal(node, ownThis)) used.add(node.text);
    if (node.kind === ts.SyntaxKind.ThisKeyword && !ownThis) used.add('this');
    ts.forEachChild(node, (child) => walk(child, ownThis || bindsThis(node)));
  };
  walk(argument, false);
  return [...used].sort();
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
  while (WRAPPERS.has(inner.kind)) inner = inner.expression;
  return inner;
}

const literalKey = (node) => {
  const inner = unwrapped(node);
  return ts.isStringLiteralLike(inner) ? inner.text : undefined;
};

function memberName(node) {
  const inner = unwrapped(node);
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  return ts.isElementAccessExpression(inner) ? literalKey(inner.argumentExpression) : undefined;
}

const isConst = (declaration) => (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;

const NOTHING = { items: [] };

function spreadItems(node) {
  const inner = unwrapped(node);
  return ts.isArrayLiteralExpression(inner) ? argumentList(inner.elements) : undefined;
}

function argumentList(nodes) {
  const items = [];
  for (const node of nodes) {
    if (!ts.isSpreadElement(node)) {
      items.push(node);
      continue;
    }
    const spread = spreadItems(node.expression);
    if (spread === undefined) return { items, open: node };
    items.push(...spread.items);
    if (spread.open) return { items, open: spread.open };
  }
  return { items };
}

const dropThis = (list) => (list.items.length > 0 ? { items: list.items.slice(1), open: list.open } : list);

function appliedArguments(args) {
  const list = dropThis(argumentList(args));
  if (list.items.length === 0) return list;
  return spreadItems(list.items[0]) ?? { items: [], open: list.items[0] };
}

function firstOf(bound, called) {
  if (bound.items.length > 0) return { arg: bound.items[0] };
  if (bound.open) return { open: bound.open };
  if (called.items.length > 0) return { arg: called.items[0] };
  return called.open ? { open: called.open } : {};
}

const joined = (first, then) => (first.open ? first : { items: [...first.items, ...then.items], open: then.open });

function sortName(node) {
  const inner = unwrapped(node);
  if (ts.isPropertyAccessExpression(inner)) return SORTS.has(inner.name.text) ? inner.name.text : undefined;
  const key = ts.isElementAccessExpression(inner) ? literalKey(inner.argumentExpression) : undefined;
  return SORTS.has(key) ? key : undefined;
}

const NO_ALIASES = { aliases: new Map(), names: new Set() };

function aliasAt(identifier, ctx) {
  return ctx.names.has(identifier.text) ? ctx.aliases.get(bindingOf(identifier)) : undefined;
}

function sortOf(node, ctx) {
  const inner = unwrapped(node);
  const method = sortName(inner);
  if (method) return { method, bound: NOTHING, used: [inner] };
  if (ts.isIdentifier(inner)) {
    const alias = aliasAt(inner, ctx);
    return alias && { ...alias, used: [...alias.used, inner] };
  }
  if (!ts.isCallExpression(inner) || memberName(inner.expression) !== 'bind') return undefined;
  const target = sortOf(unwrapped(inner.expression).expression, ctx);
  return target && { ...target, bound: joined(target.bound, dropThis(argumentList(inner.arguments))) };
}

const isExported = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;

function aliasIn(node, exported) {
  if (!ts.isIdentifier(node.name) || !node.initializer || !isConst(node) || isExported(node)) return undefined;
  const inStatement = ts.isVariableStatement(node.parent.parent);
  return inStatement && !exported.has(node.name.text) ? sortOf(node.initializer, NO_ALIASES) : undefined;
}

const isMention = (node) =>
  ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && SORTS.has(node.text)) ||
  ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && sortName(node) !== undefined);

function contextOf(sf) {
  const ctx = { calls: [], mentions: [], aliases: new Map(), names: new Set(), used: new Set() };
  const declarations = [];
  const exported = new Set();
  visit(sf, (node) => {
    if (ts.isCallExpression(node)) ctx.calls.push(node);
    else if (ts.isVariableDeclaration(node)) declarations.push(node);
    else if (ts.isExportSpecifier(node)) exported.add((node.propertyName ?? node.name).text);
    if (isMention(node)) ctx.mentions.push(node);
  });
  for (const declaration of declarations) {
    const alias = aliasIn(declaration, exported);
    if (alias === undefined) continue;
    ctx.aliases.set(bindingOf(declaration.name), alias);
    ctx.names.add(declaration.name.text);
  }
  return ctx;
}

function sortCall(node, ctx) {
  const callee = unwrapped(node.expression);
  const direct = sortOf(callee, ctx);
  if (direct) return { ...direct, list: argumentList(node.arguments) };
  const via = memberName(callee);
  if (via !== 'call' && via !== 'apply') return undefined;
  const target = sortOf(callee.expression, ctx);
  if (target === undefined) return undefined;
  const list = via === 'call' ? dropThis(argumentList(node.arguments)) : appliedArguments(node.arguments);
  return { ...target, list };
}

function isReference(node) {
  const holder = node.parent;
  const named = holder.name === node && !ts.isShorthandPropertyAssignment(holder);
  if (named || holder.propertyName === node || holder.label === node) return false;
  return !ts.isQualifiedName(holder) && !ts.isTypeReferenceNode(holder) && !ts.isTypeQueryNode(holder);
}

function inType(node) {
  for (let up = node.parent; up; up = up.parent) if (ts.isTypeNode(up)) return true;
  return false;
}

function outermost(node) {
  let outer = node;
  while (WRAPPERS.has(outer.parent.kind)) outer = outer.parent;
  return outer;
}

const PATTERN_PARTS = new Set([
  ...WRAPPERS,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
]);

function isPattern(literal) {
  let target = literal;
  while (PATTERN_PARTS.has(target.parent.kind)) target = target.parent;
  const up = target.parent;
  const assigned = ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (assigned) return up.left === target;
  return (ts.isForInStatement(up) || ts.isForOfStatement(up)) && up.initializer === target;
}

const definesMember = (holder, key) =>
  holder.name === key &&
  !ts.isShorthandPropertyAssignment(holder) &&
  (ts.isClassElement(holder) ||
    ts.isTypeElement(holder) ||
    ts.isEnumMember(holder) ||
    (ts.isObjectLiteralElementLike(holder) && !isPattern(holder.parent)));

const DECLARED_BY = new Set([
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.PropertyAccessExpression,
]);
const LABELS = new Set([ts.SyntaxKind.LabeledStatement, ts.SyntaxKind.BreakStatement, ts.SyntaxKind.ContinueStatement]);

const isNamePart = (node) =>
  (DECLARED_BY.has(node.parent.kind) && node.parent.name === node) ||
  (LABELS.has(node.parent.kind) && node.parent.label === node);

function nameWhy(node, ctx) {
  const outer = outermost(node);
  const key = ts.isStringLiteralLike(node) && ts.isComputedPropertyName(outer.parent) ? outer.parent : outer;
  const holder = key.parent;
  const text = node.getText();
  const destructured = ts.isBindingElement(holder) || (ts.isObjectLiteralElementLike(holder) && isPattern(holder));
  if (destructured && (holder.name === key || holder.propertyName === key)) {
    return `${text} destructures ${node.text}, which the lister does not follow`;
  }
  if (definesMember(holder, key)) return undefined;
  if (ts.isStringLiteralLike(node)) {
    const keyed = ts.isElementAccessExpression(holder) && holder.argumentExpression === key;
    return keyed ? undefined : `${text} names ${node.text} in a value the lister does not follow`;
  }
  if (isNamePart(node) || aliasAt(node, ctx)) return undefined;
  return `${text} has the name of a sort method, which the lister does not resolve`;
}

function mentionRow(node, ctx) {
  if (ctx.used.has(node) || inType(node)) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
    const why = nameWhy(node, ctx);
    return why && { node, method: node.text, why };
  }
  const method = sortName(node);
  return { node, method, why: `${node.getText()} names ${method} in a form the lister does not resolve to a call` };
}

function aliasRows(sf, ctx) {
  const rows = [];
  if (ctx.names.size === 0) return rows;
  visit(sf, (node) => {
    if (!ts.isIdentifier(node) || ctx.used.has(node) || !isReference(node)) return;
    const alias = aliasAt(node, ctx);
    const why = `${node.text} holds a sort, and is used in a form the lister does not resolve to a call`;
    if (alias) rows.push({ node, method: alias.method, why });
  });
  return rows;
}

function leftovers(ctx, sf) {
  const mentions = ctx.mentions.map((node) => mentionRow(node, ctx)).filter((row) => row !== undefined);
  return [...aliasRows(sf, ctx), ...mentions].sort((a, b) => a.node.pos - b.node.pos);
}

const oneLine = (text) => text.split(/\s+/).join(' ').slice(0, COMPARATOR_CHARS);

function callRow(sf, file, { method, bound, list, unsupported }) {
  const { arg, open } = firstOf(bound, list);
  const shown = open ?? arg;
  const spread = open ? `the comparator comes from ${open.getText(sf)}, a spread whose items are not known` : undefined;
  return {
    text: `${method}(${shown ? oneLine(shown.getText(sf)) : '(default string order)'})`,
    file,
    argument: arg?.getText(sf),
    local: localNames(arg),
    unsupported: unsupported ?? spread,
  };
}

export function sortsIn(file) {
  return sortsInSource(parseTs(file), file);
}

export function sortsInSource(sf, file) {
  const ctx = contextOf(sf);
  const perScope = new Map();
  const found = [];
  const add = (node, row) => {
    const scope = scopeOf(node);
    const n = (perScope.get(scope) ?? 0) + 1;
    perScope.set(scope, n);
    found.push({ key: `sort:${file}:${scope}#${n}`, source: 'sort', where: `${file}:${lineOf(sf, node)}`, ...row });
  };
  for (const node of ctx.calls) {
    const call = sortCall(node, ctx);
    if (call === undefined) continue;
    call.used.forEach((used) => ctx.used.add(used));
    add(node, callRow(sf, file, call));
  }
  for (const { node, method, why } of leftovers(ctx, sf)) {
    const text = `${method}(not resolved: ${oneLine(node.getText(sf))})`;
    add(node, { text, file, argument: undefined, local: [], unsupported: why });
  }
  return found;
}

export function list() {
  return filesUnder('src', isSourceFile).flatMap(sortsIn);
}

await printWhenRun(import.meta.url, list);
