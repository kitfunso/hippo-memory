import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { refuse } from './resume-state.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (p) => p.split('\\').join('/');
const normText = (t) => slash(String(t)).toLowerCase().replace(/\/+/g, '/').replace(/^\/([a-z])(\/|$)/, '$1:/').replace(/\/$/, '');

export function argvOf(commandLine) {
  const out = [];
  let word = '';
  let quoted = false;
  let started = false;
  const text = String(commandLine ?? '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      let n = 0;
      while (text[i + n] === '\\') n++;
      if (text[i + n] === '"') {
        word += '\\'.repeat(Math.floor(n / 2));
        if (n % 2 === 1) word += '"';
        else quoted = !quoted;
        i += n;
      } else {
        word += '\\'.repeat(n);
        i += n - 1;
      }
      started = true;
    } else if (c === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && (c === ' ' || c === '\t')) {
      if (started) out.push(word);
      word = '';
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) out.push(word);
  return out;
}

const valuesOf = (word) => {
  const eq = word.startsWith('-') ? word.indexOf('=') : -1;
  return eq > 0 ? [word, word.slice(eq + 1)] : [word];
};

export function namesPath(p, wants) {
  if (!p) return false;
  const t = normText(p);
  return wants.some((w) => t === w || t.startsWith(`${w}/`));
}

const SHELL_FLAGS = new Set(['/c', '/k', '-command', '/command', '-commandwithargs']);
const shellFlag = (w) => SHELL_FLAGS.has(w.toLowerCase()) || /^-[a-z]*c$/i.test(w);
const bare = (w) => w.replace(/^(\d*[<>]+|['"(;&|])+/, '').replace(/['");&|]+$/, '');

export function wordsOf(commandLine) {
  const argv = argvOf(commandLine);
  return argv.flatMap((w, i) => (i > 0 && shellFlag(argv[i - 1]) ? [w, ...argvOf(w)] : [w])).flatMap((w) => [...new Set([w, bare(w)])]).flatMap(valuesOf).flatMap((w) => [...new Set([w, bare(w)])]);
}

export function writerWords(processes, wants) {
  return processes.filter((p) => namesPath(p.exe, wants) || wordsOf(p.commandLine).some((w) => namesPath(w, wants)));
}

const EXLOCK = fs.constants.UV_FS_O_EXLOCK ?? 0x10000000;
const LOCK_FLAGS = process.platform === 'win32' ? fs.constants.O_RDWR | fs.constants.O_CREAT | EXLOCK : 'wx';

export function holdLock(file) {
  let fd;
  try {
    fd = fs.openSync(file, LOCK_FLAGS);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EEXIST' || err.code === 'EPERM') refuse(`another process holds ${file}; stop nothing yourself, and resume only once it has ended`, 'lock-held');
    throw err;
  }
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, 0);
  return fd;
}

export function lockHeld(file) {
  if (process.platform !== 'win32') return false;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | EXLOCK);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    if (err.code === 'EBUSY' || err.code === 'EPERM') return true;
    throw err;
  }
  fs.closeSync(fd);
  return false;
}

export const CAUSES = ['outside-kill', 'host-restart', 'host-memory', 'host-disk', 'setup-failure', 'network', 'git-error', 'disk-error', 'limit-waits', 'runner-error', 'token-move'];
export const NOT_RESUMED = ['operator-stop', 'founder-stop'];

export function causeOf(text) {
  const m = /^\s*(?:[-*]\s*)?cause\s*:\s*(.+)$/im.exec(text);
  if (!m) return null;
  const words = m[1].trim().replace(/\s+/g, ' ').toLowerCase();
  const code = words.split(' ')[0].replace(/[.,;:]+$/, '');
  return { code: [...CAUSES, ...NOT_RESUMED].includes(code) ? code : null, text: words };
}

const priorCode = (prior) => {
  const ev = prior.evidence ?? {};
  if (typeof ev.causeCode === 'string') return ev.causeCode;
  const first = String(ev.cause ?? '').split(' ')[0].replace(/[.,;:]+$/, '');
  return CAUSES.includes(first) ? first : null;
};

export function repeatStop(priors, now) {
  const last = priors.at(-1);
  if (!last || last.step !== now.step) return false;
  const code = priorCode(last);
  return code === null || code === now.evidence.causeCode || (last.abandoned !== null && last.abandoned !== undefined && last.abandoned === now.abandoned);
}

const statusesOf = (file) => {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    let row = null;
    try {
      row = JSON.parse(l);
    } catch {
      row = { torn: true };
    }
    if (row.torn || Object.hasOwn(row, 'status') || Object.hasOwn(row, 'error')) out.push(row);
  }
  return out;
};

const unanswered = (file) => {
  const answers = statusesOf(file);
  const last = answers.at(-1);
  return !last || (Number.isInteger(last.status) && last.status >= 200 && last.status < 300);
};

