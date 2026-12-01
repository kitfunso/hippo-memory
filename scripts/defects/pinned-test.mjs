import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';

const PLAIN_FORM = "it('title', () => {...}) or test('title', () => {...})";

const isTitle = (node, title) =>
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === title;
const isInline = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const isPlain = (call) =>
  ts.isIdentifier(call.expression) &&
  ['it', 'test'].includes(call.expression.text) &&
  call.arguments.length === 2 &&
  isInline(call.arguments[1]);

function callsTitled(file, title) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0 && isTitle(node.arguments[0], title)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls.map((call) => ({ plain: isPlain(call), text: call.getText(source).split('\n')[0] }));
}

export function pinnedTestProblem(file, title) {
  if (!existsSync(file)) return 'does not exist';
  const calls = callsTitled(file, title);
  if (calls.length === 1 && calls[0].plain) return null;
  const found = calls.length === 0 ? 'no call with that title' : calls.map((call) => call.text).join('; ');
  return `has no test titled ${JSON.stringify(title)} written once as ${PLAIN_FORM}, with the function inline; found ${found}`;
}
