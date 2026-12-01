import { CLOSERS, WORD, flatSql, groupEnd, skipQuoted, skipTrivia } from './sql-text.mjs';

const unquoted = (name) => (name[0] in CLOSERS ? name.slice(1, -1).replaceAll(name[0] + name[0], name[0]) : name);

export function namedChecks(sql) {
  const found = [];
  const recent = [];
  for (let i = skipTrivia(sql, 0); i < sql.length; i = skipTrivia(sql, i)) {
    let end = i;
    if (sql[i] in CLOSERS) end = skipQuoted(sql, i);
    else while (end < sql.length && WORD.test(sql[end])) end++;
    if (end === i) {
      recent.length = 0;
      i++;
      continue;
    }
    const word = sql.slice(i, end);
    const open = skipTrivia(sql, end);
    if (!(sql[i] in CLOSERS) && word.toUpperCase() === 'CHECK' && sql[open] === '(') {
      const close = groupEnd(sql, open);
      const named = recent.length === 2 && recent[0].toUpperCase() === 'CONSTRAINT';
      found.push({ expr: flatSql(sql.slice(open + 1, close)), name: named ? unquoted(recent[1]) : undefined });
      recent.length = 0;
      i = close + 1;
    } else {
      recent.push(word);
      if (recent.length > 2) recent.shift();
      i = end;
    }
  }
  return found;
}

export const checkExpressions = (sql) => namedChecks(sql).map((check) => check.expr);