export function reconcileAttempts(rawDir, taskId, rows, { fresh, cause = null, followUpRestores = 0 }) {
  const names = fs.existsSync(rawDir) ? fs.readdirSync(rawDir) : [];
  const own = (prefix) => names.map((n) => new RegExp(`^${taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.${prefix}(\\d+)\\.txt$`).exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  const limits = own('limit');
  const resumeLimits = own('resume-limit');
  if (resumeLimits.length) {
    if (limits.length) refuse('the cut-off cell hit the usage limit in both its turns; the resume can carry the first turn\'s retries or redo the whole cell, not both', 'limit-both-turns');
    if (cause !== 'token-move') refuse('the cut-off cell hit the usage limit in its follow-up turn; only a token move (Amendment O) redoes such a cell whole', 'limit-follow-up');
    const sessions = rows.filter((a) => a.taskId === taskId && a.kind === 'session');
    const resumes = rows.filter((a) => a.taskId === taskId && a.kind === 'resume').sort((a, b) => a.attempt - b.attempt);
    if (sessions.length !== 1 || sessions[0].attempt !== 1) refuse(`the cut-off cell's first turn has ${sessions.length} attempt rows where a turn with no usage-limit file has one`, 'attempt-rows');
    if (resumes.some((a, i) => a.attempt !== i + 1) || resumeLimits.some((k, i) => k !== i + 1) || resumes.length !== resumeLimits.length) refuse('the cut-off cell\'s follow-up usage-limit files do not follow its follow-up attempt rows one for one', 'attempt-markers');
    if (followUpRestores !== resumeLimits.length - 1) refuse(`the cut-off cell has ${resumeLimits.length} follow-up usage-limit files and ${followUpRestores} follow-up restores, so the stop did not come in a usage-limit wait`, 'token-move-not-waiting');
    return new Set();
  }
  if (fresh && limits.length) refuse('the cut-off cell is its run\'s first and hit the usage limit; the resume restarts its run, so it would lose the retry count', 'limit-first-cell');
  const kept = new Set();
  for (const kind of ['session', 'resume']) {
    const mine = rows.filter((a) => a.taskId === taskId && a.kind === kind).sort((a, b) => a.attempt - b.attempt);
    const markers = kind === 'session' ? limits : [];
    if (mine.some((a, i) => a.attempt !== i + 1)) refuse(`the cut-off cell's ${kind} attempt rows are not numbered 1 to ${mine.length}, so its retry count cannot be told`, 'attempt-rows');
    if (markers.some((k, i) => k !== i + 1) || markers.length > mine.length) refuse(`the cut-off cell's usage-limit files do not follow its ${kind} attempt rows one for one, so its retry count cannot be told`, 'attempt-markers');
    if (!mine.length) continue;
    const m = mine.length;
    if (markers.length === m) {
      mine.forEach((a) => kept.add(a));
      continue;
    }
    if (markers.length < m - 1) refuse(`the cut-off cell's ${kind} attempt ${markers.length + 1} has a row and no usage-limit file, yet a later attempt ran`, 'attempt-gap');
    mine.slice(0, m - 1).forEach((a) => kept.add(a));
    const result = path.join(rawDir, kind === 'session' ? `${taskId}.json` : `${taskId}.resume.json`);
    if (fs.existsSync(result)) continue;
    const log = mine[m - 1].logFile ? path.join(rawDir, path.basename(mine[m - 1].logFile)) : path.join(rawDir, `${taskId}.${kind}${m}.requests.jsonl`);
    if (!unanswered(log)) refuse(`the cut-off cell's last ${kind} attempt has no usage-limit file and no result, and its last answer was not a success, so it may have hit the limit before the stop`, 'attempt-ambiguous');
  }
  return kept;
}

export function repairTail(file, plan, isOwn) {
  if (!fs.existsSync(file)) {
    if (plan.keepBytes > 0) refuse(`${path.basename(file)} is gone since the resume planned its cut`, 'tail-gone');
    return;
  }
  let bytes = fs.readFileSync(file);
  if (bytes.length < plan.keepBytes || (plan.prefixSha && sha(bytes.subarray(0, plan.keepBytes)) !== plan.prefixSha)) refuse(`${path.basename(file)} no longer starts with the bytes the resume planned around`, 'tail-prefix');
  const tail = plan.tail ? Buffer.from(plan.tail.text, 'utf8') : Buffer.alloc(0);
  let base = plan.keepBytes;
  if (plan.tail && bytes.subarray(base, base + tail.length).equals(tail)) {
    if (plan.tail.whole) {
      base += tail.length;
      if (bytes.length === base) {
        fs.appendFileSync(file, '\n');
        bytes = fs.readFileSync(file);
      }
      if (bytes[base] !== 0x0a) refuse(`${path.basename(file)} holds bytes after its last whole line that the resume did not write`, 'tail-foreign');
      base += 1;
    } else if (bytes.length === base + tail.length) {
      fs.truncateSync(file, base);
      bytes = fs.readFileSync(file);
    }
  }
  const rest = bytes.subarray(base);
  const whole = rest.lastIndexOf(0x0a) + 1;
  const lines = rest.subarray(0, whole).toString('utf8').split('\n').slice(0, -1);
  for (const l of lines) {
    let row = null;
    try {
      row = JSON.parse(l);
    } catch {
      row = null;
    }
    if (!row || !isOwn(row)) refuse(`${path.basename(file)} holds a line after the planned cut that the resume did not write`, 'tail-foreign');
  }
  if (whole < rest.length) fs.truncateSync(file, base + whole);
}

export const tailPlan = (file, f) => ({
  tail: f.tail ? { text: f.tail.text, whole: f.tail.whole } : null,
  keepBytes: f.keepBytes,
  prefixSha: fs.existsSync(file) ? sha(fs.readFileSync(file).subarray(0, f.keepBytes)) : null,
});

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pathPattern = (p) => [...p].map((c) => (c === '/' || c === '\\' ? '[\\\\/]' : /[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : escape(c))).join('');

export function sameShim(saved, expected, paths) {
  const named = [...new Set(paths.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!named.length) return saved === expected;
  const split = new RegExp(`(${named.map(escape).join('|')})`);
  const pattern = expected.split(split).map((part) => (named.includes(part) ? pathPattern(part) : escape(part))).join('');
  return new RegExp(`^${pattern}$`).test(saved);
}
