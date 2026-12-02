import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ARM_TABLE, CARRY_ARMS, DESIGNS, HIPPO_ARMS, TOKEN_KEY, armSet, startupTools, taskEnv, writeHippoShim } from './arms.mjs';
import { sh } from './exec.mjs';
import { ancestorInstructionFiles, checkHomes, runDirs, venvPaths } from './homes.mjs';
import { lessonIndex } from './lessons.mjs';
import { hippoBuild } from './pins.mjs';
import { sessionFiles } from './records.mjs';
import { loadHippo, openContext, runShape, settingsText } from './runs.mjs';
import { RESTORABLE, RESTORE_ONLY, copyMatchesLine, restoreSurfaces, snapFromLine, surfaceFiles } from './surfaces.mjs';
import { endVenv, runSteps } from './task.mjs';
import { stubRefOf } from './workspace.mjs';
import { crashPoint, dumpState } from './run-state.mjs';
import {
  ResumeRefusal, cellLabel, fromTurns, initReplay, isLeakFrom, isStaged, ledgerIndex, predictPreSession, readJsonLines, rebuildRun, refuse, runKey, sameInstructions, scanWorktrees, stubInstructions,
} from './resume-state.mjs';

export const MAX_RESUMES = 2;
export const QUIET_MS = 20 * 60_000;
const EVIDENCE_HEAD = 500;
const SNAPSHOT = [...RESTORABLE, ...RESTORE_ONLY];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (p) => p.split('\\').join('/');
const normText = (t) => slash(String(t)).toLowerCase().replace(/\/+/g, '/');
const norm = (p) => normText(path.resolve(p)).replace(/\/$/, '');
const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const relTo = (root, abs) => slash(path.relative(root, abs));

export const SAY_KEYS = new Set([
  'check', 'ok', 'reason', 'done', 'action', 'count', 'sha256', 'arms', 'cells', 'kept', 'plan', 'tail', 'prior', 'found', 'lines', 'claudeVersionSame', 'hippoDistHashSame',
  'hippoCommitPinned', 'leakedRuns', 'sequence', 'taskId', 'arm', 'seed', 'position', 'invalid', 'preSession', 'run', 'runs', 'from', 'to', 'resume', 'step', 'note',
  'file', 'keepBytes', 'limitAttempts', 'phase', 'quietMinutes', 'files',
]);

const scrubValue = (v) => (typeof v === 'string' ? v.replace(UUID, '<id>') : Array.isArray(v) ? v.map(scrubValue) : v);

export function sayLine(line) {
  const bad = Object.keys(line).filter((k) => !SAY_KEYS.has(k));
  if (bad.length) throw new Error(`resume output names keys outside its allowlist: ${bad.join(', ')}`);
  return JSON.stringify(Object.fromEntries(Object.entries(line).map(([k, v]) => [k, scrubValue(v)])));
}

const printerOf = (opts) => {
  const print = opts.print ?? ((text) => console.log(text));
  return (line) => print(opts.print ? JSON.parse(sayLine(line)) : sayLine(line));
};

export function liveProcesses() {
  if (process.platform !== 'win32') {
    const r = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
    if (r.status !== 0) refuse(`cannot list processes to check for a live writer on this --out: ${r.stderr}`);
    return r.stdout.split('\n').filter(Boolean).map((l) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
      return { pid: Number(m?.[1]), ppid: Number(m?.[2]), name: '', commandLine: m?.[3] ?? '', exe: '' };
    });
  }
  const query = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  if (r.status !== 0) refuse(`cannot list processes to check for a live writer on this --out: ${r.stderr.trim()}`);
  const parsed = r.stdout.trim() ? JSON.parse(r.stdout) : [];
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name ?? '', commandLine: p.CommandLine ?? '', exe: p.ExecutablePath ?? '' }));
}

export function liveWriters(paths, processes, self = process.pid) {
  const wants = paths.map(norm);
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const mine = new Set([self]);
  for (let p = byPid.get(self)?.ppid; p && byPid.has(p) && !mine.has(p); p = byPid.get(p).ppid) mine.add(p);
  return processes.filter((p) => !mine.has(p.pid) && [p.commandLine, p.exe].some((t) => t && wants.some((w) => normText(t).includes(w))));
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

const lockFileOf = (out) => path.join(out, 'resume.lock');
function lockHolder(out) {
  const file = lockFileOf(out);
  if (!fs.existsSync(file)) return null;
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Number.isInteger(lock.pid) && lock.pid !== process.pid && alive(lock.pid) ? lock : null;
}

export function keptPrefix(records, cells) {
  if (records.length > cells.length) refuse(`runs.jsonl holds ${records.length} records and plan.json ${cells.length} cells`);
  records.forEach((r, i) => {
    const c = cells[i];
    for (const k of ['seed', 'position', 'arm', 'sequence', 'taskId']) {
      if (r[k] !== c[k]) refuse(`record ${i + 1} is not plan cell ${i} (${c.sequence} ${c.taskId} ${c.arm} seed${c.seed} position ${c.position}), so the records are not a prefix of plan.json`);
    }
  });
  return records.length;
}

export function samePlan(onDisk, rebuilt) {
  return JSON.stringify(onDisk) === JSON.stringify(rebuilt);
}

export const causeOf = (text) => {
  const m = /^\s*(?:[-*]\s*)?cause\s*:\s*(.+)$/im.exec(text);
  return m ? m[1].trim().replace(/\s+/g, ' ').toLowerCase() : null;
};

export function repeatStop(priors, now) {
  const last = priors.at(-1);
  if (!last || last.step !== now.step) return false;
  return (last.evidence?.cause ?? null) === now.evidence.cause || (last.abandoned !== null && last.abandoned === now.abandoned);
}

function readEvidence(file) {
  if (!file || !fs.existsSync(file)) refuse(`the evidence file ${file} does not exist; write the stop's error text and the watchdog lines into it first`);
  const bytes = fs.readFileSync(file);
  if (bytes.length === 0) refuse(`the evidence file ${file} is empty`);
  const text = bytes.toString('utf8');
  const cause = causeOf(text);
  if (!cause) refuse(`the evidence file ${file} has no "Cause:" line; name the stop's cause on one line, so a repeat stop can be told`);
  return { sha256: sha(bytes), head: text.slice(0, EVIDENCE_HEAD), cause };
}

function walkTree(root, skip = () => false) {
  const out = [];
  const walk = (abs, rel) => {
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file';
    out.push({ abs, rel, kind, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs });
    if (kind === 'dir' && !skip(rel)) for (const name of fs.readdirSync(abs).sort()) walk(path.join(abs, name), rel ? `${rel}/${name}` : name);
  };
  walk(root, '');
  return out;
}

export function treeDigest(root) {
  const lines = walkTree(root).filter((e) => e.rel !== '' && e.kind !== 'dir').map((e) => (e.kind === 'link' ? `${e.rel}\tlink\t${fs.readlinkSync(e.abs)}` : `${e.rel}\tfile\t${e.size}\t${sha(fs.readFileSync(e.abs))}`));
  const dirs = walkTree(root).filter((e) => e.rel !== '' && e.kind === 'dir').map((e) => `${e.rel}\tdir`);
  return sha([...lines, ...dirs].sort().join('\n'));
}

const changedAt = (e) => Math.max(e.mtimeMs, e.birthtimeMs);

const belongsTo = (taskId, others) => (name) => name.startsWith(`${taskId}.`) && !others.some((o) => o.startsWith(`${taskId}.`) && name.startsWith(`${o}.`));

function filesUnder(abs) {
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isDirectory()) return fs.readdirSync(abs).flatMap((n) => filesUnder(path.join(abs, n)));
  return [{ abs, born: st.birthtimeMs, mtime: st.mtimeMs }];
}

