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

function constKey(node, keys) {
  const inner = unwrapped(node);
  if (!ts.isIdentifier(inner) || !keys.has(inner.text)) return literalKey(inner);
  const declaration = bindingOf(inner)?.valueDeclaration;
  const constant = declaration && ts.isVariableDeclaration(declaration) && isConst(declaration);
  return constant && declaration.initializer ? literalKey(declaration.initializer) : undefined;
}

function sortName(node, keys) {
  const inner = unwrapped(node);
  if (ts.isPropertyAccessExpression(inner)) return SORTS.has(inner.name.text) ? inner.name.text : undefined;
  const key = ts.isElementAccessExpression(inner) ? constKey(inner.argumentExpression, keys) : undefined;
  return SORTS.has(key) ? key : undefined;
}

const NOTHING = { items: [] };

function constTuple(identifier, seen) {
  const declaration = bindingOf(identifier)?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !isConst(declaration)) return undefined;
  const value = declaration.initializer;
  const tuple = value && ts.isAsExpression(value) && ts.isConstTypeReference(value.type);
  return tuple && !seen.has(declaration) ? spreadItems(value.expression, new Set([...seen, declaration])) : undefined;
}

function spreadItems(node, seen = new Set()) {
  const inner = unwrapped(node);
  if (ts.isArrayLiteralExpression(inner)) return argumentList(inner.elements, seen);
  return ts.isIdentifier(inner) ? constTuple(inner, seen) : undefined;
}

function argumentList(nodes, seen = new Set()) {
  const items = [];
  for (const node of nodes) {
    if (!ts.isSpreadElement(node)) {
      items.push(node);
      continue;
    }
    const spread = spreadItems(node.expression, seen);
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

function declared(node, write, keys) {
  if (ts.isIdentifier(node.name)) {
    write(node.name, node.initializer);
    if (isConst(node) && SORTS.has(literalKey(node.initializer))) keys.add(node.name.text);
    return;
  }
  if (!ts.isObjectBindingPattern(node.name)) return;
  for (const element of node.name.elements) {
    const key = element.propertyName ?? element.name;
    if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && SORTS.has(key.text)) write(element.name, element);
  }
}

function collected(sf) {
  const found = { calls: [], named: [], keyed: [], bare: [], keys: new Set(), all: new Map() };
  const write = (name, value) => {
    if (!ts.isIdentifier(name)) return;
    if (!found.all.has(name.text)) found.all.set(name.text, []);
    found.all.get(name.text).push({ name, value });
  };
  visit(sf, (node) => {
    if (ts.isCallExpression(node)) found.calls.push(node);
    else if (ts.isPropertyAccessExpression(node) && SORTS.has(node.name.text)) found.named.push(node);
    else if (ts.isElementAccessExpression(node)) found.keyed.push(node);
    else if (ts.isIdentifier(node) && SORTS.has(node.text)) found.bare.push(node);
    else if (ts.isVariableDeclaration(node) && node.initializer) declared(node, write, found.keys);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      write(unwrapped(node.left), node.right);
    }
  });
  return found;
}

function namesSort(value, names, keys) {
  const inner = unwrapped(value);
  if (ts.isBindingElement(inner)) return true;
  if (ts.isIdentifier(inner)) return names.has(inner.text);
  if (ts.isPropertyAccessExpression(inner)) return SORTS.has(inner.name.text);
  if (ts.isElementAccessExpression(inner)) {
    const key = unwrapped(inner.argumentExpression);
    return ts.isIdentifier(key) ? keys.has(key.text) : SORTS.has(literalKey(key));
  }
  const bound = ts.isCallExpression(inner) && memberName(inner.expression) === 'bind';
  return bound && namesSort(unwrapped(inner.expression).expression, names, keys);
}

function aliasWrites(all, keys) {
  const names = new Set(SORTS);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, writes] of all) {
      if (names.has(name) || !writes.some(({ value }) => namesSort(value, names, keys))) continue;
      names.add(name);
      grew = true;
    }
  }
  return new Map([...all].filter(([name]) => names.has(name)));
}

