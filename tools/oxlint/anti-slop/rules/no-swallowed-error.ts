import { defineRule } from "@oxlint/plugins";
import type { ESTree, Scope, Variable } from "@oxlint/plugins";

const EFFECTS = new Set(["ThrowStatement", "ImportExpression"]);
const FUNCTIONS = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "ClassExpression",
  "ClassDeclaration",
]);
const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
  "ChainExpression",
]);
const FRESH_CONSTRUCTORS = new Set([
  "Error",
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "DOMException",
  "Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "Date",
  "RegExp",
  "URL",
  "URLSearchParams",
  "Boolean",
  "Number",
  "String",
  "ArrayBuffer",
  "SharedArrayBuffer",
]);
const TYPED_ARRAYS = new Set([
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
]);
const VALUE_CONSTRUCTORS = new Set([...FRESH_CONSTRUCTORS, ...TYPED_ARRAYS, "Object", "DataView"]);
const PASS_THROUGH = new Set(["catch", "finally"]);

type Fn = ESTree.ArrowFunctionExpression | ESTree.Function;
type ReturnReaches = "nobody" | "explicit" | "value" | "any";
type ScopeOf = (node: ESTree.Node) => Scope;
type Seen = ReadonlySet<Variable>;

interface Frame {
  readonly owner: ESTree.Node;
  readonly returns: ReturnReaches;
  readonly scopeOf: ScopeOf;
  readonly verdicts: Map<Fn, boolean>;
}

interface Resolution {
  readonly fns: readonly Fn[];
  readonly unknown: boolean;
}

interface LiteralObject {
  readonly node: ESTree.ObjectExpression;
  readonly scope: Scope;
  readonly seen: Seen;
}

interface Constant {
  readonly value: unknown;
}

interface Use {
  readonly child: ESTree.Node;
  readonly parent: ESTree.Node | null | undefined;
}

const UNKNOWN: Resolution = { fns: [], unknown: true };

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (WRAPPERS.has(current.type)) current = (current as ESTree.TSAsExpression).expression;
  return current;
}

function useOf(node: ESTree.Node): Use {
  let child = node;
  while (child.parent !== null && child.parent !== undefined && WRAPPERS.has(child.parent.type)) child = child.parent;
  return { child, parent: child.parent };
}

function isFunction(node: ESTree.Node): node is Fn {
  return (
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration"
  );
}

function children(node: ESTree.Node): ESTree.Node[] {
  const found: ESTree.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || value === null || typeof value !== "object") continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== null && typeof item === "object" && typeof item.type === "string") found.push(item);
    }
  }
  return found;
}

function lookup(scope: Scope | null, name: string): Variable | undefined {
  for (let current = scope; current !== null; current = current.upper) {
    const variable = current.set.get(name);
    if (variable !== undefined) return variable;
  }
  return undefined;
}

function isGlobal(name: string, scope: Scope): boolean {
  const variable = lookup(scope, name);
  return variable === undefined || variable.defs.length === 0;
}

function runtimeDefs(variable: Variable): Variable["defs"] {
  return variable.defs.filter((def) => def.node.type !== "TSDeclareFunction");
}

function stableVariable(name: string, scope: Scope, seen: Seen): Variable | undefined {
  const variable = lookup(scope, name);
  if (variable === undefined || seen.has(variable) || runtimeDefs(variable).length !== 1) return undefined;
  if (variable.references.some((reference) => reference.isWrite() && !reference.init)) return undefined;
  return variable;
}

function initOf(variable: Variable): ESTree.Node | undefined {
  const [def] = runtimeDefs(variable);
  if (def?.type !== "Variable" || def.node.type !== "VariableDeclarator" || def.node.init === null) return undefined;
  if (def.node.id.type !== "Identifier") return undefined;
  return unwrap(def.node.init);
}

function templateOf(template: ESTree.TemplateLiteral, scope: Scope, seen: Seen): Constant | undefined {
  let text = template.quasis[0]?.value.cooked;
  for (const [i, expression] of template.expressions.entries()) {
    const part = constantOf(expression, scope, seen);
    const next = template.quasis[i + 1]?.value.cooked;
    if (text === null || text === undefined || part === undefined || next === null || next === undefined) {
      return undefined;
    }
    text += String(part.value) + next;
  }
  return text === null || text === undefined ? undefined : { value: text };
}

