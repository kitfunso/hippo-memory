import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';

const PLAIN_FORM = "it('title', () => {...}) or test('title', () => {...})";
const REGISTERS = ['it', 'test'];

const isTitle = (node, title) =>
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === title;
const isInline = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const isPlain = (call) =>
  ts.isIdentifier(call.expression) &&
  REGISTERS.includes(call.expression.text) &&
  call.arguments.length === 2 &&
  isInline(call.arguments[1]);

function rootName(node) {
  if (ts.isIdentifier(node)) return node.text;
  const inner = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  return inner ? rootName(inner) : null;
}

const registers = (node, title) =>
  ts.isCallExpression(node) &&
  node.arguments.length > 0 &&
  isTitle(node.arguments[0], title) &&
  REGISTERS.includes(rootName(node.expression));

function pinnedCall(file, title) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (node) => {
    if (registers(node, title)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (calls.length === 1 && isPlain(calls[0])) return { source, call: calls[0], problem: null };
  const found =
    calls.length === 0
      ? 'no test with that title'
      : calls.map((call) => call.getText(source).split('\n')[0]).join('; ');
  const problem = `has no test titled ${JSON.stringify(title)} written once as ${PLAIN_FORM}, with the function inline; found ${found}`;
  return { source, call: null, problem };
}

export function pinnedTestProblem(file, title) {
  return existsSync(file) ? pinnedCall(file, title).problem : 'does not exist';
}

export function wrapPinnedTest(file, title, wrap) {
  const { source, call, problem } = pinnedCall(file, title);
  if (problem) throw new Error(`${file} ${problem}`);
  const fn = call.arguments[1];
  const async = fn.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
  const body = ts.isBlock(fn.body) ? fn.body.getText(source) : `(${fn.body.getText(source)})`;
  const start = fn.body.getStart(source);
  return `${source.text.slice(0, start)}{ return ${wrap(`${async}() => ${body}`)}; }${source.text.slice(fn.body.end)}`;
}