function contextOf(sf) {
  const { calls, named, keyed, bare, keys, all } = collected(sf);
  const computed = keyed.filter((node) => sortName(node, keys) !== undefined);
  return { calls, named: [...named, ...computed], bare, keys, writes: aliasWrites(all, keys), used: new Set() };
}

function sortOf(node, ctx, seen = new Set()) {
  const inner = unwrapped(node);
  if (ts.isBindingElement(inner)) {
    return { method: (inner.propertyName ?? inner.name).text, bound: NOTHING, used: [inner] };
  }
  const method = sortName(inner, ctx.keys);
  if (method) return { method, bound: NOTHING, used: [inner] };
  if (ts.isIdentifier(inner)) return aliasOf(inner, ctx, seen);
  if (!ts.isCallExpression(inner) || memberName(inner.expression) !== 'bind') return undefined;
  const target = sortOf(unwrapped(inner.expression).expression, ctx, seen);
  if (target === undefined || target.unsupported) return target;
  return { ...target, bound: joined(target.bound, dropThis(argumentList(inner.arguments))) };
}

function aliasOf(identifier, ctx, seen) {
  const named = SORTS.has(identifier.text);
  const writes = ctx.writes.get(identifier.text) ?? [];
  if (writes.length === 0 && !named) return undefined;
  const binding = bindingOf(identifier);
  const mine =
    binding === undefined || seen.has(binding) ? [] : writes.filter(({ name }) => bindingOf(name) === binding);
  const inner = new Set([...seen, binding]);
  const found = mine.map(({ value }) => sortOf(value, ctx, inner));
  const sorts = found.filter((sort) => sort !== undefined);
  const used = [identifier, ...sorts.flatMap((sort) => sort.used)];
  if (found.length === 1 && sorts.length === 1) return { ...sorts[0], used };
  if (sorts.length === 0 && !named) return undefined;
  const why =
    sorts.length === 0
      ? 'has the name of a sort method, which the lister does not resolve'
      : 'may hold a sort, but is written more than once';
  return {
    method: sorts[0]?.method ?? identifier.text,
    bound: NOTHING,
    used,
    unsupported: `${identifier.text} ${why}`,
  };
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

function isWriteName(node) {
  let target = node;
  while (WRAPPERS.has(target.parent.kind)) target = target.parent;
  const holder = target.parent;
  return (
    ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.EqualsToken && holder.left === target
  );
}

function isReference(node) {
  const holder = node.parent;
  const named = holder.name === node && !ts.isShorthandPropertyAssignment(holder);
  if (named || holder.propertyName === node || holder.label === node) return false;
  if (ts.isQualifiedName(holder) || ts.isTypeReferenceNode(holder) || ts.isTypeQueryNode(holder)) return false;
  return !isWriteName(node);
}

function aliasReferences(sf, ctx) {
  const names = new Set([...ctx.writes.keys()].filter((name) => !SORTS.has(name)));
  const found = [...ctx.bare];
  if (names.size > 0) visit(sf, (node) => ts.isIdentifier(node) && names.has(node.text) && found.push(node));
  return found.filter((node) => isReference(node) && !ctx.used.has(node));
}

function leftovers(ctx, sf) {
  const rows = [];
  for (const node of aliasReferences(sf, ctx)) {
    const sort = aliasOf(node, ctx, new Set());
    if (sort === undefined) continue;
    sort.used.forEach((used) => ctx.used.add(used));
    const why =
      sort.unsupported ?? `${node.text} may hold a sort, and is used in a form the lister does not resolve to a call`;
    rows.push({ node, method: sort.method, why });
  }
  for (const node of ctx.named.filter((named) => !ctx.used.has(named))) {
    const method = sortName(node, ctx.keys);
    rows.push({
      node,
      method,
      why: `${node.getText(sf)} names ${method} in a form the lister does not resolve to a call`,
    });
  }
  return rows.sort((a, b) => a.node.pos - b.node.pos);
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
