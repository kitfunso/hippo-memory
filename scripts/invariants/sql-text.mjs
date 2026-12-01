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

export function topLevelParts(sql) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < sql.length;) {
    const next = skipTrivia(sql, i);
    if (next > i) i = next;
    else if (sql[i] in CLOSERS) i = skipQuoted(sql, i);
    else {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      else if (sql[i] === ',' && depth === 0) {
        parts.push(sql.slice(start, i));
        start = i + 1;
      }
      i++;
    }
  }
  return [...parts, sql.slice(start)].map(flatSql);
}

export function firstOpen(sql) {
  let i = skipTrivia(sql, 0);
  while (i < sql.length && sql[i] !== '(') i = skipTrivia(sql, sql[i] in CLOSERS ? skipQuoted(sql, i) : i + 1);
  return i;
}

export function tokensOf(sql) {
  const found = [];
  for (let i = 0; i < sql.length;) {
    if (sql[i] === ' ') {
      i++;
      continue;
    }
    const start = i;
    if (sql[i] in CLOSERS) i = skipQuoted(sql, i);
    else if (WORD.test(sql[i])) while (i < sql.length && WORD.test(sql[i])) i++;
    else i++;
    found.push({ text: sql.slice(start, i), upper: sql.slice(start, i).toUpperCase(), start, end: i });
  }
  return found;
}

function afterName(tokens, at) {
  let i = at + 1;
  while (tokens[i]?.text === '.') i += 2;
  return i;
}

function headerOf(tokens) {
  let i = tokens.findIndex((token) => token.upper === 'TRIGGER') + 1;
  if (tokens[i]?.upper === 'IF') i += 3;
  const nameEnd = afterName(tokens, i);
  let depth = 0;
  let seenOn = false;
  for (i = nameEnd; i < tokens.length; i++) {
    const { text, upper } = tokens[i];
    if (upper === 'OF' && tokens[i - 1].upper === 'UPDATE') {
      i++;
      while (tokens[i + 1]?.text === ',') i += 2;
    } else if (upper === 'ON' && depth === 0 && !seenOn) {
      seenOn = true;
      i = afterName(tokens, i + 1) - 1;
    } else if (text === '(') depth++;
    else if (text === ')') depth--;
    else if (upper === 'BEGIN' && depth === 0 && seenOn && tokens[i - 1].text !== '.') {
      return { headerStart: tokens[nameEnd - 1].end, opener: tokens[i] };
    }
  }
  throw new Error('no BEGIN opens the body of this trigger: ' + tokens.map((token) => token.text).join(' '));
}

export function triggerStatement(name, sql) {
  const flat = flatSql(sql);
  const { headerStart, opener } = headerOf(tokensOf(flat));
  const header = flat.slice(headerStart, opener.start).trim();
  const body = flat
    .slice(opener.end)
    .replace(/;?\s*END\s*;?$/, '')
    .trim();
  return `Trigger ${name} fires ${header}, and its body is: ${body}`;
}
