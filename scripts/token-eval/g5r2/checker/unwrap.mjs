const BACKSLASH = String.fromCharCode(92);
const TIMEOUT = /^timeout\s+(?:(?:-k|--kill-after)(?:=|\s+)\d+(?:\.\d+)?[smhd]?\s+|(?:-s|--signal)(?:=|\s+)[A-Za-z0-9]+\s+|--?[a-zA-Z][\w-]*\s+)*\d+(?:\.\d+)?[smhd]?\s+(?=\S)/;
const PS_CALL = /^&\s+(?=\S)/;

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

function statementStarts(s, code) {
  const isCode = new Set(code);
  const starts = [0];
  for (const i of code) {
    const c = s[i];
    if (c === ';' || c === '\n' || c === '(' || c === '{') starts.push(i + 1);
    else if (c === '|') starts.push(s[i + 1] === '|' && isCode.has(i + 1) ? i + 2 : i + 1);
    else if (c === '&' && s[i - 1] !== '&') {
      if (s[i + 1] === '&' && isCode.has(i + 1)) starts.push(i + 2);
      else if (s[i - 1] !== '>' && s[i - 1] !== '<' && s[i + 1] !== '>') starts.push(i + 1);
    }
  }
  return starts;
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

function firstEdit(s) {
  const code = topLevelCode(s);
  if (code === null) return null;
  const isCode = new Set(code);
  for (const start of statementStarts(s, code)) {
    let at = start;
    while (s[at] === ' ' || s[at] === '\t') at++;
    if (!isCode.has(at)) continue;
    if (s[at] === '(' && s[at + 1] !== '(' && s[at - 1] !== '(') {
      const end = closeOf(s, code, at);
      if (end > at) return s.slice(0, at) + s.slice(at + 1, end) + s.slice(end + 1);
    }
    const rest = s.slice(at);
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