function scopeAround(scope: Scope, node: ESTree.Node): Scope {
  let current = scope;
  for (;;) {
    const inner = current.childScopes.find((child) => child.block !== node && within(node, child.block));
    if (inner === undefined) return current;
    current = inner;
  }
}

function signed(operator: string, inner: Constant | undefined): Constant | undefined {
  if (typeof inner?.value === "number") return { value: operator === "-" ? -inner.value : inner.value };
  if (typeof inner?.value === "bigint" && operator === "-") return { value: -inner.value };
  return undefined;
}

function constantOf(node: ESTree.Node, scope: Scope, seen: Seen = new Set()): Constant | undefined {
  const value = unwrap(node);
  if (value.type === "Literal") return "regex" in value && value.regex !== undefined ? undefined : { value: value.value };
  if (value.type === "UnaryExpression" && value.operator === "void") return { value: undefined };
  if (value.type === "UnaryExpression" && (value.operator === "-" || value.operator === "+")) {
    return signed(value.operator, constantOf(value.argument, scope, seen));
  }
  if (value.type === "TemplateLiteral") return templateOf(value, scope, seen);
  if (value.type !== "Identifier") return undefined;
  if (value.name === "undefined" && isGlobal("undefined", scope)) return { value: undefined };
  const variable = stableVariable(value.name, scope, seen);
  const init = variable === undefined ? undefined : initOf(variable);
  if (variable === undefined || init === undefined) return undefined;
  return constantOf(init, scopeAround(variable.scope, init), new Set(seen).add(variable));
}

function staticName(node: ESTree.Node, scope: Scope): string | undefined {
  const constant = constantOf(node, scope);
  return constant === undefined ? undefined : String(constant.value);
}

function memberName(node: ESTree.Node, scope: Scope): string | undefined {
  const member = unwrap(node);
  if (member.type !== "MemberExpression") return undefined;
  if (!member.computed) return member.property.type === "Identifier" ? member.property.name : undefined;
  return staticName(member.property, scope);
}

function propertyValue(object: ESTree.ObjectExpression, name: string, scope: Scope): ESTree.Node | undefined {
  for (let i = object.properties.length - 1; i >= 0; i -= 1) {
    const property = object.properties[i];
    if (property.type !== "Property") return undefined;
    const plain = !property.computed && property.key.type === "Identifier";
    const key = plain ? (property.key as ESTree.IdentifierName).name : staticName(property.key, scope);
    if (key === undefined) return undefined;
    if (key === name) return property.kind === "init" ? property.value : undefined;
  }
  return undefined;
}

function writesThrough(member: ESTree.Node): boolean {
  const { child, parent: user } = useOf(member);
  if (user === null || user === undefined) return false;
  if (user.type === "AssignmentExpression" || user.type === "AssignmentPattern") return user.left === child;
  if (user.type === "ForOfStatement" || user.type === "ForInStatement") return user.left === child;
  if (user.type === "UnaryExpression") return user.operator === "delete";
  if (user.type === "Property") return user.parent?.type === "ObjectPattern";
  return user.type === "UpdateExpression" || user.type === "ArrayPattern" || user.type === "RestElement";
}

function exported(variable: Variable): boolean {
  return variable.defs.some((def) => def.node.parent?.parent?.type === "ExportNamedDeclaration");
}

function onlyRead(variable: Variable): boolean {
  if (exported(variable)) return false;
  return variable.references.every((reference) => {
    if (reference.init) return true;
    const { child, parent: member } = useOf(reference.identifier);
    if (member?.type !== "MemberExpression" || member.object !== child) return false;
    return !writesThrough(member);
  });
}

function usesThis(node: ESTree.Node): boolean {
  return node.type === "ThisExpression" || children(node).some(usesThis);
}

function methodUsesThis(object: ESTree.ObjectExpression): boolean {
  return object.properties.some(
    (property) => property.type === "Property" && property.value.type === "FunctionExpression" && usesThis(property.value),
  );
}

