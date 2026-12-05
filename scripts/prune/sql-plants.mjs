const PLANTED = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE']);
const AFTER_WHERE = [
  'GROUP',
  'ORDER',
  'LIMIT',
  'HAVING',
  'WINDOW',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'RETURNING',
  'DO',
  'ON',
];
const AFTER_ON = [
  'JOIN',
  'LEFT',
  'RIGHT',
  'FULL',
  'INNER',
  'CROSS',
  'NATURAL',
  'OUTER',
  'WHERE',
  'GROUP',
  'ORDER',
  'LIMIT',
  'HAVING',
  'WINDOW',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'RETURNING',
];
const AFTER_HAVING = ['ORDER', 'LIMIT', 'WINDOW', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING'];
const AFTER_ORDER = ['LIMIT', 'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING', 'ROWS', 'RANGE', 'GROUPS'];
const AFTER_LIMIT = ['OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING'];
const STOPS = {
  WHERE: new Set(AFTER_WHERE),
  ON: new Set(AFTER_ON),
  HAVING: new Set(AFTER_HAVING),
  ORDER: new Set(AFTER_ORDER),
  LIMIT: new Set(AFTER_LIMIT),
  OFFSET: new Set(AFTER_LIMIT),
};
const FLIP = { '=': '!=', '==': '!=', '!=': '=', '<>': '=', '<': '<=', '<=': '<', '>': '>=', '>=': '>' };
const NEGATABLE = new Set(['IN', 'EXISTS', 'LIKE', 'GLOB', 'BETWEEN']);
const TWO_CHAR = new Set(['<=', '>=', '<>', '!=', '==', '||', '<<', '>>', '->']);

function scan(sql, i, test) {
  let j = i;
  while (j < sql.length && test(sql[j])) j++;
  return j;
}

function quoted(sql, i, close) {
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] !== close) j++;
    else if (sql[j + 1] === close) j += 2;
    else return j + 1;
  }
  return j;
}

function tokenEnd(sql, i) {
  const ch = sql[i];
  const next = sql[i + 1] ?? '';
  if (/\s/.test(ch)) return ['space', scan(sql, i, (c) => /\s/.test(c))];
  if (ch === '-' && next === '-') return ['space', sql.indexOf('\n', i) < 0 ? sql.length : sql.indexOf('\n', i)];
  if (ch === '/' && next === '*') {
    return ['space', sql.indexOf('*/', i + 2) < 0 ? sql.length : sql.indexOf('*/', i + 2) + 2];
  }
  if (ch === "'") return ['string', quoted(sql, i, "'")];
  if (ch === '"' || ch === '`') return ['name', quoted(sql, i, ch)];
  if (ch === '[') return ['name', sql.indexOf(']', i) < 0 ? sql.length : sql.indexOf(']', i) + 1];
  if (/[A-Za-z_]/.test(ch)) return ['word', scan(sql, i, (c) => /[\w$]/.test(c))];
  if (/\d/.test(ch)) return ['number', scan(sql, i, (c) => /[\w.]/.test(c))];
  if (ch === '?') return ['param', scan(sql, i + 1, (c) => /\d/.test(c))];
  if (/[:@$]/.test(ch) && /[A-Za-z_]/.test(next)) return ['param', scan(sql, i + 1, (c) => /[\w$]/.test(c))];
  if (sql.startsWith('->>', i)) return ['op', i + 3];
  return ['op', TWO_CHAR.has(sql.slice(i, i + 2)) ? i + 2 : i + 1];
}

export function tokenize(sql) {
  const tokens = [];
  for (let i = 0; i < sql.length;) {
    const [type, end] = tokenEnd(sql, i);
    if (type !== 'space') {
      const text = sql.slice(i, end);
      tokens.push({ type, text, upper: type === 'word' ? text.toUpperCase() : text, start: i, end });
    }
    i = end;
  }
  const open = [];
  for (const [k, t] of tokens.entries()) {
    if (t.text === '(') open.push(k);
    else if (t.text === ')' && open.length > 0) {
      const from = open.pop();
      tokens[from].match = k;
      t.match = from;
    }
  }
  return tokens;
}

class Planter {
  constructor(sql) {
    this.sql = sql;
    this.t = tokenize(sql);
    this.variants = [];
  }

  word(k) {
    return this.t[k]?.type === 'word' ? this.t[k].upper : null;
  }

  text(a, b) {
    return this.sql.slice(this.t[a].start, this.t[b - 1].end);
  }

  isSubquery(k) {
    return this.t[k].text === '(' && PLANTED.has(this.word(k + 1) ?? '');
  }

  stopOf(from, stops) {
    let k = from;
    let cases = 0;
    while (k < this.t.length) {
      const tok = this.t[k];
      if (tok.text === '(' && tok.match !== undefined) k = tok.match;
      else if (tok.text === ')' || tok.text === ';') return k;
      else if (tok.upper === 'CASE') cases += 1;
      else if (tok.upper === 'END' && cases > 0) cases -= 1;
      else if (cases === 0 && (stops.has(tok.upper) || (tok.text === ',' && stops === STOPS.ON))) return k;
      k += 1;
    }
    return k;
  }

  split(a, b, joiner) {
    const parts = [];
    let from = a;
    let between = false;
    let cases = 0;
    for (let k = a; k < b; k++) {
      const tok = this.t[k];
      if (tok.text === '(' && tok.match !== undefined) k = tok.match;
      else if (tok.upper === 'CASE') cases += 1;
      else if (tok.upper === 'END' && cases > 0) cases -= 1;
      else if (tok.upper === 'BETWEEN') between = true;
      else if (cases === 0 && tok.upper === 'AND' && between) between = false;
      else if (cases === 0 && tok.upper === joiner) {
        parts.push([from, k]);
        from = k + 1;
      }
    }
    parts.push([from, b]);
    return parts.filter(([s, e]) => e > s);
  }