function transcriptMoves(look, cutRun, cut, kept, attempts, preAt) {
  const projects = path.join(cutRun.dirs.claudeConfig, 'projects');
  const keptTasks = new Set(kept.map((c) => c.step.taskId));
  const keptIds = new Set([...attempts.filter((a) => keptTasks.has(a.taskId)).map((a) => a.sessionId), ...kept.flatMap((c) => [c.record.sessionId, c.record.resumeSessionId]).filter(Boolean), ...[...cut.keptAttempts].map((a) => a.sessionId)]);
  const cellCuts = path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`);
  const keptPositions = new Set(kept.map((c) => String(c.step.position)));
  for (const d of listDir(cellCuts).filter((d) => keptPositions.has(d.split('-')[0]))) {
    for (const folder of listDir(path.join(cellCuts, d, 'projects'))) for (const name of listDir(path.join(cellCuts, d, 'projects', folder))) keptIds.add(name.replace(/\.jsonl$/, ''));
  }
  const cutIds = new Set(attempts.filter((a) => a.taskId === cut.step.taskId && !cut.keptAttempts.has(a)).map((a) => a.sessionId));
  for (const id of cutIds) if (keptIds.has(id)) refuse('a session is named by the cut-off cell and by a kept cell');
  const moves = [];
  for (const folder of listDir(projects)) {
    const dir = path.join(projects, folder);
    if (!fs.lstatSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).filter((n) => n !== 'memory')) {
      const id = name.replace(/\.jsonl$/, '');
      let move = cutIds.has(id);
      if (!move && !keptIds.has(id)) {
        const born = filesUnder(path.join(dir, name)).map((f) => f.born >= preAt);
        if (born.some(Boolean) && !born.every(Boolean)) refuse(`a transcript in project folder ${folder} has files from before and after the cut-off cell started; it cannot be placed`);
        move = born.length > 0 && born.every(Boolean);
      }
      if (move) moves.push({ from: path.join(dir, name), to: path.join('claude-config', 'projects', folder, name) });
    }
  }
  return moves;
}

const CLAUDE_JSON = 'claude-config/.claude.json';
const CLAUDE_JSON_BACKUP = /^claude-config\/backups\/\.claude\.json\.backup\.\d+$/;

export function cutRunHomeMoves(cutRun, preAt, who = 'the cut-off session') {
  const root = cutRun.dirs.root;
  const skipRel = (rel) => ['work', 'venv', 'scratch', 'settle.log', 'hippo-home', 'claude-config/projects', 'claude-config/CLAUDE.md', 'claude-config/rules', 'codex-home/memories', 'codex-home/AGENTS.md', 'codex-home/AGENTS.override.md'].includes(rel);
  const moves = [];
  const restores = [];
  const changed = [];
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (skipRel(childRel)) continue;
      const st = fs.lstatSync(childAbs);
      if (st.birthtimeMs >= preAt) moves.push({ from: childAbs, to: childRel, rel: childRel, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs });
      else if (st.isDirectory() && !st.isSymbolicLink()) walk(childAbs, childRel);
      else if (st.mtimeMs > preAt) changed.push(childRel);
    }
  };
  walk(root, '');
  if (changed.length) refuse(`${who} changed ${changed.length} file(s) of its run that held content before it started (first ${changed[0].replace(UUID, '<id>')}); what they held cannot be rebuilt`);
  if (moves.some((m) => m.rel === CLAUDE_JSON)) {
    const files = moves.flatMap((m) => filesUnder(m.from).map((f) => ({ rel: f.abs === m.from ? m.rel : `${m.rel}/${slash(path.relative(m.from, f.abs))}`, birthtimeMs: f.born, mtimeMs: f.mtime })));
    const backups = files.filter((f) => CLAUDE_JSON_BACKUP.test(f.rel)).sort((a, b) => a.birthtimeMs - b.birthtimeMs);
    if (!backups.length || backups[0].mtimeMs > preAt) refuse('the cut-off session rewrote claude-config/.claude.json and left no backup of the file it held before');
    restores.push({ copyOf: backups[0].rel, to: path.join(root, CLAUDE_JSON) });
  }
  return { moves: moves.map(({ from, to }) => ({ from, to })), restores };
}

function lineMoves(file, keep) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const tail = lines.pop();
  const kept = [];
  const moved = [];
  for (const line of lines) (keep(line) ? kept : moved).push(line);
  if (tail !== '') moved.push(tail);
  return moved.length ? { file, kept, moved } : null;
}

function limitHits(cutRun, taskId, attempts) {
  const mine = attempts.filter((a) => a.taskId === taskId);
  const kept = new Set();
  for (let k = 1; ; k++) {
    const line = mine.find((a) => a.kind === 'session' && a.attempt === k);
    if (!line || !fs.existsSync(path.join(cutRun.rawDir, `${taskId}.limit${k}.txt`))) break;
    kept.add(line);
  }
  return kept;
}

function cutoffPlan(look, cut, kept, cutRun, attempts) {
  const step = cut.step;
  const dest = path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`, `resume-${look.resumeNo}`);
  if (exists(dest)) refuse(`${relTo(look.outDir, dest)} already exists`);
  const others = step.sequence.tasks.map((t) => t.id).filter((id) => id !== step.taskId);
  const mine = belongsTo(step.taskId, others);
  const keptNames = new Set([...cut.keptAttempts].flatMap((a) => [`${step.taskId}.limit${a.attempt}.txt`, path.basename(a.logFile ?? '')]));
  const moves = [];
  for (const name of listDir(cutRun.rawDir).filter(mine).filter((n) => !keptNames.has(n))) moves.push({ from: path.join(cutRun.rawDir, name), to: path.join('raw', name) });
  const grading = path.join(look.outDir, 'grading', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`);
  for (const name of listDir(grading).filter(mine)) moves.push({ from: path.join(grading, name), to: path.join('grading', name) });
  const cellCuts = path.dirname(dest);
  for (const name of listDir(cellCuts).filter((d) => d.startsWith(`${step.position}-`))) moves.push({ from: path.join(cellCuts, name), to: path.join('limit-cuts', name) });
  if (exists(path.join(look.outDir, 'ABANDONED'))) moves.push({ from: path.join(look.outDir, 'ABANDONED'), to: 'ABANDONED' });
  const fresh = kept.length === 0;
  const rawNames = listDir(cutRun.rawDir);
  if (rawNames.some((n) => n.startsWith(`${step.taskId}.resume-limit`))) refuse('the cut-off cell hit the usage limit in its follow-up turn, whose retry count the resume does not keep');
  if (fresh && rawNames.some((n) => n.startsWith(`${step.taskId}.limit`) && n.endsWith('.txt'))) refuse('the cut-off cell is its run\'s first and hit the usage limit; the resume restarts its run, so it would lose the retry count');
  let restores = [];
  if (fresh) {
    for (const [home, sub] of [[cutRun.dirs.claudeConfig, 'claude-config'], [cutRun.dirs.codexHome, 'codex-home']]) {
      for (const name of listDir(home)) moves.push({ from: path.join(home, name), to: path.join(sub, name) });
    }
  }
  const from = cut.pre ?? (fresh ? null : lastStateLine(look.lineAt, kept));
  const boundary = from ? Math.max(Date.parse(from.at), ...[...cut.keptAttempts].map((a) => fs.statSync(path.join(cutRun.rawDir, `${step.taskId}.limit${a.attempt}.txt`)).mtimeMs)) : null;
  if (!fresh) {
    moves.push(...transcriptMoves(look, cutRun, cut, kept, attempts, boundary));
    const home = cutRunHomeMoves(cutRun, boundary);
    moves.push(...home.moves);
    restores = home.restores;
  }
  if (boundary !== null) {
    for (const f of ancestorInstructionFiles(path.dirname(cutRun.dirs.work), { stopAt: look.outDir })) {
      if (fs.statSync(f).birthtimeMs >= boundary) moves.push({ from: f, to: path.join('ancestors', path.relative(look.outDir, f)) });
    }
  }
  const sources = new Set();
  const once = moves.filter((m) => {
    const key = norm(m.from);
    if (sources.has(key)) return false;
    sources.add(key);
    return true;
  });
  moves.splice(0, moves.length, ...once);
  const keptLine = (l) => {
    if (l.trim() === '') return true;
    const a = JSON.parse(l);
    return a.taskId !== step.taskId || [...cut.keptAttempts].some((k) => k.kind === a.kind && k.attempt === a.attempt);
  };
  const lines = [
    lineMoves(path.join(cutRun.rawDir, 'attempts.jsonl'), keptLine),
    lineMoves(path.join(cutRun.dirs.root, 'settle.log'), (l) => !l.startsWith(`${step.taskId} `)),
  ].filter(Boolean).filter((m) => !fresh || !m.file.startsWith(cutRun.dirs.root));
  return { dest, moves, lines, fresh, restores };
}

function strayGits(out, entries) {
  const allowed = /^runs\/[^/]+\/[^/]+\/seed\d+\/work\/\.git(\/|$)|^repo-cache\//;
  const stray = entries.filter((e) => /(^|\/)\.git$/.test(e.rel) && !allowed.test(e.rel));
  const linked = entries.filter((e) => /^runs\/[^/]+\/[^/]+\/seed\d+\/work\/\.git\/worktrees\/[^/]+$/.test(e.rel));
  return [...stray, ...linked].map((e) => e.rel);
}

function changedSinceCut(look, entries, cutRun, preAt, taskId) {
  const rootRel = relTo(look.outDir, cutRun.dirs.root);
  const own = [rootRel, relTo(look.outDir, cutRun.rawDir), relTo(look.outDir, path.join(look.outDir, 'grading', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`)),
    relTo(look.outDir, path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`))];
  const loose = new Set(['ledger.jsonl', 'runs.jsonl', 'exit.txt', 'ABANDONED', 'resume.lock']);
  const seq = cutRun.s.id;
  const ref = stubRefOf(seq, { id: taskId }, cutRun.arm);
  const ownRef = (rel) => rel.startsWith(`repo-cache/${seq}/`) && rel.endsWith(`/${ref}`);
  const cacheObject = (rel) => rel.startsWith(`repo-cache/${seq}/.git/objects/`) && /\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(rel);
  own.push(relTo(look.outDir, path.join(look.outDir, 'snap', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`)));
  return entries.filter((e) => e.kind !== 'dir' && changedAt(e) > preAt && !loose.has(e.rel) && !ownRef(e.rel) && !cacheObject(e.rel) && !own.some((p) => e.rel === p || e.rel.startsWith(`${p}/`))).map((e) => e.rel);
}

