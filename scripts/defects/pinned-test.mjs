import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const PLAIN_FORM = "it('title', () => {...}) or test('title', () => {...})";
const OWN_CONTEXT = 'task: __replayTask, signal: __replaySignal';
const REGISTERS = ['it', 'test'];

export function typescriptIn(modules) {
  const at = join(modules, 'typescript');
  try {
    return createRequire(import.meta.url)(at);
  } catch (err) {
    throw new Error(`cannot load TypeScript from ${at}, which reads the pinned tests: ${err.message}`, { cause: err });
  }
}

function parser(ts) {
  const isTitle = (node, title) =>
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === title;
  const isInline = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  const takesContext = (fn) => {
    const [first] = fn.parameters;
    return !first || ts.isIdentifier(first.name) || ts.isObjectBindingPattern(first.name);
  };
  const isPlain = (call) =>
    ts.isIdentifier(call.expression) &&
    REGISTERS.includes(call.expression.text) &&
    call.arguments.length === 2 &&
    isInline(call.arguments[1]) &&
    takesContext(call.arguments[1]);
  const rootName = (node) => {
    if (ts.isIdentifier(node)) return node.text;
    const inner = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
    return inner ? rootName(inner) : null;
  };
  const registers = (node, title) =>
    ts.isCallExpression(node) &&
    node.arguments.length > 0 &&
    isTitle(node.arguments[0], title) &&
    REGISTERS.includes(rootName(node.expression));
  return { isPlain, registers };
}

function pinnedCall(ts, file, title) {
  const { isPlain, registers } = parser(ts);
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
  const problem = `has no test titled ${JSON.stringify(title)} written once as ${PLAIN_FORM}, with the function inline and its context, if it takes one, as a name or an object pattern; found ${found}`;
  return { source, call: null, problem };
}

export function pinnedTestProblem(ts, file, title) {
  return existsSync(file) ? pinnedCall(ts, file, title).problem : 'does not exist';
}

export function wrapPinnedTest(ts, file, title, wrap) {
  const { source, call, problem } = pinnedCall(ts, file, title);
  if (problem) throw new Error(`${file} ${problem}`);
  const fn = call.arguments[1];
  const async = fn.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
  const body = ts.isBlock(fn.body) ? fn.body.getText(source) : `(${fn.body.getText(source)})`;
  const { at, added, context } = contextOf(ts, source, fn);
  const start = fn.body.getStart(source);
  const text = source.text;
  const wrapped = wrap(context, `${async}() => ${body}`);
  return `${text.slice(0, at)}${added}${text.slice(at, start)}{ return ${wrapped}; }${text.slice(fn.body.end)}`;
}

function contextOf(ts, source, fn) {
  const [first] = fn.parameters;
  const own = `{ ${OWN_CONTEXT} }`;
  if (!first) return { at: fn.parameters.pos, added: own, context: own };
  if (ts.isIdentifier(first.name)) return { at: first.pos, added: '', context: first.name.text };
  const pattern = first.name;
  const added = pattern.elements.length > 0 ? ` ${OWN_CONTEXT},` : ` ${OWN_CONTEXT} `;
  return { at: pattern.getStart(source) + 1, added, context: own };
}
