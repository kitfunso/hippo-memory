import { readFileSync } from 'node:fs';
import ts from 'typescript';

function positionOf(sourceFile, line, column) {
  const starts = sourceFile.getLineStarts();
  return line >= 1 && line <= starts.length ? starts[line - 1] + column - 1 : -1;
}

function innermostFunction(sourceFile, position) {
  let found = null;
  const visit = (node) => {
    if (position < node.getStart(sourceFile) || position >= node.getEnd()) return;
    if (ts.isFunctionLike(node)) found = node;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

const isFunction = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

export function testBody(file, location) {
  if (!location) return null;
  const sourceFile = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const at = positionOf(sourceFile, location.line, location.column);
  let body = null;
  const visit = (node) => {
    if (body) return;
    if (ts.isCallExpression(node) && node.getStart(sourceFile) === at) body = node.arguments.find(isFunction) ?? null;
    if (!body) ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return body ? { sourceFile, body } : null;
}

export function raisedIn(found, frames, owner) {
  return (frames ?? []).some(
    (frame) =>
      String(frame.file).replaceAll('\\', '/').endsWith(`/${owner}`) &&
      innermostFunction(found.sourceFile, positionOf(found.sourceFile, frame.line, frame.column)) === found.body,
  );
}