const ESCAPES = 4;
const forms = (p) => {
  const out = [];
  for (const base of [p, slash(p)]) {
    let s = base;
    for (let k = 0; k < ESCAPES; k++) {
      out.push(s);
      s = JSON.stringify(s).slice(1, -1);
    }
  }
  return out.reverse();
};

export function expectedSettings(shapeCtx, arm) {
  if (!HIPPO_ARMS.has(arm)) return settingsText(shapeCtx, arm, null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z0-resume-hooks-'));
  try {
    let text = settingsText(shapeCtx, arm, tmp);
    const [from, to] = [forms(tmp), forms(shapeCtx.hookHome)];
    from.forEach((f, i) => {
      text = text.split(f).join(to[i]);
    });
    return text;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function checkRunFiles(look, run, kept) {
  const shape = runShape(look.shapeCtx, run.s, run.arm, run.seed, run.runName);
  const last = kept.at(-1).record;
  const keys = look.venv ? Object.keys(taskEnv(shape.launchEnv, venvPaths(shape.dirs, last.position).venv, look.venv)) : Object.keys(shape.launchEnv);
  const names = (list) => JSON.stringify(list.filter((k) => process.env[TOKEN_KEY] || k !== TOKEN_KEY).sort());
  if (names(keys) !== names(last.envKeys)) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: this shell gives the arm other env names than its last record holds`);
  if (!fs.existsSync(shape.settingsFile) || expectedSettings(look.shapeCtx, run.arm) !== fs.readFileSync(shape.settingsFile, 'utf8')) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its settings file differs from what this checkout writes`);
  if (HIPPO_ARMS.has(run.arm)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z0-resume-files-'));
    try {
      writeHippoShim(path.join(tmp, 'bin'), look.outDir, ARM_TABLE[run.arm].shim, look.hippoJs);
      for (const name of fs.readdirSync(path.join(tmp, 'bin'))) {
        const have = path.join(run.dirs.bin, name);
        if (!fs.existsSync(have) || fs.readFileSync(have, 'utf8').toLowerCase() !== fs.readFileSync(path.join(tmp, 'bin', name), 'utf8').toLowerCase()) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its hippo shim ${name} differs from what this checkout writes`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

const surfaceKey = (entries = []) => JSON.stringify(entries.map((e) => [e.path, e.link === true, e.sha256 ?? null, e.size ?? null, e.error ?? null]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

export function differingSurfaces(a, b, keys = SNAPSHOT) {
  return keys.filter((k) => surfaceKey(a[k]) !== surfaceKey(b[k]));
}

function lastStateLine(lineAt, runKept) {
  for (const c of [...runKept].reverse()) {
    const line = (fromTurns(c.record) && lineAt(c.order, 'end')) || lineAt(c.order, 'pre-session');
    if (line) return line;
  }
  return null;
}

function checkUntouched(look, run, runKept) {
  const line = lastStateLine(look.lineAt, runKept);
  if (!line) {
    const now = surfaceFiles(run);
    if (SNAPSHOT.some((k) => (now[k] ?? []).length)) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: no kept cell left a ledger line, yet the run holds memory files`);
    return;
  }
  if (SNAPSHOT.some((k) => (line.surfaces[k] ?? []).some((e) => e.link || e.error))) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its last ledger line lists a link or an unreadable file, whose contents it never hashed`);
  const differ = differingSurfaces(surfaceFiles(run), line.surfaces);
  if (differ.length) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its ${differ.join(', ')} no longer hash to its last ledger line (order ${line.order}), so its carried state is not the state its last kept cell left`);
}

function setupUntouched(look, cutRun, cutKept, step, n) {
  const why = `plan step ${n} stopped before its pre-session snapshot`;
  if (look.venv && Object.values(venvPaths(cutRun.dirs, step.position)).some(exists)) refuse(`the cut-off cell's setup made its venv before the stop, and no snapshot holds its run from before it`);
  const line = lastStateLine(look.lineAt, cutKept);
  if (!line) refuse(`${why}, and its run's last kept cell has no ledger line to check the run against`);
  const home = cutRunHomeMoves(cutRun, Date.parse(line.at), "the cut-off cell's setup");
  if (home.moves.length) refuse(`the cut-off cell's setup wrote ${home.moves.length} new file(s) into its run before the stop, and no snapshot holds the run from before it`);
}

function keptTranscripts(look, kept) {
  return kept.filter((c) => fromTurns(c.record)).flatMap((c) => {
    const projects = path.join(runDirs(look.outDir, c.step.runName ?? c.step.sequence.id, c.step.arm, c.step.seed).claudeConfig, 'projects');
    return [...new Set([c.record.sessionId, c.record.resumeSessionId].filter(Boolean))].flatMap((id) => sessionFiles(projects, id));
  });
}

export function backupPathOf(opts, resumeNo) {
  if (!opts.backupDir) refuse('--backup-dir is needed: the backup goes outside the run folder, where no session reads it');
  if (`${norm(opts.backupDir)}/`.startsWith(`${norm(opts.outDir)}/`)) refuse('--backup-dir lies inside the run folder; put it outside, where no session reads it');
  const unit = path.basename(path.dirname(path.resolve(opts.outDir)));
  return path.join(opts.backupDir, `${unit}-before-resume-${resumeNo}`);
}
const journalOf = (backup) => `${backup}.journal.json`;
const readJournal = (backup) => (fs.existsSync(journalOf(backup)) ? JSON.parse(fs.readFileSync(journalOf(backup), 'utf8')) : null);
function writeJournal(backup, fields) {
  const file = journalOf(backup);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...fields, at: new Date().toISOString() })}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function pendingJournal(opts) {
  const out = opts.outDir;
  const logged = readJsonLines(path.join(out, 'ledger.jsonl')).rows.filter((l) => l.when === 'resume').map((l) => l.resume);
  for (const k of [logged.length + 1, logged.length].filter((x) => x >= 1)) {
    const backup = backupPathOf(opts, k);
    if (!exists(backup) && !exists(journalOf(backup))) continue;
    const journal = readJournal(backup);
    if (!journal) {
      if (k === logged.length) continue;
      refuse(`${backup} exists with no journal; move it away by hand once you have checked it`);
    }
    if (journal.out !== norm(out)) refuse(`${journalOf(backup)} belongs to another run folder`);
    if (journal.phase === 'resumed') {
      if (logged.includes(k)) continue;
      refuse(`${journalOf(backup)} says resume ${k} was applied, yet the ledger has no line for it`);
    }
    return { backup, journal, resumeNo: k, logged: logged.includes(k) };
  }
  return null;
}