function literalObject(node: ESTree.Node, scope: Scope, seen: Seen): LiteralObject | undefined {
  const object = unwrap(node);
  if (object.type === "ObjectExpression") return methodUsesThis(object) ? undefined : { node: object, scope, seen };
  if (object.type !== "Identifier") return undefined;
  const variable = stableVariable(object.name, scope, seen);
  const init = variable === undefined ? undefined : initOf(variable);
  if (variable === undefined || init?.type !== "ObjectExpression" || !onlyRead(variable) || methodUsesThis(init)) {
    return undefined;
  }
  return { node: init, scope: scopeAround(variable.scope, init), seen: new Set(seen).add(variable) };
}

function merge(a: Resolution, b: Resolution): Resolution {
  return { fns: [...a.fns, ...b.fns], unknown: a.unknown || b.unknown };
}

function resolveName(name: string, scope: Scope, seen: Seen): Resolution {
  const variable = stableVariable(name, scope, seen);
  if (variable === undefined) return UNKNOWN;
  const [def] = runtimeDefs(variable);
  if (def.type === "FunctionName" && isFunction(def.node)) return { fns: [def.node], unknown: false };
  const init = initOf(variable);
  if (init === undefined) return UNKNOWN;
  return resolveFunctions(init, scopeAround(variable.scope, init), new Set(seen).add(variable));
}

function resolveMember(member: ESTree.MemberExpression, scope: Scope, seen: Seen): Resolution {
  const name = memberName(member, scope);
  const object = literalObject(member.object, scope, seen);
  if (name === undefined || object === undefined) return UNKNOWN;
  const value = propertyValue(object.node, name, object.scope);
  return value === undefined ? UNKNOWN : resolveFunctions(value, object.scope, object.seen);
}

function resolveFunctions(node: ESTree.Node, scope: Scope, seen: Seen = new Set()): Resolution {
  const value = unwrap(node);
  if (isFunction(value)) return { fns: [value], unknown: false };
  if (value.type === "ConditionalExpression") {
    return merge(resolveFunctions(value.consequent, scope, seen), resolveFunctions(value.alternate, scope, seen));
  }
  if (value.type === "LogicalExpression") {
    return merge(resolveFunctions(value.left, scope, seen), resolveFunctions(value.right, scope, seen));
  }
  if (value.type === "SequenceExpression") {
    const last = value.expressions.at(-1);
    return last === undefined ? UNKNOWN : resolveFunctions(last, scope, seen);
  }
  if (value.type === "Identifier") return resolveName(value.name, scope, seen);
  if (value.type === "MemberExpression") return resolveMember(value, scope, seen);
  return UNKNOWN;
}

function isUndefinedValue(node: ESTree.Node, scope: Scope): boolean {
  const constant = constantOf(node, scope);
  return constant !== undefined && constant.value === undefined;
}

function isNothingValue(node: ESTree.Node, scope: Scope): boolean {
  const constant = constantOf(node, scope);
  return constant !== undefined && (constant.value === undefined || constant.value === null);
}

function isResolveOfNothing(node: ESTree.CallExpression, scope: Scope): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== "MemberExpression" || memberName(callee, scope) !== "resolve") return false;
  const object = unwrap(callee.object);
  if (object.type !== "Identifier" || object.name !== "Promise" || !isGlobal("Promise", scope)) return false;
  return node.arguments.length === 0 || isNothingValue(node.arguments[0], scope);
}

function within(node: ESTree.Node, owner: ESTree.Node): boolean {
  return node.start >= owner.start && node.end <= owner.end;
}

function targets(node: ESTree.Node): ESTree.Node[] {
  const target = unwrap(node);
  if (target.type === "ObjectPattern") {
    return target.properties.flatMap((property) => targets(property.type === "RestElement" ? property : property.value));
  }
  if (target.type === "ArrayPattern") return target.elements.flatMap((element) => (element === null ? [] : targets(element)));
  if (target.type === "AssignmentPattern") return targets(target.left);
  if (target.type === "RestElement") return targets(target.argument);
  return [target];
}

function localVariable(name: string, at: ESTree.Node, frame: Frame): Variable | undefined {
  const variable = lookup(frame.scopeOf(at), name);
  return variable !== undefined && within(variable.scope.block, frame.owner) ? variable : undefined;
}

