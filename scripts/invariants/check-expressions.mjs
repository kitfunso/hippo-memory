import { CLOSERS, WORD, flatSql, groupEnd, skipQuoted, skipTrivia } from './sql-text.mjs';

export function checkExpressions(sql) {
  const found = [];
  for (let i = skipTrivia(sql, 0); i < sql.length; i = skipTrivia(sql, i)) {
    if (sql[i] in CLOSERS) {
      i = skipQuoted(sql, i);
      continue;
    }
    let end = i;
    while (end < sql.length && WORD.test(sql[end])) end++;
    if (end === i) {
      i++;
      continue;
    }
    const open = skipTrivia(sql, end);
    if (sql.slice(i, end).toUpperCase() === 'CHECK' && sql[open] === '(') {
      const close = groupEnd(sql, open);
      found.push(flatSql(sql.slice(open + 1, close)));
      i = close + 1;
    } else i = end;
  }
  return found;
}
