export const WORD = /[A-Za-z0-9_]/;
export const CLOSERS = { "'": "'", '"': '"', '`': '`', '[': ']' };

export function skipQuoted(sql, at) {
  const close = CLOSERS[sql[at]];
  for (let i = at + 1; i < sql.length; i++) {
    if (sql[i] !== close) continue;
    if (close !== ']' && sql[i + 1] === close) i++;
    else return i + 1;
  }
  return sql.length;
}

export function skipTrivia(sql, at) {
  let i = at;
  for (;;) {
    if (/\s/.test(sql[i] ?? '')) i++;
    else if (sql.startsWith('--', i)) i = sql.indexOf('\n', i) === -1 ? sql.length : sql.indexOf('\n', i) + 1;
    else if (sql.startsWith('/*', i)) i = sql.indexOf('*/', i) === -1 ? sql.length : sql.indexOf('*/', i) + 2;
    else return i;
  }
}

export function groupEnd(sql, open) {
  let depth = 0;
  for (let i = open; i < sql.length; i = skipTrivia(sql, i + 1)) {
    if (sql[i] in CLOSERS) i = skipQuoted(sql, i) - 1;
    else if (sql[i] === '(') depth++;
    else if (sql[i] === ')' && --depth === 0) return i;
  }
  return sql.length;
}

export function flatSql(sql) {
  let flat = '';
  for (let i = 0; i < sql.length;) {
    const next = skipTrivia(sql, i);
    if (next > i) {
      if (flat !== '') flat += ' ';
      i = next;
    } else if (sql[i] in CLOSERS) {
      const end = skipQuoted(sql, i);
      flat += sql.slice(i, end);
      i = end;
    } else flat += sql[i++];
  }
  return flat.trimEnd();
}

export function indexOfWord(sql, word) {
  for (let i = skipTrivia(sql, 0); i < sql.length; i = skipTrivia(sql, i)) {
    if (sql[i] in CLOSERS) {
      i = skipQuoted(sql, i);
      continue;
    }
    let end = i;
    while (end < sql.length && WORD.test(sql[end])) end++;
    if (end > i && sql.slice(i, end).toUpperCase() === word) return i;
    i = Math.max(end, i + 1);
  }
  return -1;
}

export function triggerStatement(name, sql) {
  const flat = flatSql(sql);
  const begin = indexOfWord(flat, 'BEGIN');
  const header = flat.slice(flat.indexOf(name) + name.length, begin).trim();
  const body = flat
    .slice(begin + 'BEGIN'.length)
    .replace(/;?\s*END\s*;?$/, '')
    .trim();
  return `Trigger ${name} fires ${header}, and its body is: ${body}`;
}