function allocates(node: ESTree.NewExpression, name: string, scope: Scope): boolean {
  const [source] = node.arguments;
  if (source === undefined) return true;
  const constant = constantOf(source, scope);
  if (name === "Object") return constant !== undefined;
  return source.type === "ArrayExpression" || typeof constant?.value === "number";
}

function isFresh(value: ESTree.Node, scopeOf: ScopeOf): boolean {
  if (value.type === "ObjectExpression" || value.type === "ArrayExpression") return true;
  if (value.type !== "NewExpression") return false;
  const scope = scopeOf(value);
  const name = constructed(value.callee, scope);
  if (name === undefined) return false;
  if (FRESH_CONSTRUCTORS.has(name)) return true;
  return (TYPED_ARRAYS.has(name) || name === "Object") && allocates(value, name, scope);
}

function outlives(target: ESTree.Node, frame: Frame): boolean {
  const node = unwrap(target);
  if (node.type === "Identifier") return localVariable(node.name, node, frame) === undefined;
  if (node.type !== "MemberExpression") return false;
  const receiver = unwrap(node.object);
  if (isFresh(receiver, frame.scopeOf)) return false;
  if (receiver.type !== "Identifier") return true;
  const variable = localVariable(receiver.name, receiver, frame);
  if (variable === undefined || runtimeDefs(variable).length !== 1) return true;
  const init = initOf(variable);
  const rewritten = variable.references.some((reference) => reference.isWrite() && !reference.init);
  return rewritten || init === undefined || !isFresh(init, frame.scopeOf);
}

function invokes(callee: ESTree.Node, args: readonly ESTree.Node[], frame: Frame): boolean {
  if (acts(callee, frame)) return true;
  const callees = resolveFunctions(callee, frame.scopeOf(callee));
  if (callees.unknown || !callees.fns.every((fn) => doesNothing(fn, frame))) return true;
  return args.some((arg) => acts(arg, frame));
}

function callActs(node: ESTree.CallExpression, frame: Frame): boolean {
  if (isResolveOfNothing(node, frame.scopeOf(node))) return node.arguments.some((arg) => acts(arg, frame));
  return invokes(node.callee, node.arguments, frame);
}

function constructed(callee: ESTree.Node, scope: Scope): string | undefined {
  const target = unwrap(callee);
  if (target.type === "Identifier") return isGlobal(target.name, scope) ? target.name : undefined;
  if (target.type !== "MemberExpression") return undefined;
  const object = unwrap(target.object);
  if (object.type !== "Identifier" || object.name !== "globalThis" || !isGlobal("globalThis", scope)) return undefined;
  return memberName(target, scope);
}

function newActs(node: ESTree.NewExpression, frame: Frame): boolean {
  const name = constructed(node.callee, frame.scopeOf(node));
  if (name === undefined || !VALUE_CONSTRUCTORS.has(name)) return true;
  return node.arguments.some((arg) => acts(arg, frame));
}

function disposes(node: ESTree.VariableDeclaration, frame: Frame): boolean {
  if (node.kind !== "using" && node.kind !== "await using") return false;
  if (node.parent?.type === "ForOfStatement" && node.parent.left === node) return true;
  return node.declarations.some((declarator) => {
    const init = declarator.init;
    return init !== null && !isNothingValue(init, frame.scopeOf(init));
  });
}

function declares(node: ESTree.VariableDeclaration, frame: Frame): boolean {
  return node.declarations.some((declarator) => targets(declarator.id).some((target) => outlives(target, frame)));
}

function loopWritesOut(node: ESTree.ForOfStatement | ESTree.ForInStatement, frame: Frame): boolean {
  if (node.left.type === "VariableDeclaration") return declares(node.left, frame);
  return targets(node.left).some((target) => outlives(target, frame));
}

function reaches(value: ESTree.Node | null, frame: Frame): boolean {
  if (frame.returns === "any") return true;
  if (frame.returns === "explicit") return value !== null;
  return frame.returns === "value" && value !== null && !isUndefinedValue(value, frame.scopeOf(value));
}

