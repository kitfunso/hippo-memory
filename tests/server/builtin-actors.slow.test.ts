import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import ts from 'typescript';
import { programFromConfig } from '../../scripts/checks/check-floating-promises.mjs';
import { isReservedActor } from '../../src/server.js';

interface Site {
  file: string;
  line: number;
  text: string;
  isHead: boolean;
}

const ACTOR_NAME = /^(actor|subject)$/i;
const ACTOR_VARIABLE = /(^(actor|subject)$)|(ACTOR|SUBJECT|Actor|Subject)$/;
const MAX_UNRESOLVED_CALLS = 5;
const FLOOR = [
  'cli:assemble',
  'connector:slack:replay',
  'localhost:cli',
  'system',
  'post-compact',
  'api_key:',
  'dashboard',
  'sleep-batch',
  'quality-repair',
  'buildDag',
  'buildEntityProfiles',
];

interface Walked {
  sites: Site[];
  unresolved: string[];
}

function walk(program: ts.Program): Walked {
  const checker = program.getTypeChecker();
  const srcRoot = `${resolve('src').replace(/\\/g, '/')}/`;
  const sites: Site[] = [];
  const unresolved: string[] = [];

  function sameFileStrings(expr: ts.Expression): string[] {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
    if (!ts.isIdentifier(expr)) return [];
    const declarations = checker.getSymbolAtLocation(expr)?.declarations ?? [];
    return declarations.flatMap((d) => {
      const initializer = ts.isVariableDeclaration(d) ? d.initializer : undefined;
      const isConst = (d.parent.flags & ts.NodeFlags.Const) !== 0;
      const isLiteral =
        initializer !== undefined &&
        (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer));
      return isConst && isLiteral && d.getSourceFile() === expr.getSourceFile() ? [initializer.text] : [];
    });
  }

  function templateTexts(expr: ts.TemplateExpression): { text: string; isHead: boolean }[] {
    let texts = [expr.head.text];
    for (const span of expr.templateSpans) {
      const parts = sameFileStrings(span.expression);
      if (parts.length === 0) return texts.map((text) => ({ text, isHead: true }));
      texts = texts.flatMap((text) => parts.map((part) => `${text}${part}${span.literal.text}`));
    }
    return texts.map((text) => ({ text, isHead: false }));
  }

  function literals(expr: ts.Expression | undefined, seen: Set<ts.Symbol>): { text: string; isHead: boolean }[] {
    if (expr === undefined) return [];
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return [{ text: expr.text, isHead: false }];
    }
    if (ts.isTemplateExpression(expr)) return templateTexts(expr);
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isNonNullExpression(expr)
    ) {
      return literals(expr.expression, seen);
    }
    if (ts.isConditionalExpression(expr)) {
      return [...literals(expr.whenTrue, seen), ...literals(expr.whenFalse, seen)];
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return [...literals(expr.left, seen), ...literals(expr.right, seen)];
    }
    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
      let symbol = checker.getSymbolAtLocation(expr);
      if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
        symbol = checker.getAliasedSymbol(symbol);
      }
      if (symbol === undefined || seen.has(symbol)) return [];
      seen.add(symbol);
      const out: { text: string; isHead: boolean }[] = [];
      for (const d of symbol.declarations ?? []) {
        if (ts.isVariableDeclaration(d) && d.initializer !== undefined && (d.parent.flags & ts.NodeFlags.Const) !== 0) {
          out.push(...literals(d.initializer, seen));
        }
        if ((ts.isParameter(d) || ts.isBindingElement(d)) && d.initializer !== undefined) {
          out.push(...literals(d.initializer, seen));
        }
        if (ts.isPropertyAssignment(d)) out.push(...literals(d.initializer, seen));
      }
      return out;
    }
    return [];
  }

  function record(node: ts.Node, expr: ts.Expression | undefined): void {
    const sf = node.getSourceFile();
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const file = sf.fileName.slice(srcRoot.length - 4);
    for (const lit of literals(expr, new Set())) sites.push({ file, line, ...lit });
  }

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || !sf.fileName.startsWith(srcRoot)) continue;
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAssignment(n) && ACTOR_NAME.test(n.name.getText(sf))) {
        record(n, n.initializer);
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) &&
        ACTOR_NAME.test(n.left.name.text)
      ) {
        record(n, n.right);
      }
      if (ts.isShorthandPropertyAssignment(n) && ACTOR_NAME.test(n.name.text)) {
        const symbol = checker.getShorthandAssignmentValueSymbol(n);
        for (const d of symbol?.declarations ?? []) {
          if (
            (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) &&
            d.initializer !== undefined
          ) {
            record(n, d.initializer);
          }
        }
      }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ACTOR_VARIABLE.test(n.name.text)) {
        record(n, n.initializer);
      }
      if (
        (ts.isParameter(n) || ts.isBindingElement(n)) &&
        n.initializer !== undefined &&
        ts.isIdentifier(n.name) &&
        ACTOR_NAME.test(n.name.text)
      ) {
        record(n, n.initializer);
      }
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const args = n.arguments ?? [];
        const signature = checker.getResolvedSignature(n);
        const params = signature?.getParameters() ?? [];
        args.forEach((arg, i) => {
          const param = params[Math.min(i, params.length - 1)];
          if (param !== undefined && ACTOR_NAME.test(param.getName())) record(arg, arg);
        });
        if (ts.isCallExpression(n) && n.expression.getText(sf).endsWith('adminActor')) {
          for (const arg of args) record(arg, arg);
        }
        const isImport = ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (ts.isCallExpression(n) && args.length > 0 && !isImport && signature?.declaration === undefined) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          unresolved.push(`${sf.fileName.slice(srcRoot.length - 4)}:${line}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sites, unresolved };
}

describe('built-in actor names stay reserved', () => {
  const { sites, unresolved } = walk(programFromConfig('tsconfig.json'));

  it('finds every writer the floor names, so an empty walk cannot pass', () => {
    const names = new Set(sites.map((s) => s.text));
    expect(FLOOR.filter((name) => !names.has(name))).toEqual([]);
  });

  it('resolves nearly every call it reads positional arguments from', () => {
    console.info(`calls with no resolved signature: ${unresolved.length}`);
    expect(unresolved.length).toBeLessThanOrEqual(MAX_UNRESOLVED_CALLS);
  });

  it('reserves every actor name that src writes into an audit row', () => {
    const open = sites
      .filter((s) => s.text.length > 0 && !isReservedActor(s.isHead ? `${s.text}x` : s.text))
      .map((s) => `${s.file}:${s.line} ${s.text}`);
    expect([...new Set(open)]).toEqual([]);
  });
});