function warmupTagOf(out, resumeNo) {
  for (let j = 1; ; j++) {
    const tag = j === 1 ? `.resume-${resumeNo}` : `.resume-${resumeNo}-${j}`;
    if (!exists(path.join(out, `warmup${tag}`))) return tag;
  }
}

const planOf = (p) => ({
  moves: p.moves,
  tails: p.tails,
  abandoned: p.now.abandoned,
});

async function inspect(opts, check, redo = null) {
  const out = opts.outDir;
  const evidence = readEvidence(opts.evidence);
  check('evidence', { sha256: evidence.sha256 });
  if (opts.captureDir && !fs.statSync(opts.captureDir, { throwIfNoEntry: false })?.isDirectory()) refuse(`--capture-dir ${opts.captureDir} is not a folder`);
  if (opts.design !== DESIGNS.r4) refuse('--resume is for round 4 runs (--design r4)');
  const xArms = opts.arms.filter((a) => armSet(a) === 'X');
  if (xArms.length) refuse(`--resume does not rebuild Codex runs (${xArms.join(', ')})`);
  const taughtArms = opts.arms.filter((a) => ARM_TABLE[a].taught !== null);
  if (taughtArms.length) refuse(`arms ${taughtArms.join(', ')} read their taught lessons, which the resume cannot rebuild exactly`);
  if (process.env.CLAUDE_CONFIG_DIR) refuse('CLAUDE_CONFIG_DIR is set in this shell, so hippo\'s hook installer would write there while the resume builds the settings it expects');
  check('arms', { arms: opts.arms });
  const planFile = path.join(out, 'plan.json');
  if (!fs.existsSync(planFile)) refuse(`${planFile} is missing`);
  const steps = opts.planFor(opts.spec, opts.arms, opts.seeds ?? null, opts.waveTwo ?? null, opts.onlySeed ?? null, opts.maxPosition ?? Infinity);
  if (!samePlan(JSON.parse(fs.readFileSync(planFile, 'utf8')), opts.planCells(steps))) refuse('plan.json differs from the plan these flags build; pass the stopped launch\'s own flags');
  check('plan', { cells: steps.length });
  const recordsFile = readJsonLines(path.join(out, 'runs.jsonl'));
  const records = recordsFile.rows;
  const n = keptPrefix(records, opts.planCells(steps));
  if (n === steps.length) refuse('every plan cell has its record; there is nothing to resume');
  check('records', { kept: n, plan: steps.length, tail: recordsFile.tail ? (recordsFile.tail.whole ? 'no-newline' : 'partial') : null });
  const ledgerFile = readJsonLines(path.join(out, 'ledger.jsonl'));
  const resumeLines = ledgerFile.rows.filter((l) => l.when === 'resume');
  const priors = redo?.logged ? resumeLines.filter((l) => l.resume !== redo.resumeNo) : resumeLines;
  const keptSha = sha(JSON.stringify(records));
  if (redo && (redo.journal.step !== n || redo.journal.keptSha !== keptSha)) refuse('the journal names another cut-off cell or other kept records than this run folder holds');
  if (priors.length >= MAX_RESUMES) refuse(`this run has been resumed ${priors.length} times; Amendment N allows at most ${MAX_RESUMES}`);
  const abandonedFile = path.join(out, 'ABANDONED');
  const now = { step: n, evidence, abandoned: redo ? redo.plan.abandoned : (fs.existsSync(abandonedFile) ? fs.readFileSync(abandonedFile, 'utf8').split('\n')[0] : null) };
  if (repeatStop(priors, now)) refuse(`plan step ${n} stopped again with the same cause after resume ${priors.length}; Amendment N does not resume a repeat stop`);
  check('resumes', { prior: priors.length });
  const holder = lockHolder(out);
  if (holder) refuse(`process ${holder.pid} holds ${lockFileOf(out)}; stop nothing yourself, and resume only once it has ended`);
  const live = liveWriters([out, path.dirname(out)], (opts.listProcesses ?? liveProcesses)());
  if (live.length) refuse(`process ${live[0].pid} (${live[0].name || 'unnamed'}) names this run folder in its command line or runs from it; stop nothing yourself, and resume only once it has ended`);
  const entries = walkTree(out);
  const quietMs = opts.quietMs ?? QUIET_MS;
  const newest = Math.max(...entries.filter((e) => e.kind !== 'dir' && e.rel !== 'resume.lock').map(changedAt));
  if (Date.now() - newest < quietMs) refuse(`a file under the run folder changed ${Math.round((Date.now() - newest) / 1000)} s ago; a writer may still be live, so wait ${Math.round(quietMs / 60_000)} quiet minutes`);
  check('live-process', { found: 0, quietMinutes: Math.round(quietMs / 60_000) });
  if (ledgerFile.rows.some((l) => Number.isInteger(l.order) && l.when !== 'resume' && l.order > n)) refuse(`the ledger holds lines past plan step ${n}, so the records were cut, not the run`);
  const lineAt = ledgerIndex(ledgerFile.rows, steps);
  const kept = records.map((record, order) => ({ order, step: steps[order], record }));
  for (const { order, step, record } of kept) {
    if (fromTurns(record) && !lineAt(order, 'end')) refuse(`plan step ${order} (${step.taskId} ${step.arm} seed${step.seed}) has a session record and no end ledger line`);
  }
  check('ledger', { lines: ledgerFile.rows.length, tail: ledgerFile.tail ? 'partial' : null });
  const build = opts.hippoBuild ?? hippoBuild();
  const { claude } = startupTools(opts.claudeBin ?? 'claude', process.env);
  const claudeVersion = sh(`${claude} --version`, os.tmpdir(), process.env).stdout.trim() || null;
  for (const { order, record } of kept) {
    if (record.claudeVersion !== claudeVersion) refuse(`plan step ${order} ran another Claude Code version than this box has`);
    if (record.hippoDistHash !== build.hippoDistHash) refuse(`plan step ${order} ran another hippo dist than this checkout holds`);
    if (record.hippoCommit !== build.hippoCommit) refuse(`plan step ${order} names another hippo commit than the pinned build the resume keeps`);
  }
  check('build', { claudeVersionSame: true, hippoDistHashSame: true, hippoCommitPinned: true });
  const leakedRuns = new Map();
  for (const { step, record } of kept) if (record.invalid === 'leak' && !record.leakFrom) leakedRuns.set(`${step.runName ?? step.sequence.id}|${step.seed}`, { arm: record.arm, position: record.position, taskId: record.taskId });
  for (const { order, step, record } of kept.filter((c) => isLeakFrom(c.record))) {
    if (JSON.stringify(leakedRuns.get(`${step.runName ?? step.sequence.id}|${step.seed}`)) !== JSON.stringify(record.leakFrom)) refuse(`plan step ${order} names a leak that no kept record made`);
  }
  check('leaks', { leakedRuns: leakedRuns.size });
  let setupClean = 0;
  for (const { order, step, record } of kept) {
    if (CARRY_ARMS.has(step.arm) || HIPPO_ARMS.has(step.arm) || !isStaged(record)) continue;
    const line = lineAt(order, 'pre-session');
    if (!line) continue;
    if (!sameInstructions(stubInstructions(path.join(out, 'repo-cache', step.sequence.id), step.t, step.arm), line.surfaces.instructions)) refuse(`plan step ${order}: its setup changed instruction files, so the carry rebuild's baseline is not the runner's`);
    setupClean += 1;
  }
  check('setup-baseline', { cells: setupClean });
  await loadHippo();
  const cutStep = steps[n];
  const cutKey = runKey(cutStep);
  const pre = lineAt(n, 'pre-session');
  const look = {
    outDir: out, cacheDir: path.join(out, 'repo-cache'), lessons: lessonIndex(opts.spec.families ?? []), lineAt, venv: opts.venv ?? null, resumeNo: redo?.resumeNo ?? priors.length + 1, captureDir: opts.captureDir ?? null, hippoJs: opts.hippoJs ?? null,
    shapeCtx: { outDir: out, passEnv: opts.passEnv ?? [], effort: opts.effort, design: opts.design, cacheDir: path.join(out, 'repo-cache'), hookHome: path.join(out, 'hook-home') },
  };
  const cutRunName = cutStep.runName ?? cutStep.sequence.id;
  const cutDirs = runDirs(out, cutRunName, cutStep.arm, cutStep.seed);
  const copyDir = path.join(out, 'snap', cutRunName, cutStep.arm, `seed${cutStep.seed}`, 'pre-session');
  const cutKept = kept.filter((c) => runKey(c.step) === cutKey);
  if (pre) {
    if (!pre.restorable) refuse(`the pre-session snapshot of plan step ${n} is not restorable`);
    if (SNAPSHOT.some((k) => (pre.surfaces[k] ?? []).some((e) => e.link))) refuse(`the pre-session snapshot of plan step ${n} holds a link, whose target's contents it never saved`);
    if (!copyMatchesLine(copyDir, pre, { dirs: cutDirs })) refuse(`the pre-session copy of plan step ${n} does not match its ledger line path for path`);
  }
  if (ledgerFile.rows.some((l) => l.order === n && l.when === 'retry-restore' && l.verified !== true)) refuse(`a usage-limit restore of plan step ${n} failed, which its record would have kept`);
  if (pre && HIPPO_ARMS.has(cutStep.arm) && cutKept.length && !cutKept.some((c) => isStaged(c.record))) refuse(`plan step ${n} ran the first hippo init of its run, so its replay would skip the init its instruction files hold`);
  const cutRawDir = path.join(out, 'raw', cutRunName, cutStep.arm, `seed${cutStep.seed}`);
  const cutAttempts = readJsonLines(path.join(cutRawDir, 'attempts.jsonl')).rows.filter((a) => a.taskId !== undefined);
  const keptAttempts = cutKept.length ? limitHits({ rawDir: cutRawDir }, cutStep.taskId, cutAttempts) : new Set();
  const cut = { order: n, step: cutStep, pre, copyDir, keptAttempts };
  check('cut-off', { ...cellLabel(cutStep), preSession: Boolean(pre), limitAttempts: keptAttempts.size });
  const cutFiles = [...new Set(cutAttempts.filter((a) => a.taskId === cutStep.taskId).map((a) => a.sessionId))].flatMap((id) => sessionFiles(path.join(cutDirs.claudeConfig, 'projects'), id));
  if (scanWorktrees([...keptTranscripts(look, kept), ...cutFiles])) refuse('a transcript names a git worktree; the run\'s list of foreign worktrees lives only in memory and cannot be rebuilt exactly');
  const gits = strayGits(out, entries);
  if (gits.length) refuse(`the run folder holds a git worktree or repo outside a run's work folder (${gits[0].replace(UUID, '<id>')}); the run's list of foreign worktrees cannot be rebuilt exactly`);
  check('worktrees', { found: 0 });
  const liveKeys = [...new Set(steps.slice(n).map(runKey))];
  const rebuilt = new Map();
  const notes = [];
  for (const key of liveKeys) {
    const runKept = kept.filter((c) => runKey(c.step) === key);
    const remaining = steps.slice(n).filter((st) => runKey(st) === key);
    const [runName, , seed] = key.split('|');
    if (!runKept.length) continue;
    const r = rebuildRun(look, { key, kept: runKept, remaining, leaked: leakedRuns.has(`${runName}|${seed}`), cut: key === cutKey ? cut : null });
    checkRunFiles(look, r.run, runKept);
    if (key !== cutKey || !pre) checkUntouched(look, r.run, runKept);
    rebuilt.set(key, r);
    notes.push(...r.notes);
    check('run-state', { run: key, kept: runKept.length });
  }
  const cutRebuilt = rebuilt.get(cutKey);
  if (pre && CARRY_ARMS.has(cutStep.arm)) {
    const init = HIPPO_ARMS.has(cutStep.arm) && !cutRebuilt?.state.initDone ? initReplay(look, cutStep.sequence, cutStep.arm, cutStep.seed, cutRunName, cutStep.t) : null;
    const predicted = predictPreSession(stubInstructions(path.join(look.cacheDir, cutStep.sequence.id), cutStep.t, cutStep.arm), cutRebuilt?.state.changes ?? new Map(), init);
    if (!sameInstructions(predicted.preSession, pre.surfaces.instructions)) refuse(`the rebuilt carry does not give plan step ${n} the instruction files its pre-session ledger line holds`);
    check('cut-off-carry');
  }
  const cutRun = cutRebuilt?.run ?? { runName: cutRunName, arm: cutStep.arm, seed: cutStep.seed, dirs: cutDirs, rawDir: cutRawDir, s: cutStep.sequence };
  if (!pre && cutKept.length) setupUntouched(look, cutRun, cutKept, cutStep, n);
  const sessionRan = cutRebuilt?.state.sessionRan ?? false;
  if (pre && cutKept.length && !sessionRan && ['autoMemory', 'userInstructions'].some((k) => (pre.surfaces[k] ?? []).length)) refuse(`plan step ${n}'s run had no session before it, yet its pre-session line lists memory files`);
  if (pre && !redo) {
    const outside = changedSinceCut(look, entries, cutRun, Date.parse(pre.at), cutStep.taskId);
    if (outside.length) refuse(`${outside.length} file(s) outside the cut-off cell's run changed after it started (first ${outside[0].replace(UUID, '<id>')}); the stop's writes cannot all be placed`);
  }
  const moves = redo ? redo.plan.moves : cutoffPlan(look, cut, cutKept, cutRun, cutAttempts);
  const tails = redo ? redo.plan.tails : { runs: { tail: recordsFile.tail, keepBytes: recordsFile.keepBytes }, ledger: { tail: ledgerFile.tail, keepBytes: ledgerFile.keepBytes } };
  const venvEnds = [];
  if (look.venv) {
    for (const key of new Set(kept.map((c) => runKey(c.step)))) {
      const last = kept.filter((c) => runKey(c.step) === key).at(-1);
      const dirs = runDirs(out, last.step.runName ?? last.step.sequence.id, last.step.arm, last.step.seed);
      if (Object.values(venvPaths(dirs, last.step.position)).some(exists)) venvEnds.push(last);
    }
  }
  const backup = backupPathOf(opts, look.resumeNo);
  const actions = [
    { action: 'backup', to: backup },
    ...[['runs.jsonl', tails.runs], ['ledger.jsonl', tails.ledger]].filter(([, f]) => f.tail).map(([name, f]) => ({ action: f.tail.whole ? 'add-newline' : 'truncate', file: name, keepBytes: f.keepBytes })),
    ...(exists(path.join(out, 'exit.txt')) ? [{ action: 'move-exit', to: `exit-before-resume-${look.resumeNo}.txt` }] : []),
    { action: 'move', count: moves.moves.length, to: relTo(out, moves.dest) },
    { action: 'move-lines', count: moves.lines.reduce((a, m) => a + m.moved.length, 0), files: moves.lines.length },
    ...(moves.restores.length ? [{ action: 'restore-claude-json', count: moves.restores.length }] : []),
    ...(moves.fresh && exists(cutDirs.root) ? [{ action: 'remove-run-root', run: cutKey }] : []),
    ...(!moves.fresh && pre ? [{ action: 'restore-surfaces', run: cutKey }] : []),
    ...venvEnds.map((c) => ({ action: 'finish-venv', run: runKey(c.step), position: c.step.position })),
    { action: 'ledger-resume', resume: look.resumeNo, step: n },
    { action: 'run-steps', from: n, to: steps.length - 1 },
  ];
  for (const note of notes) check('note', { note });
  return { steps, n, kept, records, keptSha, pre, cut, cutKey, cutRun, cutDirs, copyDir, moves, tails, venvEnds, rebuilt, leakedRuns, evidence, now, priors, build, actions, look, notes, backup };
}