function classActs(node: ESTree.Class, frame: Frame): boolean {
  if (node.superClass !== null && acts(node.superClass, frame)) return true;
  return node.decorators.some((decorator) => invokes(decorator.expression, [], frame));
}

function acts(node: ESTree.Node, frame: Frame): boolean {
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") return classActs(node, frame);
  if (FUNCTIONS.has(node.type)) return false;
  if (EFFECTS.has(node.type)) return true;
  if (node.type === "CallExpression") return callActs(node, frame);
  if (node.type === "NewExpression") return newActs(node, frame);
  if (node.type === "TaggedTemplateExpression") return invokes(node.tag, node.quasi.expressions, frame);
  if ((node.type === "ForOfStatement" || node.type === "ForInStatement") && loopWritesOut(node, frame)) return true;
  if (node.type === "UnaryExpression" && node.operator === "delete" && outlives(node.argument, frame)) return true;
  if (node.type === "AssignmentExpression" && targets(node.left).some((t) => outlives(t, frame))) return true;
  if (node.type === "VariableDeclarator" && node.init !== null && targets(node.id).some((t) => outlives(t, frame))) {
    return true;
  }
  if (node.type === "VariableDeclaration" && disposes(node, frame)) return true;
  if (node.type === "UpdateExpression" && outlives(node.argument, frame)) return true;
  if (node.type === "ReturnStatement" && reaches(node.argument, frame)) return true;
  if (node.type === "YieldExpression" && (node.delegate || node.argument !== null)) return true;
  return children(node).some((child) => acts(child, frame));
}

function judge(fn: Fn, frame: Frame): boolean {
  if (fn.params.some((param) => acts(param, frame))) return false;
  if (fn.generator) return true;
  const body = fn.body;
  if (body === null || body === undefined) return false;
  if (body.type === "BlockStatement") return !acts(body, frame);
  return !reaches(body, frame) && !acts(body, frame);
}

function doesNothing(fn: Fn, frame: Frame): boolean {
  const known = frame.verdicts.get(fn);
  if (known !== undefined) return known;
  frame.verdicts.set(fn, false);
  const owner = within(fn, frame.owner) ? frame.owner : fn;
  const verdict = judge(fn, { ...frame, owner, returns: "nobody" });
  frame.verdicts.set(fn, verdict);
  return verdict;
}

function enclosingFunction(node: ESTree.Node): Fn | undefined {
  let current: ESTree.Node | null | undefined = node.parent;
  for (; current !== undefined && current !== null; current = current.parent) {
    if (isFunction(current)) return current;
  }
  return undefined;
}

function returnsValue(node: ESTree.Node, scopeOf: ScopeOf): boolean {
  if (FUNCTIONS.has(node.type)) return false;
  if (node.type === "ReturnStatement") {
    return node.argument !== null && !isUndefinedValue(node.argument, scopeOf(node.argument));
  }
  return children(node).some((child) => returnsValue(child, scopeOf));
}

function catchReturns(node: ESTree.CatchClause, scopeOf: ScopeOf): ReturnReaches {
  const fn = enclosingFunction(node);
  if (fn === undefined || fn.body === null || fn.body === undefined) return "nobody";
  return returnsValue(fn.body, scopeOf) ? "any" : "value";
}

function readsBinding(scope: Scope, name: string): boolean {
  const variable = scope.set.get(name);
  if (variable !== undefined && variable.references.some((reference) => reference.isRead())) return true;
  return scope.through.some((reference) => reference.identifier.name === name && reference.isRead());
}

function ignoresInput(fn: Fn, scopeOf: ScopeOf): boolean {
  const [first] = fn.params.filter((param) => param.type !== "Identifier" || param.name !== "this");
  const names = first === undefined ? [] : targets(first).flatMap((leaf) => (leaf.type === "Identifier" ? [leaf.name] : []));
  if (fn.type !== "ArrowFunctionExpression") names.push("arguments");
  const scope = scopeOf(fn);
  return !names.some((name) => readsBinding(scope, name));
}

function dropsValue(onValue: ESTree.Node, scope: Scope, scopeOf: ScopeOf): boolean {
  const callbacks = resolveFunctions(onValue, scope);
  return !callbacks.unknown && callbacks.fns.every((fn) => ignoresInput(fn, scopeOf));
}