  add(op, at, end, replacement, clause) {
    const variant = this.sql.slice(0, at) + replacement + this.sql.slice(end);
    this.variants.push({ op, clause: clause.replace(/\s+/g, ' '), sql: variant });
  }

  predicate(a, b, where) {
    const disjuncts = this.split(a, b, 'OR');
    for (const [s, e] of disjuncts) {
      const text = this.text(s, e);
      if (disjuncts.length > 1) {
        this.add(`drop ${where} OR term`, this.t[s].start, this.t[e - 1].end, `(0 AND (${text}))`, text);
      }
      const conjuncts = this.split(s, e, 'AND');
      const dropEach = disjuncts.length === 1 || conjuncts.length > 1;
      for (const [cs, ce] of conjuncts) {
        const term = this.text(cs, ce);
        if (dropEach) {
          this.add(`drop ${where} AND term`, this.t[cs].start, this.t[ce - 1].end, `(1 OR (${term}))`, term);
        }
        this.flips(cs, ce, where);
        this.group(cs, ce, where);
      }
    }
  }

  group(s, e, where) {
    const first = this.t[s];
    if (first.text === '(' && first.match === e - 1 && !this.isSubquery(s)) this.predicate(s + 1, e - 1, where);
  }

  flips(a, b, where) {
    const clause = this.text(a, b);
    for (let k = a; k < b; k++) {
      const tok = this.t[k];
      if (tok.text === '(' && tok.match !== undefined) {
        k = tok.match;
        continue;
      }
      if (tok.type === 'op' && FLIP[tok.text]) {
        this.add(`flip ${tok.text} to ${FLIP[tok.text]} in ${where}`, tok.start, tok.end, FLIP[tok.text], clause);
      } else if (tok.upper === 'IS') {
        const not = this.word(k + 1) === 'NOT';
        const end = not ? this.t[k + 1].end : tok.end;
        this.add(`flip IS${not ? ' NOT' : ''} in ${where}`, tok.start, end, not ? 'IS' : 'IS NOT', clause);
      } else if (NEGATABLE.has(tok.upper)) {
        const not = this.word(k - 1) === 'NOT';
        const at = not ? this.t[k - 1].start : tok.start;
        const op = `flip ${not ? 'NOT ' : ''}${tok.upper} in ${where}`;
        this.add(op, at, tok.end, not ? tok.text : `NOT ${tok.text}`, clause);
        if (tok.upper === 'IN' && !not) this.inElements(k + 1, where, clause);
      }
    }
  }

  inElements(k, where, clause) {
    const open = this.t[k];
    if (open?.text !== '(' || open.match === undefined || this.isSubquery(k)) return;
    const elements = this.split(k + 1, open.match, ',');
    if (elements.length < 2) return;
    for (const [i, [s, e]] of elements.entries()) {
      const element = this.text(s, e);
      const dropped = `(CASE WHEN (${element}) THEN NULL END)`;
      const label = `${clause} without element ${i + 1}`;
      this.add(`drop IN element in ${where}`, this.t[s].start, this.t[e - 1].end, dropped, label);
    }
  }

  orderBy(k) {
    const terms = this.split(k + 2, this.stopOf(k + 2, STOPS.ORDER), ',');
    for (const [i, [s, e]] of terms.entries()) {
      if (this.t.slice(s, e).some((tok) => tok.type === 'param')) continue;
      const term = this.text(s, e);
      if (terms.length === 1) {
        this.add('drop ORDER BY', this.t[k].start, this.t[e - 1].end, '', `ORDER BY ${term}`);
      } else if (i < terms.length - 1) {
        this.add('drop ORDER BY term', this.t[s].start, this.t[terms[i + 1][0]].start, '', term);
      } else {
        this.add('drop ORDER BY term', this.t[terms[i - 1][1]].start, this.t[e - 1].end, '', term);
      }
    }
  }

  bump(k, word) {
    const end = this.stopOf(k + 1, STOPS[word]);
    const parts = word === 'LIMIT' ? this.commaParts(k + 1, end) : [[k + 1, end]];
    for (const [s, e] of parts) {
      const expr = this.text(s, e);
      this.add(`${word} + 1`, this.t[s].start, this.t[e - 1].end, `(${expr}) + 1`, `${word} ${expr}`);
    }
  }

  commaParts(a, b) {
    const comma = this.t.slice(a, b).findIndex((tok) => tok.text === ',');
    return comma < 0
      ? [[a, b]]
      : [
          [a, a + comma],
          [a + comma + 1, b],
        ];
  }

  plant() {
    if (!PLANTED.has(this.word(0) ?? '')) return [];
    for (let k = 0; k < this.t.length; k++) {
      const word = this.word(k);
      if (word === 'WHERE' || word === 'HAVING' || (word === 'ON' && this.word(k + 1) !== 'CONFLICT')) {
        const end = this.stopOf(k + 1, STOPS[word]);
        if (end > k + 1) this.predicate(k + 1, end, word);
      } else if (word === 'ORDER' && this.word(k + 1) === 'BY') this.orderBy(k);
      else if ((word === 'LIMIT' || word === 'OFFSET') && this.stopOf(k + 1, STOPS[word]) > k + 1) this.bump(k, word);
    }
    const seen = new Set([this.sql]);
    return this.variants.filter((v) => !seen.has(v.sql) && seen.add(v.sql));
  }
}

export function sqlVariants(sql) {
  return new Planter(sql).plant();
}
