import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

function isNothingValue(node: ESTree.Node): boolean {
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "Literal") return node.value === null;
  return node.type === "UnaryExpression" && node.operator === "void";
}

function isInert(statement: ESTree.Node): boolean {
  if (statement.type === "EmptyStatement") return true;
  return (
    statement.type === "ReturnStatement" &&
    (statement.argument === null || isNothingValue(statement.argument))
  );
}

function doesNothing(node: ESTree.Node): boolean {
  if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression") return false;
  const body = node.body;
  if (body === null) return false;
  if (body.type === "BlockStatement") return body.body.every(isInert);
  return isNothingValue(body);
}

function methodName(node: ESTree.CallExpression): string | undefined {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  return callee.property.type === "Identifier" ? callee.property.name : undefined;
}

function rejectionHandler(node: ESTree.CallExpression): ESTree.Node | undefined {
  const name = methodName(node);
  if (name === "catch") return node.arguments[0];
  if (name === "then") return node.arguments[1];
  return undefined;
}

/** Ban error handlers that run no statement, so a failure cannot vanish behind an empty block or a comment. */
export const noSwallowedErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow catch clauses with no statement and .catch or .then rejection handlers that do nothing, comments or not.",
    },
    messages: {
      emptyCatch:
        "This catch runs no statement, so the error vanishes. Handle it, log it with its cause, or rethrow it.",
      emptyHandler:
        "This rejection handler does nothing, so the rejection vanishes. Handle it, log it with its cause, or rethrow it. To wait until a promise settles either way, use Promise.allSettled.",
    },
  },
  createOnce(context) {
    return {
      CatchClause(node) {
        if (node.body.body.every((statement) => statement.type === "EmptyStatement")) {
          context.report({ node, messageId: "emptyCatch" });
        }
      },
      CallExpression(node) {
        const handler = rejectionHandler(node);
        if (handler !== undefined && doesNothing(handler)) {
          context.report({ node, messageId: "emptyHandler" });
        }
      },
    };
  },
});