function truncateTail(file, f) {
  if (!f.tail) return;
  if (f.tail.whole) {
    const bytes = fs.readFileSync(file);
    if (bytes.length && bytes[bytes.length - 1] !== 0x0a) fs.appendFileSync(file, '\n');
  } else if (fs.statSync(file).size > f.keepBytes) fs.truncateSync(file, f.keepBytes);
}

function freeName(to) {
  if (!exists(to)) return to;
  for (let i = 2; ; i++) if (!exists(`${to}.${i}`)) return `${to}.${i}`;
}

function applyMoves(p) {
  const { dest, moves, restores, lines } = p.moves;
  fs.mkdirSync(dest, { recursive: true });
  for (const [name, f] of [['runs', p.tails.runs], ['ledger', p.tails.ledger]]) if (f.tail && !f.tail.whole) fs.writeFileSync(path.join(dest, `${name}-tail.txt`), f.tail.text);
  for (const m of moves) {
    const to = path.join(dest, m.to);
    if (!exists(m.from)) {
      if (!exists(to)) throw new Error(`a file the plan moves is gone and ${relTo(p.look.outDir, dest)} does not hold it`);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(m.from, freeName(to));
  }
  for (const r of restores) fs.copyFileSync(path.join(dest, r.copyOf), r.to);
  for (const m of lines) {
    fs.writeFileSync(path.join(dest, path.basename(m.file)), `${m.moved.join('\n')}\n`);
    fs.writeFileSync(m.file, m.kept.length ? `${m.kept.join('\n')}\n` : '');
  }
}

function restoreCut(p, light) {
  if (p.moves.fresh) {
    if (exists(p.cutDirs.root)) fs.rmSync(p.cutDirs.root, { recursive: true, force: true, maxRetries: 3 });
    return;
  }
  if (!p.pre) return;
  const step = { ...p.cut.step, order: p.n };
  if (!restoreSurfaces(light, p.cutRun, snapFromLine(light, p.cutRun, p.pre), 'resume-surfaces', step)) throw new Error(`the surfaces of plan step ${p.n} did not restore to their pre-session hashes; the backup holds the stopped state`);
}

function resumeLine(p, opts) {
  const step = p.cut.step;
  return {
    schema: 'z0-ledger/1', runName: step.runName ?? step.sequence.id, sequence: step.sequence.id, arm: step.arm, seed: step.seed, position: step.position, order: p.n, taskId: step.taskId,
    when: 'resume', at: new Date().toISOString(), verified: null, restorable: null, copyErrors: [],
    resume: p.look.resumeNo, step: p.n, evidence: p.evidence, abandoned: p.now.abandoned, kept: p.n, plan: p.steps.length, preSession: Boolean(p.pre),
    cutoffDir: relTo(p.look.outDir, p.moves.dest), moved: p.moves.moves.length, movedLines: p.moves.lines.reduce((a, m) => a + m.moved.length, 0), restoredClaudeJson: p.moves.restores.length,
    truncated: [['runs.jsonl', p.tails.runs], ['ledger.jsonl', p.tails.ledger]].filter(([, f]) => f.tail && !f.tail.whole).map(([name]) => name),
    limitAttempts: p.cut.keptAttempts.size, hippoCommit: p.build.hippoCommit, resumeEntry: { commit: opts.resumeCommit ?? null, resumeOf: opts.resumeOf ?? null }, backup: p.backup, notes: p.notes,
  };
}

function takeLock(out) {
  const file = lockFileOf(out);
  const text = `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`;
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.writeFileSync(file, text, { flag: 'wx' });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const holder = lockHolder(out);
      if (holder) refuse(`process ${holder.pid} holds ${file}; stop nothing yourself, and resume only once it has ended`);
      fs.rmSync(file, { force: true });
    }
  }
  refuse(`another process took ${file} while this one cleared a stale lock`);
}

