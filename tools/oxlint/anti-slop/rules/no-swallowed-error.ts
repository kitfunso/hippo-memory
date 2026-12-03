import { defineRule } from "@oxlint/plugins";
import type { ESTree, Scope } from "@oxlint/plugins";

const ACTIONS = new Set([
  "CallExpression",
  "NewExpression",
  "ThrowStatement",
  "AssignmentExpression",
  "UpdateExpression",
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

type Body = "catch" | "handler";

function unwrap(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSInstantiationExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function isNothingValue(node: ESTree.Node): boolean {
  const value = unwrap(node);
  if (value.type === "Identifier") return value.name === "undefined";
  if (value.type === "Literal") return value.value === null;
  return value.type === "UnaryExpression" && value.operator === "void";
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

function acts(node: ESTree.Node, body: Body): boolean {
  if (FUNCTIONS.has(node.type)) return false;
  if (ACTIONS.has(node.type)) return true;
  if (node.type === "UnaryExpression" && node.operator === "delete") return true;
  if (node.type === "ReturnStatement") {
    if (body === "catch") return true;
    if (node.argument !== null && !isNothingValue(node.argument)) return true;
  }
  if (body === "catch" && (node.type === "BreakStatement" || node.type === "ContinueStatement")) return true;
  return children(node).some((child) => acts(child, body));
}

function functionDoesNothing(fn: ESTree.Node): boolean {
  if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression" && fn.type !== "FunctionDeclaration") {
    return false;
  }
  const body = fn.body;
  if (body === null) return false;
  if (body.type === "BlockStatement") return !acts(body, "handler");
  return isNothingValue(body) && !acts(body, "handler");
}

function lookup(scope: Scope | null, name: string) {
  for (let current = scope; current !== null; current = current.upper) {
    const variable = current.set.get(name);
    if (variable !== undefined) return variable;
  }
  return undefined;
}

function boundFunction(name: string, scope: Scope): ESTree.Node | undefined {
  const variable = lookup(scope, name);
  if (variable === undefined || variable.defs.length !== 1) return undefined;
  if (variable.references.some((reference) => reference.isWrite() && !reference.init)) return undefined;
  const def = variable.defs[0];
  if (def.type === "FunctionName") return def.node;
  if (def.type === "Variable" && def.node.type === "VariableDeclarator" && def.node.init !== null) {
    return unwrap(def.node.init);
  }
  return undefined;
}

function methodName(node: ESTree.CallExpression): string | undefined {
  const callee = node.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const key = callee.property;
  if (!callee.computed) return key.type === "Identifier" ? key.name : undefined;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

function rejectionHandler(node: ESTree.CallExpression): ESTree.Node | undefined {
  const name = methodName(node);
  const handler = name === "catch" ? node.arguments[0] : name === "then" ? node.arguments[1] : undefined;
  return handler === undefined ? undefined : unwrap(handler);
}

/** Ban error handlers that do nothing, so a failure cannot vanish behind an empty block, a comment or a no-op. */
export const noSwallowedErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow catch clauses and .catch or .then rejection handlers that call, throw, assign and return nothing.",
    },
    messages: {
      emptyCatch:
        "This catch does nothing, so the error vanishes. Handle it, log it with its cause, or rethrow it.",
      emptyHandler:
        "This rejection handler does nothing, so the rejection vanishes. Handle it, log it with its cause, or rethrow it. To wait until a promise settles either way, use Promise.allSettled.",
    },
  },
  createOnce(context) {
    return {
      CatchClause(node) {
        if (!acts(node.body, "catch")) context.report({ node, messageId: "emptyCatch" });
      },
      CallExpression(node) {
        const handler = rejectionHandler(node);
        if (handler === undefined) return;
        const fn =
          handler.type === "Identifier" ? boundFunction(handler.name, context.sourceCode.getScope(node)) : handler;
        if (fn !== undefined && functionDoesNothing(fn)) context.report({ node, messageId: "emptyHandler" });
      },
    };
  },
});