function bindingIsRead(declarator: ESTree.VariableDeclarator, scope: Scope): boolean {
  if (declarator.id.type !== "Identifier") return true;
  if (declarator.parent?.parent?.type === "ExportNamedDeclaration") return true;
  const variable = lookup(scope, declarator.id.name);
  return variable === undefined || variable.references.some((reference) => reference.isRead());
}

function resultIsRead(node: ESTree.Node, scopeOf: ScopeOf): boolean {
  let current = node;
  for (let parent = current.parent; parent !== undefined && parent !== null; parent = current.parent) {
    if (parent.type === "LogicalExpression" && parent.left === current) return true;
    if (WRAPPERS.has(parent.type) || parent.type === "AwaitExpression" || parent.type === "LogicalExpression") {
      current = parent;
      continue;
    }
    if (parent.type === "ExpressionStatement") return false;
    if (parent.type === "UnaryExpression") return parent.operator !== "void";
    if (parent.type === "VariableDeclarator") return parent.init !== current || bindingIsRead(parent, scopeOf(parent));
    if (parent.type === "ConditionalExpression" && parent.test === current) return true;
    if (parent.type === "SequenceExpression" && parent.expressions.at(-1) !== current) return false;
    if (parent.type === "ConditionalExpression" || parent.type === "SequenceExpression") {
      current = parent;
      continue;
    }
    if (parent.type !== "MemberExpression" || parent.object !== current) return true;
    const { child: callee, parent: call } = useOf(parent);
    if (call === null || call === undefined || call.type !== "CallExpression" || call.callee !== callee) return true;
    const scope = scopeOf(call);
    const name = memberName(parent, scope);
    const onValue = name === "then" ? call.arguments[0] : undefined;
    if (onValue !== undefined && !isNothingValue(onValue, scope)) return !dropsValue(onValue, scope, scopeOf);
    if (!PASS_THROUGH.has(name ?? "") && name !== "then") return true;
    current = call;
  }
  return true;
}

function rejectionHandler(node: ESTree.CallExpression, scope: Scope): ESTree.Node | undefined {
  const name = memberName(node.callee, scope);
  const slot = name === "catch" ? 0 : name === "then" ? 1 : undefined;
  if (slot === undefined || node.arguments.slice(0, slot + 1).some((arg) => arg.type === "SpreadElement")) return undefined;
  const handler = node.arguments[slot];
  return handler === undefined ? undefined : unwrap(handler);
}

/** Ban error handlers that leave no trace, so a failure cannot vanish behind an empty block, a comment or a no-op. */
export const noSwallowedErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow catch clauses and .catch or .then rejection handlers that call nothing, throw nothing, change no outer state and give no value to code that reads it.",
    },
    messages: {
      emptyCatch:
        "This catch does nothing, so the error vanishes. Handle it, log it with its cause, or rethrow it.",
      emptyHandler:
        "This rejection handler does nothing, so the rejection vanishes. Handle it, log it with its cause, or rethrow it. To wait until a promise settles either way, use Promise.allSettled.",
    },
  },
  createOnce(context) {
    const scopeOf: ScopeOf = (node) => context.sourceCode.getScope(node);
    return {
      CatchClause(node) {
        const frame: Frame = { owner: node, returns: catchReturns(node, scopeOf), scopeOf, verdicts: new Map() };
        const bindingActs = node.param !== null && acts(node.param, frame);
        const handled = node.body.body.length > 0 && (bindingActs || acts(node.body, frame));
        if (!handled) context.report({ node, messageId: "emptyCatch" });
      },
      CallExpression(node) {
        const scope = scopeOf(node);
        const handler = rejectionHandler(node, scope);
        if (handler === undefined) return;
        const returns: ReturnReaches = resultIsRead(node, scopeOf) ? "explicit" : "nobody";
        const frame: Frame = { owner: handler, returns, scopeOf, verdicts: new Map() };
        const handlers = resolveFunctions(handler, scope).fns;
        const inert = (fn: Fn): boolean => fn.generator || judge(fn, { ...frame, owner: fn });
        if (handlers.some(inert)) context.report({ node, messageId: "emptyHandler" });
      },
    };
  },
});
