const WORD = /[A-Za-z0-9_]/;
const CLOSERS = { "'": "'", '"': '"', '`': '`', '[': ']' };

function skipQuoted(sql, at) {
  const close = CLOSERS[sql[at]];
  for (let i = at + 1; i < sql.length; i++) {
    if (sql[i] !== close) continue;
    if (close !== ']' && sql[i + 1] === close) i++;
    else return i + 1;
  }
  return sql.length;
}

function skipTrivia(sql, at) {
  let i = at;
  for (;;) {
    if (/\s/.test(sql[i] ?? '')) i++;
    else if (sql.startsWith('--', i)) i = sql.indexOf('\n', i) === -1 ? sql.length : sql.indexOf('\n', i) + 1;
    else if (sql.startsWith('/*', i)) i = sql.indexOf('*/', i) === -1 ? sql.length : sql.indexOf('*/', i) + 2;
    else return i;
  }
}

function groupEnd(sql, open) {
  let depth = 0;
  for (let i = open; i < sql.length; i = skipTrivia(sql, i + 1)) {
    if (sql[i] in CLOSERS) i = skipQuoted(sql, i) - 1;
    else if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i;
  }
  return sql.length;
}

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
      found.push(
        sql
          .slice(open + 1, close)
          .trim()
          .split(/\s+/)
          .join(' '),
      );
      i = close + 1;
    } else i = end;
  }
  return found;
}
