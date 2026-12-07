const BACKSLASH = String.fromCharCode(92);
export const TIMEOUT = /^timeout[ \t]+(?:(?:-k|--kill-after)(?:=|[ \t]+)\d+(?:\.\d+)?[smhd]?[ \t]+|(?:-s|--signal)(?:=|[ \t]+)[A-Za-z0-9]+[ \t]+|--?[a-zA-Z][\w-]*[ \t]+)*\d+(?:\.\d+)?[smhd]?[ \t]+(?![;&|<>)]|\d*[<>])(?=\S)/;
const PS_CALL = /^&\s+(?=\S)/;
const CASE_OPEN = /^case\s/;
const CASE_CLOSE = /^esac\b/;
const REDIRECT = /^\d*[<>]/;
const JOINS_WORD = /^(?:[.[]|\w)/;
const ENDS_WORD = /^(?:$|[\s;|&)])/;
const BEFORE_COMMENT = /[\s;&|()<>]/;

function topLevelCode(s) {
  const code = [];
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const top = stack.at(-1);
    if (top === "'") {
      if (c === "'") stack.pop();
      continue;
    }
    if (top === '"') {
      if (c === BACKSLASH) i++;
      else if (c === '"') stack.pop();
      else if (c === '$' && s[i + 1] === '(') { stack.push(0); i++; }
      else if (c === '`') return null;
      continue;
    }
    if (c === BACKSLASH) { i++; continue; }
    if (c === '#' && (i === 0 || BEFORE_COMMENT.test(s[i - 1]))) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '`' || (c === '<' && s[i + 1] === '<')) return null;
    if (c === "'" || c === '"') { stack.push(c); continue; }
    if (c === '$' && s[i + 1] === '(') { stack.push(0); i++; continue; }
    if (typeof top === 'number') {
      if (c === '(') stack[stack.length - 1]++;
      else if (c === ')') { if (top === 0) stack.pop(); else stack[stack.length - 1]--; }
      continue;
    }
    code.push(i);
  }
  return stack.length === 0 ? code : null;
}

function closeOf(s, code, open) {
  let depth = 0;
  for (const j of code) {
    if (j < open) continue;
    if (s[j] === '(') depth++;
    else if (s[j] === ')' && --depth === 0) return j;
  }
  return -1;
}

function skipBlanks(s, from) {
  let at = from;
  while (s[at] === ' ' || s[at] === '\t') at++;
  return at;
}

function statementStarts(s, code) {
  const isCode = new Set(code);
  const starts = [];
  const leading = new Set();
  const add = (from) => {
    starts.push(from);
    leading.add(skipBlanks(s, from));
  };
  add(0);
  let arithmeticEnd = -1;
  for (const i of code) {
    if (i <= arithmeticEnd) continue;
    const c = s[i];
    const next = isCode.has(i + 1) ? s[i + 1] : '';
    if (c === '(') {
      if (next === '(') arithmeticEnd = closeOf(s, code, i);
      else if (leading.has(i)) add(i + 1);
    } else if (c === '{' || c === '\n') add(i + 1);
    else if (c === ';') add(next === '&' ? i + 2 : i + 1);
    else if (c === '|') add(next === '|' || next === '&' ? i + 2 : i + 1);
    else if (c === '&' && s[i - 1] !== '&') {
      if (next === '&') add(i + 2);
      else if (s[i - 1] !== '>' && s[i - 1] !== '<' && s[i + 1] !== '>') add(i + 1);
    }
  }
  return starts;
}

function withoutSubshell(s, code, at) {
  const end = closeOf(s, code, at);
  if (end <= at) return null;
  const after = s.slice(end + 1);
  if (JOINS_WORD.test(after) && !REDIRECT.test(after)) return null;
  return s.slice(0, at) + s.slice(at + 1, end) + (ENDS_WORD.test(after) ? '' : ' ') + after;
}

function firstEdit(s) {
  const code = topLevelCode(s);
  if (code === null) return null;
  const isCode = new Set(code);
  const spots = [...new Set(statementStarts(s, code).map((start) => skipBlanks(s, start)))].filter((at) => isCode.has(at));
  const lastCase = spots.findLast((at) => CASE_OPEN.test(s.slice(at))) ?? -1;
  let cases = 0;
  for (const at of spots) {
    const rest = s.slice(at);
    if (CASE_OPEN.test(rest)) cases++;
    else if (CASE_CLOSE.test(rest) && cases > 0) cases--;
    if (cases === 0 && lastCase < at && s[at] === '(' && s[at + 1] !== '(' && s[at - 1] !== '(') {
      const edit = withoutSubshell(s, code, at);
      if (edit !== null) return edit;
    }
    const m = TIMEOUT.exec(rest) ?? PS_CALL.exec(rest);
    if (m) return s.slice(0, at) + rest.slice(m[0].length);
  }
  return null;
}

export function unwrapShell(cmd) {
  let s = cmd;
  for (let edit = firstEdit(s); edit !== null; edit = firstEdit(s)) s = edit;
  return s;
}