const bindOf = (out, p) => ({ out: norm(out), step: p.n, keptSha: p.keptSha });

function makeBackup(out, backup, plan, bind, say, opts) {
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  writeJournal(backup, { phase: 'copying', ...bind });
  fs.cpSync(out, backup, { recursive: true, verbatimSymlinks: true, errorOnExist: true, preserveTimestamps: true });
  crashPoint(opts, 'resume-copying');
  const digest = treeDigest(out);
  if (treeDigest(backup) !== digest) throw new Error(`the backup ${backup} does not match the run folder; nothing in the run folder was changed`);
  writeJournal(backup, { phase: 'backed-up', digest, plan, ...bind });
  say({ done: 'backup', to: backup });
  return digest;
}

function rebuiltRuns(ctx, p) {
  const runs = new Map();
  for (const [key, { state }] of p.rebuilt) {
    const st = p.steps.slice(p.n).find((x) => runKey(x) === key);
    const run = runShape(ctx, st.sequence, st.arm, st.seed, st.runName ?? st.sequence.id);
    Object.assign(run, { seenErrors: state.seenErrors, changes: state.changes, taught: state.taught, teachSeen: state.teachSeen, captured: state.captured });
    if (state.initDone) run.initDone = true;
    if (state.sessionRan) run.sessionRan = true;
    runs.set(key, run);
  }
  return runs;
}

