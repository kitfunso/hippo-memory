import { defineRule } from "@oxlint/plugins";
import type { ESTree, Scope, Variable } from "@oxlint/plugins";

const ACTIONS = new Set([
  "NewExpression",
  "ThrowStatement",
  "AwaitExpression",
  "YieldExpression",
  "ImportExpression",
  "TaggedTemplateExpression",
]);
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
]);

type Fn = ESTree.ArrowFunctionExpression | ESTree.Function;

type ReturnReaches = "nobody" | "value" | "any";

interface Frame {
  readonly owner: ESTree.Node;
  readonly returns: ReturnReaches;
  readonly scopeOf: (node: ESTree.Node) => Scope;
  readonly verdicts: Map<Fn, boolean>;
}

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (WRAPPERS.has(current.type)) current = (current as ESTree.TSAsExpression).expression;
  return current;
}

function isFunction(node: ESTree.Node): node is Fn {
  return (
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration"
  );
}

function staticName(node: ESTree.Node): string | undefined {
  const key = unwrap(node);
  if (key.type === "Literal") return typeof key.value === "string" ? key.value : undefined;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function memberName(node: ESTree.Node): string | undefined {
  const member = unwrap(node);
  if (member.type !== "MemberExpression") return undefined;
  if (!member.computed) return member.property.type === "Identifier" ? member.property.name : undefined;
  return staticName(member.property);
}

function isResolveOfNothing(node: ESTree.Node): boolean {
  if (node.type !== "CallExpression" || node.arguments.length > 1) return false;
  const callee = unwrap(node.callee);
  if (callee.type !== "MemberExpression" || memberName(callee) !== "resolve") return false;
  const object = unwrap(callee.object);
  if (object.type !== "Identifier" || object.name !== "Promise") return false;
  return node.arguments.length === 0 || isNothingValue(node.arguments[0]);
}

function isNothingValue(node: ESTree.Node): boolean {
  const value = unwrap(node);
  if (value.type === "Identifier") return value.name === "undefined";
  if (value.type === "Literal") return value.value === null;
  if (value.type === "UnaryExpression") return value.operator === "void";
  return isResolveOfNothing(value);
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

function boundFunction(name: string, scope: Scope, seen = new Set<Variable>()): Fn | undefined {
  const variable = lookup(scope, name);
  if (variable === undefined || seen.has(variable) || variable.defs.length !== 1) return undefined;
  if (variable.references.some((reference) => reference.isWrite() && !reference.init)) return undefined;
  seen.add(variable);
  const def = variable.defs[0];
  if (def.type === "FunctionName" && isFunction(def.node)) return def.node;
  if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || def.node.init === null) return undefined;
  const init = unwrap(def.node.init);
  if (init.type === "Identifier") return boundFunction(init.name, variable.scope, seen);
  return isFunction(init) ? init : undefined;
}

function within(node: ESTree.Node, owner: ESTree.Node): boolean {
  return node.start >= owner.start && node.end <= owner.end;
}

function outlives(target: ESTree.Node, frame: Frame): boolean {
  const node = unwrap(target);
  if (node.type !== "Identifier") return true;
  const variable = lookup(frame.scopeOf(node), node.name);
  return variable === undefined || !within(variable.scope.block, frame.owner);
}

function callActs(node: ESTree.CallExpression, frame: Frame): boolean {
  if (isResolveOfNothing(node)) return node.arguments.some((arg) => acts(arg, frame));
  const callee = unwrap(node.callee);
  if (callee.type !== "Identifier") return true;
  const fn = boundFunction(callee.name, frame.scopeOf(node));
  if (fn === undefined || !doesNothing(fn, frame)) return true;
  return node.arguments.some((arg) => acts(arg, frame));
}

function acts(node: ESTree.Node, frame: Frame): boolean {
  if (FUNCTIONS.has(node.type)) return false;
  if (ACTIONS.has(node.type)) return true;
  if (node.type === "CallExpression") return callActs(node, frame);
  if (node.type === "UnaryExpression" && node.operator === "delete") return true;
  if (node.type === "AssignmentExpression" && outlives(node.left, frame)) return true;
  if (node.type === "UpdateExpression" && outlives(node.argument, frame)) return true;
  if (node.type === "ReturnStatement" && returnReaches(node, frame.returns)) return true;
  return children(node).some((child) => acts(child, frame));
}

function returnReaches(node: ESTree.ReturnStatement, returns: ReturnReaches): boolean {
  if (returns === "any") return true;
  return returns === "value" && node.argument !== null && !isNothingValue(node.argument);
}

function doesNothing(fn: Fn, frame: Frame): boolean {
  const known = frame.verdicts.get(fn);
  if (known !== undefined) return known;
  frame.verdicts.set(fn, false);
  const body = fn.body;
  const verdict = body !== null && body !== undefined && !acts(body, { ...frame, owner: fn, returns: "nobody" });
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

function returnsValue(node: ESTree.Node): boolean {
  if (FUNCTIONS.has(node.type)) return false;
  if (node.type === "ReturnStatement") return node.argument !== null && !isNothingValue(node.argument);
  return children(node).some(returnsValue);
}

function catchReturns(node: ESTree.CatchClause): ReturnReaches {
  const fn = enclosingFunction(node);
  if (fn === undefined || fn.body === null || fn.body === undefined) return "nobody";
  return returnsValue(fn.body) ? "any" : "value";
}

function resultIsRead(node: ESTree.Node): boolean {
  let current = node;
  for (let parent = current.parent; parent !== undefined && parent !== null; parent = current.parent) {
    if (WRAPPERS.has(parent.type) || parent.type === "ChainExpression" || parent.type === "AwaitExpression") {
      current = parent;
      continue;
    }
    if (parent.type === "ExpressionStatement" || parent.type === "MemberExpression") return false;
    if (parent.type === "UnaryExpression") return parent.operator !== "void";
    if (parent.type === "SequenceExpression") return parent.expressions.at(-1) === current && resultIsRead(parent);
    return true;
  }
  return true;
}

function rejectionHandler(node: ESTree.CallExpression): ESTree.Node | undefined {
  const name = memberName(node.callee);
  const handler = name === "catch" ? node.arguments[0] : name === "then" ? node.arguments[1] : undefined;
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
    const scopeOf = (node: ESTree.Node): Scope => context.sourceCode.getScope(node);
    return {
      CatchClause(node) {
        const frame: Frame = { owner: node, returns: catchReturns(node), scopeOf, verdicts: new Map() };
        if (!acts(node.body, frame)) context.report({ node, messageId: "emptyCatch" });
      },
      CallExpression(node) {
        const handler = rejectionHandler(node);
        if (handler === undefined || resultIsRead(node)) return;
        const fn = handler.type === "Identifier" ? boundFunction(handler.name, scopeOf(node)) : handler;
        if (fn === undefined || !isFunction(fn)) return;
        if (doesNothing(fn, { owner: fn, returns: "nobody", scopeOf, verdicts: new Map() })) {
          context.report({ node, messageId: "emptyHandler" });
        }
      },
    };
  },
});