function finishVenvs(p, light, opts) {
  const out = opts.outDir;
  for (const c of p.venvEnds) {
    const name = c.step.runName ?? c.step.sequence.id;
    const r = p.rebuilt.get(runKey(c.step))?.run ?? { runName: name, arm: c.step.arm, seed: c.step.seed, s: c.step.sequence, dirs: runDirs(out, name, c.step.arm, c.step.seed), rawDir: path.join(out, 'raw', name, c.step.arm, `seed${c.step.seed}`) };
    const shape = runShape(p.look.shapeCtx, r.s, r.arm, r.seed, r.runName);
    endVenv(light, { ...r, launchEnv: shape.launchEnv, env: taskEnv(shape.launchEnv, venvPaths(r.dirs, c.step.position).venv, opts.venv) }, c.step, { again: true });
  }
}

function expectPreOf(p) {
  if (!p.pre || p.moves.fresh) return null;
  return {
    order: p.n,
    check: (surfaces) => {
      const differ = differingSurfaces(surfaces, p.pre.surfaces, [...SNAPSHOT, 'instructions']);
      if (differ.length) throw new Error(`the replayed pre-session state of plan step ${p.n} differs from its ledger line in ${differ.join(', ')}; no session ran`);
    },
  };
}

async function execute(opts, p, say, pending, staleCopy) {
  const out = opts.outDir;
  if (!process.env[TOKEN_KEY]) refuse('run `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN');
  const bind = bindOf(out, p);
  const unstarted = [...new Map(p.steps.slice(p.n).map((st) => [runKey(st), st])).values()].filter((st) => !p.rebuilt.has(runKey(st)) && runKey(st) !== p.cutKey)
    .map((st) => ({ seq: st.runName ?? st.sequence.id, arm: st.arm, seed: st.seed })).filter((r) => !exists(runDirs(out, r.seq, r.arm, r.seed).root) || listDir(runDirs(out, r.seq, r.arm, r.seed).root).length === 0);
  const plan = pending ? pending.plan : planOf(p);
  let digest = pending?.digest;
  if (pending && treeDigest(p.backup) !== digest) refuse(`${p.backup} no longer matches the digest its journal holds`);
  if (!pending) {
    if (staleCopy) {
      fs.rmSync(p.backup, { recursive: true, force: true, maxRetries: 3 });
      fs.rmSync(journalOf(p.backup), { force: true });
    }
    digest = makeBackup(out, p.backup, plan, bind, say, opts);
  }
  crashPoint(opts, 'resume-backed-up');
  if (unstarted.length) checkHomes({ outDir: out, runs: unstarted, passEnv: opts.passEnv ?? [] });
  const ctx = await openContext({ ...opts, warmupTag: warmupTagOf(out, p.look.resumeNo) });
  if (p.kept.length && ctx.claudeVersion !== p.kept[0].record.claudeVersion) throw new Error('Claude Code now reports another version than the kept records');
  writeJournal(p.backup, { phase: 'applying', digest, plan, ...bind });
  opts.touched = true;
  truncateTail(path.join(out, 'runs.jsonl'), p.tails.runs);
  truncateTail(path.join(out, 'ledger.jsonl'), p.tails.ledger);
  if (exists(path.join(out, 'exit.txt'))) fs.renameSync(path.join(out, 'exit.txt'), freeName(path.join(out, `exit-before-resume-${p.look.resumeNo}.txt`)));
  if (pending && exists(path.join(out, 'ABANDONED'))) {
    fs.mkdirSync(p.moves.dest, { recursive: true });
    fs.renameSync(path.join(out, 'ABANDONED'), freeName(path.join(p.moves.dest, 'ABANDONED')));
  }
  applyMoves(p);
  crashPoint(opts, 'resume-moved');
  const light = { snapDir: path.join(out, 'snap'), ledgerFile: path.join(out, 'ledger.jsonl'), log: opts.log ?? console.log, removeTree: opts.removeTree ?? null, venv: opts.venv ?? null };
  restoreCut(p, light);
  finishVenvs(p, light, opts);
  if (!readJsonLines(light.ledgerFile).rows.some((l) => l.when === 'resume' && l.resume === p.look.resumeNo)) fs.appendFileSync(light.ledgerFile, `${JSON.stringify(resumeLine(p, opts))}\n`);
  crashPoint(opts, 'resume-logged');
  writeJournal(p.backup, { phase: 'resumed', digest, ...bind });
  opts.started = true;
  say({ done: 'ledger-resume', resume: p.look.resumeNo });
  ctx.records.push(...p.records);
  for (const [k, v] of p.leakedRuns) ctx.leakedRuns.set(k, v);
  const last = p.steps[p.n - 1];
  if (last) ctx.progress.last = `step ${p.n - 1}: ${last.runName ?? last.sequence.id} ${last.taskId} ${last.arm} seed${last.seed}`;
  const runs = rebuiltRuns(ctx, p);
  dumpState(ctx, runs, p.n - 1);
  if (p.cut.keptAttempts.size) ctx.attemptFrom = new Map([[`${p.cutRun.runName}|${p.cutRun.arm}|${p.cutRun.seed}|${p.cut.step.taskId}|session`, p.cut.keptAttempts.size + 1]]);
  ctx.expectPre = expectPreOf(p);
  say({ done: 'state', runs: runs.size, from: p.n });
  return runSteps(ctx, p.steps, { runs, from: p.n });
}

export async function resumeRun(opts) {
  const say = printerOf(opts);
  let locked = false;
  try {
    if (!opts.dryRun) {
      takeLock(opts.outDir);
      locked = true;
    }
    const pending = pendingJournal(opts);
    if (pending) say({ check: 'journal', ok: true, phase: pending.journal.phase, resume: pending.resumeNo });
    const copying = pending?.journal.phase === 'copying';
    const redo = pending && !copying ? { plan: pending.journal.plan, resumeNo: pending.resumeNo, logged: pending.logged, journal: pending.journal } : null;
    const p = await inspect(opts, (name, fields = {}) => say({ check: name, ok: true, ...fields }), redo);
    for (const a of p.actions) say(a);
    if (opts.dryRun) return null;
    return await execute(opts, p, say, redo ? pending.journal : null, copying);
  } catch (err) {
    if (err instanceof ResumeRefusal) say({ check: 'refused', ok: false, reason: err.message });
    if (locked && !opts.touched) fs.rmSync(lockFileOf(opts.outDir), { force: true });
    throw err;
  }
}
