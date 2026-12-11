import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ARM_TABLE, CARRY_ARMS, HIPPO_ARMS, TOKEN_KEY, armSet, isRound4Design, startupTools, taskEnv, writeHippoShim } from './arms.mjs';
import { writeFileAtomic } from './atomic-write.mjs';
import { REPO, sh } from './exec.mjs';
import { ancestorInstructionFiles, checkHomes, runDirs, venvPaths } from './homes.mjs';
import { logVerdict } from './g1-pins.mjs';
import { lessonIndex } from './lessons.mjs';
import { distDifferences, hippoBuild } from './pins.mjs';
import { sessionFiles } from './records.mjs';
import { loadHippo, openContext, runShape, settingsText } from './runs.mjs';
import { RESTORABLE, RESTORE_ONLY, copyMatchesLine, restoreSurfaces, snapFromLine, surfaceFiles } from './surfaces.mjs';
import { endVenv, runSteps } from './task.mjs';
import { stubRefOf } from './workspace.mjs';
import { appendLine, crashPoint, dumpState } from './run-state.mjs';
import {
  ResumeRefusal, cellLabel, fromTurns, initReplay, isLeakFrom, isStaged, ledgerIndex, predictPreSession, readJsonLines, rebuildRun, refuse, runKey, sameInstructions, scanWorktrees, stubInstructions,
} from './resume-state.mjs';
import { CAUSES, NOT_RESUMED, causeOf, holdLock, lockHeld, reconcileAttempts, repairTail, repeatStop, sameShim, tailPlan, writerWords } from './resume-guard.mjs';
import { applyHomeRestores, findCheckpoint, homePlan } from './resume-home.mjs';
import { setupBaselines } from './resume-probe.mjs';
import {
  ACCEPTED_NAME, LOCK_NAME, backupPathOf, checkRedo, makeBackup, norm, ownMatcher, pendingJournal, priorArtefacts, priorResumes, resumeOwn, treeDigest, walkTree, writeJournal,
} from './resume-backup.mjs';

export { backupPathOf, treeDigest } from './resume-backup.mjs';
export { causeOf, repeatStop } from './resume-guard.mjs';

export const MAX_RESUMES = 2;
export const QUIET_MS = 20 * 60_000;
const EVIDENCE_HEAD = 500;
const SNAPSHOT = [...RESTORABLE, ...RESTORE_ONLY];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (p) => p.split('\\').join('/');
const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const relTo = (root, abs) => slash(path.relative(root, abs));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const SAY_KEYS = new Set([
  'check', 'ok', 'code', 'done', 'action', 'count', 'sha256', 'arms', 'cells', 'kept', 'plan', 'tail', 'prior', 'found', 'lines', 'claudeVersionSame', 'hippoDistHashSame',
  'hippoCommitPinned', 'leakedRuns', 'sequence', 'taskId', 'arm', 'seed', 'position', 'invalid', 'preSession', 'run', 'runs', 'from', 'to', 'resume', 'step', 'note',
  'file', 'keepBytes', 'limitAttempts', 'phase', 'quietMinutes', 'files', 'tasks', 'cause', 'checkpoint', 'restores',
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
    if (r.status !== 0) refuse(`cannot list processes to check for a live writer on this --out: ${r.stderr}`, 'process-list');
    return r.stdout.split('\n').filter(Boolean).map((l) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
      return { pid: Number(m?.[1]), ppid: Number(m?.[2]), name: '', commandLine: m?.[3] ?? '', exe: '' };
    });
  }
  const query = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  if (r.status !== 0) refuse(`cannot list processes to check for a live writer on this --out: ${r.stderr.trim()}`, 'process-list');
  const parsed = r.stdout.trim() ? JSON.parse(r.stdout) : [];
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name ?? '', commandLine: p.CommandLine ?? '', exe: p.ExecutablePath ?? '' }));
}

export function liveWriters(paths, processes, self = process.pid) {
  const wants = paths.map(norm);
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const mine = new Set([self]);
  for (let p = byPid.get(self)?.ppid; p && byPid.has(p) && !mine.has(p); p = byPid.get(p).ppid) mine.add(p);
  return writerWords(processes.filter((p) => !mine.has(p.pid)), wants);
}

const lockFileOf = (out) => path.join(out, LOCK_NAME);

export function keptPrefix(records, cells) {
  if (records.length > cells.length) refuse(`runs.jsonl holds ${records.length} records and plan.json ${cells.length} cells`, 'records-over-plan');
  records.forEach((r, i) => {
    const c = cells[i];
    for (const k of ['seed', 'position', 'arm', 'sequence', 'taskId']) {
      if (r[k] !== c[k]) refuse(`record ${i + 1} is not plan cell ${i} (${c.sequence} ${c.taskId} ${c.arm} seed${c.seed} position ${c.position}), so the records are not a prefix of plan.json`, 'records-not-prefix');
    }
  });
  return records.length;
}

export function samePlan(onDisk, rebuilt) {
  return JSON.stringify(onDisk) === JSON.stringify(rebuilt);
}

function readEvidence(file) {
  if (!file || !fs.existsSync(file)) refuse(`the evidence file ${file} does not exist; write the stop's error text and the watchdog lines into it first`, 'evidence-missing');
  const bytes = fs.readFileSync(file);
  if (bytes.length === 0) refuse(`the evidence file ${file} is empty`, 'evidence-empty');
  const text = bytes.toString('utf8');
  const cause = causeOf(text);
  if (!cause) refuse(`the evidence file ${file} has no "Cause:" line; name the stop's cause on one line, so a repeat stop can be told`, 'evidence-no-cause');
  if (!cause.code) refuse(`the evidence file's "Cause:" line must start with one of: ${[...CAUSES, ...NOT_RESUMED].join(', ')}`, 'evidence-cause-code');
  if (NOT_RESUMED.includes(cause.code)) refuse('the evidence names a stop by the operator or the founder, which Amendment N does not resume', 'not-resumable');
  return { sha256: sha(bytes), head: text.slice(0, EVIDENCE_HEAD), cause: cause.text, causeCode: cause.code };
}

const changedAt = (e) => Math.max(e.mtimeMs, e.birthtimeMs);

const belongsTo = (taskId, others) => (name) => name.startsWith(`${taskId}.`) && !others.some((o) => o.startsWith(`${taskId}.`) && name.startsWith(`${o}.`));

function filesUnder(abs) {
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isDirectory()) return fs.readdirSync(abs).flatMap((n) => filesUnder(path.join(abs, n)));
  return [{ abs, born: st.birthtimeMs, mtime: st.mtimeMs }];
}

const checkpointSessions = (ckpt) => (ckpt?.files ?? []).map((f) => f.path.split('/')).filter((s) => s[0] === 'claude-config' && s[1] === 'projects' && s.length > 3 && s[3] !== 'memory').map((s) => s[3].replace(/.jsonl$/, ''));

export function transcriptMoves(look, cutRun, cut, kept, attempts, preAt) {
  const projects = path.join(cutRun.dirs.claudeConfig, 'projects');
  const keptTasks = new Set(kept.map((c) => c.step.taskId));
  const keptIds = new Set([...attempts.filter((a) => keptTasks.has(a.taskId)).map((a) => a.sessionId), ...kept.flatMap((c) => [c.record.sessionId, c.record.resumeSessionId]).filter(Boolean), ...[...cut.keptAttempts].map((a) => a.sessionId), ...checkpointSessions(cut.checkpoint)]);
  const cellCuts = path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`);
  const keptPositions = new Set(kept.map((c) => String(c.step.position)));
  for (const d of listDir(cellCuts).filter((d) => keptPositions.has(d.split('-')[0]))) {
    for (const folder of listDir(path.join(cellCuts, d, 'projects'))) for (const name of listDir(path.join(cellCuts, d, 'projects', folder))) keptIds.add(name.replace(/\.jsonl$/, ''));
  }
  const cutIds = new Set(attempts.filter((a) => a.taskId === cut.step.taskId && !cut.keptAttempts.has(a)).map((a) => a.sessionId));
  for (const id of cutIds) if (keptIds.has(id)) refuse('a session is named by the cut-off cell and by a kept cell', 'session-shared');
  const moves = [];
  for (const folder of listDir(projects)) {
    const dir = path.join(projects, folder);
    if (!fs.lstatSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).filter((n) => n !== 'memory')) {
      const id = name.replace(/\.jsonl$/, '');
      let move = cutIds.has(id);
      if (!move && !keptIds.has(id)) {
        const born = filesUnder(path.join(dir, name)).map((f) => f.born >= preAt);
        if (born.some(Boolean) && !born.every(Boolean)) refuse(`a transcript in project folder ${folder} has files from before and after the cut-off cell started; it cannot be placed`, 'transcript-split');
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
  const skipRel = (rel) => ['work', 'venv', 'settle.log', 'hippo-home', 'claude-config/projects', 'claude-config/CLAUDE.md', 'claude-config/rules', 'codex-home/memories', 'codex-home/AGENTS.md', 'codex-home/AGENTS.override.md'].includes(rel);
  const moves = [];
  const restores = [];
  const changed = [];
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (skipRel(childRel)) continue;
      const st = fs.lstatSync(childAbs);
      if (st.birthtimeMs >= preAt) moves.push({ from: childAbs, to: childRel, rel: childRel });
      else if (st.isDirectory() && !st.isSymbolicLink()) {
        if (childRel === 'scratch' && st.mtimeMs > preAt) changed.push(childRel);
        walk(childAbs, childRel);
      } else if (st.mtimeMs > preAt) changed.push(childRel);
    }
  };
  walk(root, '');
  if (changed.length) refuse(`${who} changed ${changed.length} file(s) of its run that held content before it started (first ${changed[0].replace(UUID, '<id>')}); what they held cannot be rebuilt`, 'home-changed');
  if (moves.some((m) => m.rel === CLAUDE_JSON)) {
    const files = moves.flatMap((m) => filesUnder(m.from).map((f) => ({ rel: f.abs === m.from ? m.rel : `${m.rel}/${slash(path.relative(m.from, f.abs))}`, birthtimeMs: f.born, mtimeMs: f.mtime })));
    const backups = files.filter((f) => CLAUDE_JSON_BACKUP.test(f.rel)).sort((a, b) => a.birthtimeMs - b.birthtimeMs);
    if (!backups.length || backups[0].mtimeMs > preAt) refuse('the cut-off session rewrote claude-config/.claude.json and left no backup of the file it held before', 'claude-json-no-backup');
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

const outermost = (moves) => {
  const keys = moves.map((m) => norm(m.from));
  return moves.filter((m, i) => !keys.some((k, j) => (k === keys[i] ? j < i : keys[i].startsWith(`${k}/`))));
};

export function ancestorMoves(look, cut, cutRun, boundary) {
  const ancestors = ancestorInstructionFiles(path.dirname(cutRun.dirs.work), { stopAt: look.outDir });
  const born = (f) => fs.statSync(f).birthtimeMs;
  const noted = fs.existsSync(path.join(cutRun.rawDir, `${cut.step.taskId}.ancestor.txt`));
  if (cut.keptAttempts.size && (noted || (cut.pre && ancestors.some((f) => born(f) >= Date.parse(cut.pre.at) && born(f) < boundary)))) {
    refuse('a kept usage-limit attempt left an instruction file above its work folder, which the stopped run noted at its retry and a replay would note before its session', 'ancestor-kept-attempt');
  }
  const moves = ancestors.filter((f) => born(f) >= boundary).map((f) => ({ from: f, to: path.join('ancestors', path.relative(look.outDir, f)) }));
  if (cut.followUp && moves.length) refuse('the cut-off cell left an instruction file above its work folder in its follow-up turn, which the stopped run would note at its next reset', 'ancestor-follow-up');
  return moves;
}

export function checkpointBound(rows, pre, lastKept, n) {
  const between = rows.filter((l) => l.order > lastKept && l.order < n && typeof l.at === 'string').map((l) => Date.parse(l.at));
  if (between.length) return Math.max(...between);
  if (pre) return Date.parse(pre.at);
  if (lastKept < n - 1) refuse(`no ledger line lies between the cut-off run's last kept cell (order ${lastKept}) and plan step ${n}, so the time its checkpoint must come before is unknown`, 'checkpoint-unbounded');
  return null;
}

function cutoffPlan(look, cut, kept, cutRun, attempts) {
  const step = cut.step;
  const dest = path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`, `resume-${look.resumeNo}`);
  if (exists(dest)) refuse(`${relTo(look.outDir, dest)} already exists`, 'cutoff-dir-exists');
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
    const home = cut.checkpoint ? homePlan(cutRun.dirs.root, cut.checkpoint, { boundary, keptAttempts: cut.keptAttempts.size > 0 }) : cutRunHomeMoves(cutRun, boundary);
    moves.push(...home.moves);
    restores = home.restores;
  }
  if (boundary !== null) moves.push(...ancestorMoves(look, cut, cutRun, boundary));
  moves.splice(0, moves.length, ...outermost(moves));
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

function changedSinceCut(look, entries, cutRun, preAt, taskId, ownPrior) {
  const own = [relTo(look.outDir, cutRun.dirs.root), relTo(look.outDir, cutRun.rawDir), relTo(look.outDir, path.join(look.outDir, 'grading', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`)),
    relTo(look.outDir, path.join(look.outDir, 'cutoffs', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`)), relTo(look.outDir, path.join(look.outDir, 'snap', cutRun.runName, cutRun.arm, `seed${cutRun.seed}`))];
  const loose = new Set(['ledger.jsonl', 'runs.jsonl', 'exit.txt', 'ABANDONED', LOCK_NAME, ACCEPTED_NAME]);
  const seq = cutRun.s.id;
  const ref = stubRefOf(seq, { id: taskId }, cutRun.arm);
  const ownRef = (rel) => rel.startsWith(`repo-cache/${seq}/`) && rel.endsWith(`/${ref}`);
  const cacheObject = (rel) => rel.startsWith(`repo-cache/${seq}/.git/objects/`) && /\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(rel);
  const prior = ownMatcher(ownPrior);
  return entries.filter((e) => e.kind !== 'dir' && changedAt(e) > preAt && !loose.has(e.rel) && !ownRef(e.rel) && !cacheObject(e.rel) && !prior(e.rel, changedAt(e)) && !own.some((p) => e.rel === p || e.rel.startsWith(`${p}/`))).map((e) => e.rel);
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
  if (names(keys) !== names(last.envKeys)) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: this shell gives the arm other env names than its last record holds`, 'env-names');
  if (!fs.existsSync(shape.settingsFile) || expectedSettings(look.shapeCtx, run.arm) !== fs.readFileSync(shape.settingsFile, 'utf8')) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its settings file differs from what this checkout writes`, 'settings-differ');
  if (!HIPPO_ARMS.has(run.arm)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z0-resume-files-'));
  try {
    writeHippoShim(path.join(tmp, 'bin'), look.outDir, ARM_TABLE[run.arm].shim, look.hippoJs);
    const embedded = [look.outDir, process.execPath, look.hippoJs];
    for (const name of fs.readdirSync(path.join(tmp, 'bin'))) {
      const have = path.join(run.dirs.bin, name);
      if (!fs.existsSync(have) || !sameShim(fs.readFileSync(have, 'utf8'), fs.readFileSync(path.join(tmp, 'bin', name), 'utf8'), embedded)) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its hippo shim ${name} differs from what this checkout writes`, 'shim-differs');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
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
    if (SNAPSHOT.some((k) => (now[k] ?? []).length)) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: no kept cell left a ledger line, yet the run holds memory files`, 'memory-no-ledger');
    return;
  }
  if (SNAPSHOT.some((k) => (line.surfaces[k] ?? []).some((e) => e.link || e.error))) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its last ledger line lists a link or an unreadable file, whose contents it never hashed`, 'ledger-link');
  const differ = differingSurfaces(surfaceFiles(run), line.surfaces);
  if (differ.length) refuse(`run ${run.runName} ${run.arm} seed${run.seed}: its ${differ.join(', ')} no longer hash to its last ledger line (order ${line.order}), so its carried state is not the state its last kept cell left`, 'surfaces-differ');
}

function setupUntouched(look, cutRun, cutKept, step, n, checkpoint) {
  const why = `plan step ${n} stopped before its pre-session snapshot`;
  if (look.venv && Object.values(venvPaths(cutRun.dirs, step.position)).some(exists)) refuse('the cut-off cell\'s setup made its venv before the stop, and no snapshot holds its run from before it', 'setup-venv');
  const line = lastStateLine(look.lineAt, cutKept);
  if (!line) refuse(`${why}, and its run's last kept cell has no ledger line to check the run against`, 'setup-no-ledger');
  const home = checkpoint ? homePlan(cutRun.dirs.root, checkpoint, { boundary: Date.parse(line.at), keptAttempts: false }) : cutRunHomeMoves(cutRun, Date.parse(line.at), "the cut-off cell's setup");
  const wrote = home.moves.length + (checkpoint ? home.restores.length : 0);
  if (wrote) refuse(`the cut-off cell's setup wrote ${wrote} file(s) into its run before the stop, and no snapshot holds the run from before it`, 'setup-wrote');
}

function keptTranscripts(look, kept) {
  return kept.filter((c) => fromTurns(c.record)).flatMap((c) => {
    const projects = path.join(runDirs(look.outDir, c.step.runName ?? c.step.sequence.id, c.step.arm, c.step.seed).claudeConfig, 'projects');
    return [...new Set([c.record.sessionId, c.record.resumeSessionId].filter(Boolean))].flatMap((id) => sessionFiles(projects, id));
  });
}

function warmupTagOf(out, resumeNo) {
  for (let j = 1; ; j++) {
    const tag = j === 1 ? `.resume-${resumeNo}` : `.resume-${resumeNo}-${j}`;
    if (!exists(path.join(out, `warmup${tag}`))) return tag;
  }
}

export function hippoJsOf(opts, priors, repo = REPO) {
  const first = priors.find((l) => l.resumeEntry?.resumeOf);
  if (!first) return opts.hippoJs ?? null;
  const js = first.resumeEntry.hippoJs ?? path.join(first.resumeEntry.resumeOf, 'bin', 'hippo.js');
  if (!fs.existsSync(js)) refuse('the run\'s hippo shims name the hippo.js of its first resume\'s stopped checkout, which is gone; put that checkout back first', 'hippo-js-missing');
  const root = path.dirname(path.dirname(js));
  const drift = ['dist', 'bin'].flatMap((d) => distDifferences(path.join(root, d), path.join(repo, d)));
  if (drift.length) refuse('the hippo build the run\'s shims load is not this checkout\'s hippo build', 'hippo-js-build');
  return js;
}

const SURFACE_RELS = ['claude-config/CLAUDE.md', 'claude-config/rules', 'codex-home/memories', 'codex-home/AGENTS.md', 'codex-home/AGENTS.override.md', 'hippo-home', 'work/.hippo'];

export function ownOfResume(out, p) {
  const cutRel = relTo(out, p.cutRun.dirs.root);
  const venvOwn = p.venvEnds.flatMap((c) => {
    const name = c.step.runName ?? c.step.sequence.id;
    const raw = relTo(out, path.join(out, 'raw', name, c.step.arm, `seed${c.step.seed}`));
    return [{ prefix: relTo(out, path.join(runDirs(out, name, c.step.arm, c.step.seed).root, 'venv')) }, { prefix: `${raw}/${c.step.taskId}.venv.txt` }, { prefix: `${raw}/${c.step.taskId}.venv-remove.txt` }];
  });
  return [
    ...resumeOwn(p.look.resumeNo), { prefix: 'exit.txt' }, { prefix: 'ABANDONED' }, { prefix: 'runs.jsonl' }, { prefix: 'ledger.jsonl' }, { re: '^repo-cache/[^/]+/\\.git/objects/' },
    ...p.moves.lines.map((m) => ({ prefix: relTo(out, m.file) })), ...p.moves.restores.map((r) => ({ prefix: relTo(out, r.to) })),
    ...(p.moves.fresh ? [{ prefix: cutRel }] : [...SURFACE_RELS.map((s) => ({ prefix: `${cutRel}/${s}` })), { re: `^${escapeRe(cutRel)}/claude-config/projects/[^/]+/memory(/|$)` }]),
    ...venvOwn,
    ...p.unstarted.map((r) => ({ prefix: relTo(out, runDirs(out, r.seq, r.arm, r.seed).root) })),
  ];
}

const unstartedOf = (p, out) => [...new Map(p.steps.slice(p.n).map((st) => [runKey(st), st])).values()].filter((st) => !p.rebuilt.has(runKey(st)) && runKey(st) !== p.cutKey)
  .map((st) => ({ seq: st.runName ?? st.sequence.id, arm: st.arm, seed: st.seed })).filter((r) => !exists(runDirs(out, r.seq, r.arm, r.seed).root) || listDir(runDirs(out, r.seq, r.arm, r.seed).root).length === 0);

const planOf = (p, out) => ({
  unstarted: p.unstarted,
  moves: p.moves,
  tails: { runs: tailPlan(path.join(out, 'runs.jsonl'), p.tails.runs), ledger: tailPlan(path.join(out, 'ledger.jsonl'), p.tails.ledger) },
  abandoned: p.now.abandoned,
  own: ownOfResume(out, p),
});

function checkFlags(opts, check) {
  if (opts.captureDir && !fs.statSync(opts.captureDir, { throwIfNoEntry: false })?.isDirectory()) refuse(`--capture-dir ${opts.captureDir} is not a folder`, 'capture-dir');
  if (!isRound4Design(opts.design)) refuse('--resume is for round 4 and 5 runs (--design r4 or r5)', 'design');
  const xArms = opts.arms.filter((a) => armSet(a) === 'X');
  if (xArms.length) refuse(`--resume does not rebuild Codex runs (${xArms.join(', ')})`, 'codex-arms');
  const taughtArms = opts.arms.filter((a) => ARM_TABLE[a].taught !== null);
  if (taughtArms.length) refuse(`arms ${taughtArms.join(', ')} read their taught lessons, which the resume cannot rebuild exactly`, 'taught-arms');
  // S3 writes its memory after the commit its bundle keeps as final, and no resume test covers rebuilding that carry yet.
  const refArms = opts.arms.filter((a) => ARM_TABLE[a].refMemory !== null);
  if (refArms.length) refuse(`arms ${refArms.join(', ')} append follow-ups after the final check, which the resume cannot rebuild exactly`, 'ref-memory-arms');
  if (process.env.CLAUDE_CONFIG_DIR) refuse('CLAUDE_CONFIG_DIR is set in this shell, so hippo\'s hook installer would write there while the resume builds the settings it expects', 'claude-config-dir');
  check('arms', { arms: opts.arms });
}

function checkQuiet(opts, out, check) {
  if (opts.dryRun && lockHeld(lockFileOf(out))) refuse(`another process holds ${lockFileOf(out)}; stop nothing yourself, and resume only once it has ended`, 'lock-held');
  const live = liveWriters([out, path.dirname(out)], (opts.listProcesses ?? liveProcesses)());
  if (live.length) refuse(`process ${live[0].pid} (${live[0].name || 'unnamed'}) names this run folder in its command line or runs from it; stop nothing yourself, and resume only once it has ended`, 'live-writer');
  const entries = walkTree(out);
  const quietMs = opts.quietMs ?? QUIET_MS;
  const newest = Math.max(...entries.filter((e) => e.kind !== 'dir' && e.rel !== LOCK_NAME && e.rel !== ACCEPTED_NAME).map(changedAt));
  if (Date.now() - newest < quietMs) refuse(`a file under the run folder changed ${Math.round((Date.now() - newest) / 1000)} s ago; a writer may still be live, so wait ${Math.round(quietMs / 60_000)} quiet minutes`, 'not-quiet');
  check('live-process', { found: 0, quietMinutes: Math.round(quietMs / 60_000) });
  return entries;
}

function checkBuild(opts, kept, check) {
  const build = opts.hippoBuild ?? hippoBuild();
  const { claude } = startupTools(opts.claudeBin ?? 'claude', process.env);
  const claudeVersion = sh(`${claude} --version`, os.tmpdir(), process.env).stdout.trim() || null;
  for (const { order, record } of kept) {
    if (record.claudeVersion !== claudeVersion) refuse(`plan step ${order} ran another Claude Code version than this box has`, 'claude-version');
    if (record.hippoDistHash !== build.hippoDistHash) refuse(`plan step ${order} ran another hippo dist than this checkout holds`, 'hippo-dist');
    if (record.hippoCommit !== build.hippoCommit) refuse(`plan step ${order} names another hippo commit than the pinned build the resume keeps`, 'hippo-commit');
  }
  check('build', { claudeVersionSame: true, hippoDistHashSame: true, hippoCommitPinned: true });
  return build;
}

function checkSetupBaselines(look, kept, liveKeys, leakedRuns, redo, check) {
  let clean = 0;
  for (const { order, step, record } of kept) {
    if (CARRY_ARMS.has(step.arm) || HIPPO_ARMS.has(step.arm) || !isStaged(record)) continue;
    const line = look.lineAt(order, 'pre-session');
    if (!line) continue;
    if (!sameInstructions(stubInstructions(path.join(look.outDir, 'repo-cache', step.sequence.id), step.t, step.arm), line.surfaces.instructions)) refuse(`plan step ${order}: its setup changed instruction files, so the carry rebuild's baseline is not the runner's`, 'setup-baseline');
    clean += 1;
  }
  const carried = redo ? [] : kept.filter((c) => CARRY_ARMS.has(c.step.arm) && isStaged(c.record) && liveKeys.includes(runKey(c.step)) && !leakedRuns.has(`${c.step.runName ?? c.step.sequence.id}|${c.step.seed}`));
  const tasks = setupBaselines(look, carried);
  check('setup-baseline', { cells: clean + carried.length, tasks });
}

export function checkPre(n, pre, copyDir, cutDirs, ledgerRows, cutStep, cutKept) {
  if (pre) {
    if (!pre.restorable) refuse(`the pre-session snapshot of plan step ${n} is not restorable`, 'pre-unrestorable');
    if (SNAPSHOT.some((k) => (pre.surfaces[k] ?? []).some((e) => e.link))) refuse(`the pre-session snapshot of plan step ${n} holds a link, whose target's contents it never saved`, 'pre-link');
    if (!copyMatchesLine(copyDir, pre, { dirs: cutDirs })) refuse(`the pre-session copy of plan step ${n} does not match its ledger line path for path`, 'pre-copy');
  }
  if (ledgerRows.some((l) => l.order === n && l.when === 'retry-restore' && l.verified !== true)) refuse(`a usage-limit restore of plan step ${n} failed, which its record would have kept`, 'retry-restore-failed');
  if (ledgerRows.some((l) => l.order === n && l.when === 'resume-restore' && l.verified !== true)) refuse(`a usage-limit restore of plan step ${n}'s follow-up turn failed, which its record would have kept`, 'resume-restore-failed');
  if (ledgerRows.some((l) => l.order === n && l.when === 'resume-restore') && !ledgerRows.some((l) => l.order === n && l.when === 'pre-resume' && l.restorable === true)) refuse(`the follow-up snapshot of plan step ${n} is not restorable, so its usage-limit restores may not have put its surfaces back`, 'pre-resume-unrestorable');
  if (ledgerRows.some((l) => l.order === n && l.when === 'retry-restore')) refuse(`a usage-limit retry restore of plan step ${n} ran, and whether it ended without an error, which its record keeps, is not in the ledger`, 'retry-restore-unknown');
  if (pre && HIPPO_ARMS.has(cutStep.arm) && cutKept.length && !cutKept.some((c) => isStaged(c.record))) refuse(`plan step ${n} ran the first hippo init of its run, so its replay would skip the init its instruction files hold`, 'first-hippo-init');
}

function venvEndsOf(look, kept) {
  if (!look.venv) return [];
  const ends = [];
  for (const key of new Set(kept.map((c) => runKey(c.step)))) {
    const last = kept.filter((c) => runKey(c.step) === key).at(-1);
    const dirs = runDirs(look.outDir, last.step.runName ?? last.step.sequence.id, last.step.arm, last.step.seed);
    if (Object.values(venvPaths(dirs, last.step.position)).some(exists)) ends.push(last);
  }
  return ends;
}

const REQUEST_LOG = /^(.+)\.(?:session|resume)\d+\.requests\.jsonl$/;

export function checkCutoffPins(pins, rawDir, step, attempts) {
  const row = ARM_TABLE[step.arm];
  if (row?.tool !== 'claude-code') return;
  if (!pins || typeof pins[row.pinKey] !== 'string' || pins[row.pinKey] === '') refuse('the pins of the cut-off cell\'s arm are not known, so whether the attempts the resume moves aside were on them cannot be told', 'cutoff-pins-unknown');
  const pinned = { model: pins[row.pinKey], effort: pins.effort };
  const named = attempts.filter((a) => a.taskId === step.taskId).map((a) => (typeof a.logFile === 'string' && a.logFile !== '' ? a.logFile.split(/[\\/]/).pop() : null));
  const known = new Set(named);
  const stray = listDir(rawDir).filter((f) => REQUEST_LOG.exec(f)?.[1] === step.taskId && !known.has(f));
  for (const name of [...named, ...stray]) {
    const file = name === null ? null : path.join(rawDir, name);
    if (logVerdict(file !== null && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, pinned) !== null) refuse('an attempt of the cut-off cell that the resume moves aside is off its pins or has no whole request log, which the read would void', 'cutoff-off-pin');
  }
}

export function redoAttempts(opts, redo, out, rawDir, taskId) {
  const want = redo.journal.keptAttempts ?? [];
  const saved = readJsonLines(path.join(backupPathOf(opts, redo.resumeNo), path.relative(out, rawDir), 'attempts.jsonl')).rows;
  const kept = new Set(saved.filter((a) => a.taskId === taskId && want.includes(`${a.kind}|${a.attempt}`)));
  if (kept.size !== want.length) refuse('the backup does not hold the kept usage-limit attempts its journal names', 'journal-attempts');
  return kept;
}

async function inspect(opts, check, redo = null) {
  const out = opts.outDir;
  const evidence = readEvidence(opts.evidence);
  check('evidence', { sha256: evidence.sha256, cause: evidence.causeCode });
  checkFlags(opts, check);
  const planFile = path.join(out, 'plan.json');
  if (!fs.existsSync(planFile)) refuse(`${planFile} is missing`, 'plan-missing');
  const steps = opts.planFor(opts.spec, opts.arms, opts.seeds ?? null, opts.waveTwo ?? null, opts.onlySeed ?? null, opts.maxPosition ?? Infinity);
  if (!samePlan(JSON.parse(fs.readFileSync(planFile, 'utf8')), opts.planCells(steps))) refuse('plan.json differs from the plan these flags build; pass the stopped launch\'s own flags', 'plan-differs');
  check('plan', { cells: steps.length });
  const recordsFile = readJsonLines(path.join(out, 'runs.jsonl'));
  const records = recordsFile.rows;
  const n = keptPrefix(records, opts.planCells(steps));
  if (n === steps.length) refuse('every plan cell has its record; there is nothing to resume', 'nothing-to-resume');
  check('records', { kept: n, plan: steps.length, tail: recordsFile.tail ? (recordsFile.tail.whole ? 'no-newline' : 'partial') : null });
  const ledgerFile = readJsonLines(path.join(out, 'ledger.jsonl'));
  const resumeLines = ledgerFile.rows.filter((l) => l.when === 'resume');
  const priors = redo?.logged ? resumeLines.filter((l) => l.resume !== redo.resumeNo) : resumeLines;
  const keptSha = sha(JSON.stringify(records));
  if (redo && (redo.journal.step !== n || redo.journal.keptSha !== keptSha)) refuse('the journal names another cut-off cell or other kept records than this run folder holds', 'journal-other-cut');
  if (priors.length >= MAX_RESUMES) refuse(`this run has been resumed ${priors.length} times; Amendment N allows at most ${MAX_RESUMES}`, 'max-resumes');
  const abandonedFile = path.join(out, 'ABANDONED');
  const now = { step: n, evidence, abandoned: redo ? redo.plan.abandoned : (fs.existsSync(abandonedFile) ? fs.readFileSync(abandonedFile, 'utf8').split('\n')[0] : null) };
  if (repeatStop(priors, now)) refuse(`plan step ${n} stopped again with the same cause after resume ${priors.length}; Amendment N does not resume a repeat stop`, 'repeat-stop');
  check('resumes', { prior: priors.length });
  const entries = checkQuiet(opts, out, check);
  if (ledgerFile.rows.some((l) => Number.isInteger(l.order) && l.when !== 'resume' && l.order > n)) refuse(`the ledger holds lines past plan step ${n}, so the records were cut, not the run`, 'ledger-past-cut');
  const lineAt = ledgerIndex(ledgerFile.rows, steps);
  const kept = records.map((record, order) => ({ order, step: steps[order], record }));
  for (const { order, step, record } of kept) {
    if (fromTurns(record) && !lineAt(order, 'end')) refuse(`plan step ${order} (${step.taskId} ${step.arm} seed${step.seed}) has a session record and no end ledger line`, 'no-end-line');
  }
  check('ledger', { lines: ledgerFile.rows.length, tail: ledgerFile.tail ? 'partial' : null });
  const build = checkBuild(opts, kept, check);
  const leakedRuns = new Map();
  for (const { step, record } of kept) if (record.invalid === 'leak' && !record.leakFrom) leakedRuns.set(`${step.runName ?? step.sequence.id}|${step.seed}`, { arm: record.arm, position: record.position, taskId: record.taskId });
  for (const { order, step, record } of kept.filter((c) => isLeakFrom(c.record))) {
    if (JSON.stringify(leakedRuns.get(`${step.runName ?? step.sequence.id}|${step.seed}`)) !== JSON.stringify(record.leakFrom)) refuse(`plan step ${order} names a leak that no kept record made`, 'leak-unknown');
  }
  check('leaks', { leakedRuns: leakedRuns.size });
  await loadHippo();
  opts.hippoJs = hippoJsOf(opts, priors);
  const liveKeys = [...new Set(steps.slice(n).map(runKey))];
  const look = {
    outDir: out, cacheDir: path.join(out, 'repo-cache'), lessons: lessonIndex(opts.spec.families ?? []), lineAt, venv: opts.venv ?? null, resumeNo: redo?.resumeNo ?? priors.length + 1, captureDir: opts.captureDir ?? null, hippoJs: opts.hippoJs, priorBackups: priorResumes(opts, priors).map((p) => p.backup),
    shapeCtx: { outDir: out, passEnv: opts.passEnv ?? [], effort: opts.effort, design: opts.design, cacheDir: path.join(out, 'repo-cache'), hookHome: path.join(out, 'hook-home') },
  };
  checkSetupBaselines(look, kept, liveKeys, leakedRuns, redo, check);
  const cutStep = steps[n];
  const cutKey = runKey(cutStep);
  const pre = lineAt(n, 'pre-session');
  const cutRunName = cutStep.runName ?? cutStep.sequence.id;
  const cutDirs = runDirs(out, cutRunName, cutStep.arm, cutStep.seed);
  const copyDir = path.join(out, 'snap', cutRunName, cutStep.arm, `seed${cutStep.seed}`, 'pre-session');
  const cutKept = kept.filter((c) => runKey(c.step) === cutKey);
  checkPre(n, pre, copyDir, cutDirs, ledgerFile.rows, cutStep, cutKept);
  const cutRawDir = path.join(out, 'raw', cutRunName, cutStep.arm, `seed${cutStep.seed}`);
  const cutAttempts = readJsonLines(path.join(cutRawDir, 'attempts.jsonl')).rows.filter((a) => a.taskId !== undefined);
  const followUpRestores = ledgerFile.rows.filter((l) => l.order === n && l.when === 'resume-restore').length;
  const keptAttempts = redo
    ? redoAttempts(opts, redo, out, cutRawDir, cutStep.taskId)
    : reconcileAttempts(cutRawDir, cutStep.taskId, cutAttempts, { fresh: cutKept.length === 0, cause: evidence.causeCode, followUpRestores });
  const waitDir = redo ? path.join(backupPathOf(opts, redo.resumeNo), path.relative(out, cutRawDir)) : cutRawDir;
  const waitFile = (kinds) => (name) => kinds.some((kind) => name.startsWith(`${cutStep.taskId}.${kind}`) && /^\d+\.txt$/.test(name.slice(`${cutStep.taskId}.${kind}`.length)));
  const followUp = listDir(waitDir).some(waitFile(['resume-limit']));
  const cut = { order: n, step: cutStep, pre, copyDir, keptAttempts, checkpoint: null, followUp };
  check('cut-off', { ...cellLabel(cutStep), preSession: Boolean(pre), limitAttempts: keptAttempts.size });
  if (evidence.causeCode === 'token-move' && !listDir(waitDir).some(waitFile(['limit', 'resume-limit']))) refuse('a token move is a stop in a usage-limit wait, and the cut-off cell has no usage-limit file', 'token-move-no-wait');
  if (followUp && !redo) checkCutoffPins(opts.pins, cutRawDir, cutStep, cutAttempts);
  const cutFiles = [...new Set(cutAttempts.filter((a) => a.taskId === cutStep.taskId).map((a) => a.sessionId))].flatMap((id) => sessionFiles(path.join(cutDirs.claudeConfig, 'projects'), id));
  if (scanWorktrees([...keptTranscripts(look, kept), ...cutFiles])) refuse('a transcript names a git worktree; the run\'s list of foreign worktrees lives only in memory and cannot be rebuilt exactly', 'worktree-transcript');
  const gits = strayGits(out, entries);
  if (gits.length) refuse(`the run folder holds a git worktree or repo outside a run's work folder (${gits[0].replace(UUID, '<id>')}); the run's list of foreign worktrees cannot be rebuilt exactly`, 'worktree-folder');
  check('worktrees', { found: 0 });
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
    if (!sameInstructions(predicted.preSession, pre.surfaces.instructions)) refuse(`the rebuilt carry does not give plan step ${n} the instruction files its pre-session ledger line holds`, 'carry-mismatch');
    check('cut-off-carry');
  }
  const cutRun = cutRebuilt?.run ?? { runName: cutRunName, arm: cutStep.arm, seed: cutStep.seed, dirs: cutDirs, rawDir: cutRawDir, s: cutStep.sequence };
  if (!redo && cutKept.length) {
    const lastKept = cutKept.at(-1).order;
    cut.checkpoint = opts.checkpointDir ? findCheckpoint(opts.checkpointDir, cutRun, lastKept, checkpointBound(ledgerFile.rows, pre, lastKept, n)) : null;
    if (pre && !cut.checkpoint) refuse(`no whole checkpoint of the cut-off run at its last kept cell (order ${lastKept}) is under --checkpoint-dir, so its home files cannot be put back as they were`, 'no-checkpoint');
    if (cut.checkpoint) check('checkpoint', { checkpoint: lastKept, files: cut.checkpoint.files.length });
  }
  if (!pre && cutKept.length && !redo) setupUntouched(look, cutRun, cutKept, cutStep, n, cut.checkpoint);
  const sessionRan = cutRebuilt?.state.sessionRan ?? false;
  if (pre && cutKept.length && !sessionRan && ['autoMemory', 'userInstructions'].some((k) => (pre.surfaces[k] ?? []).length)) refuse(`plan step ${n}'s run had no session before it, yet its pre-session line lists memory files`, 'memory-no-session');
  if (pre && !redo) {
    const outside = changedSinceCut(look, entries, cutRun, Date.parse(pre.at), cutStep.taskId, priorArtefacts(opts, priors));
    if (outside.length) refuse(`${outside.length} file(s) outside the cut-off cell's run changed after it started (first ${outside[0].replace(UUID, '<id>')}); the stop's writes cannot all be placed`, 'outside-write');
  }
  const backup = backupPathOf(opts, look.resumeNo);
  if (redo) {
    if (!Array.isArray(redo.plan.own)) refuse('the journal was written by an older resume and holds no list of the resume\'s own files', 'journal-old');
    checkRedo(out, backup, redo.plan);
    check('redo', { phase: redo.journal.phase });
  }
  const moves = redo ? redo.plan.moves : cutoffPlan(look, cut, cutKept, cutRun, cutAttempts);
  const tails = redo ? redo.plan.tails : { runs: { tail: recordsFile.tail, keepBytes: recordsFile.keepBytes }, ledger: { tail: ledgerFile.tail, keepBytes: ledgerFile.keepBytes } };
  const venvEnds = venvEndsOf(look, kept);
  const setupNote = `${cutStep.taskId}.venv.txt`;
  const setupPassed = Boolean(look.venv) && [path.join(cutRawDir, setupNote), path.join(moves.dest, 'raw', setupNote)].some(exists);
  const actions = [
    { action: 'backup', to: backup },
    ...[['runs.jsonl', tails.runs], ['ledger.jsonl', tails.ledger]].filter(([, f]) => f.tail).map(([name, f]) => ({ action: f.tail.whole ? 'add-newline' : 'truncate', file: name, keepBytes: f.keepBytes })),
    ...(exists(path.join(out, 'exit.txt')) ? [{ action: 'move-exit', to: `exit-before-resume-${look.resumeNo}.txt` }] : []),
    { action: 'move', count: moves.moves.length, to: relTo(out, moves.dest) },
    { action: 'move-lines', count: moves.lines.reduce((a, m) => a + m.moved.length, 0), files: moves.lines.length },
    ...(moves.restores.length ? [{ action: 'restore-home', restores: moves.restores.length }] : []),
    ...(moves.fresh && exists(cutDirs.root) ? [{ action: 'remove-run-root', run: cutKey }] : []),
    ...(!moves.fresh && pre ? [{ action: 'restore-surfaces', run: cutKey }] : []),
    ...venvEnds.map((c) => ({ action: 'finish-venv', run: runKey(c.step), position: c.step.position })),
    { action: 'ledger-resume', resume: look.resumeNo, step: n },
    { action: 'run-steps', from: n, to: steps.length - 1 },
  ];
  for (const note of notes) check('note', { note });
  return { steps, n, kept, records, keptSha, pre, cut, cutKey, cutRun, cutDirs, copyDir, moves, tails, venvEnds, rebuilt, leakedRuns, evidence, now, priors, build, actions, look, notes, backup, setupPassed };
}

function freeName(to) {
  if (!exists(to)) return to;
  for (let i = 2; ; i++) if (!exists(`${to}.${i}`)) return `${to}.${i}`;
}

function applyMoves(p) {
  const { dest, moves, restores, lines } = p.moves;
  fs.mkdirSync(dest, { recursive: true });
  for (const [name, f] of [['runs', p.tails.runs], ['ledger', p.tails.ledger]]) if (f.tail && !f.tail.whole) fs.writeFileSync(path.join(dest, `${name}-tail.txt`), f.tail.text);
  const restored = restores.map((r) => norm(r.to));
  const holdsRestore = (from) => restored.some((r) => r === from || r.startsWith(`${from}/`));
  for (const m of moves) {
    const to = path.join(dest, m.to);
    if (!exists(m.from) || (holdsRestore(norm(m.from)) && exists(to))) {
      if (!exists(to)) throw new Error(`a file the plan moves is gone and ${relTo(p.look.outDir, dest)} does not hold it`);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(m.from, freeName(to));
  }
  for (const r of restores.filter((x) => !x.from)) fs.copyFileSync(path.join(dest, r.copyOf), r.to);
  applyHomeRestores(restores.filter((x) => x.from));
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
    cutoffDir: relTo(p.look.outDir, p.moves.dest), moved: p.moves.moves.length, movedLines: p.moves.lines.reduce((a, m) => a + m.moved.length, 0), restoredHome: p.moves.restores.length,
    truncated: [['runs.jsonl', p.tails.runs], ['ledger.jsonl', p.tails.ledger]].filter(([, f]) => f.tail && !f.tail.whole).map(([name]) => name),
    limitAttempts: p.cut.keptAttempts.size, hippoCommit: p.build.hippoCommit, resumeEntry: { commit: opts.resumeCommit ?? null, resumeOf: opts.resumeOf ?? null, hippoJs: p.look.hippoJs }, backup: p.backup, notes: p.notes,
  };
}

const bindOf = (out, p) => ({ out: norm(out), step: p.n, keptSha: p.keptSha, keptAttempts: [...p.cut.keptAttempts].map((a) => `${a.kind}|${a.attempt}`) });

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

export function expectPreOf(p) {
  if (!p.pre) return p.setupPassed ? { order: p.n, check: () => {} } : null;
  const keys = [...SNAPSHOT, 'instructions'];
  return {
    order: p.n,
    check: (ctx, run, step) => {
      if (p.moves.fresh && !restoreSurfaces(ctx, run, snapFromLine(ctx, run, p.pre), 'resume-surfaces', step)) throw new Error(`the surfaces of plan step ${p.n} did not restore to its pre-session copy on the resumed replay; no session ran`);
      const differ = differingSurfaces(surfaceFiles(run), p.pre.surfaces, keys);
      if (differ.length) throw new Error(`the replayed pre-session state of plan step ${p.n} differs from its ledger line in ${differ.join(', ')}; no session ran`);
    },
  };
}

const ownLedgerLine = (p) => (row) => row.order === p.n && (row.when === 'resume-surfaces' || (row.when === 'resume' && row.resume === p.look.resumeNo));

function applyResume(opts, p, plan) {
  const out = opts.outDir;
  repairTail(path.join(out, 'runs.jsonl'), plan.tails.runs, () => false);
  repairTail(path.join(out, 'ledger.jsonl'), plan.tails.ledger, ownLedgerLine(p));
  if (exists(path.join(out, 'exit.txt'))) fs.renameSync(path.join(out, 'exit.txt'), freeName(path.join(out, `exit-before-resume-${p.look.resumeNo}.txt`)));
  if (exists(path.join(out, 'ABANDONED')) && !p.moves.moves.some((m) => norm(m.from) === norm(path.join(out, 'ABANDONED')))) {
    fs.mkdirSync(p.moves.dest, { recursive: true });
    fs.renameSync(path.join(out, 'ABANDONED'), freeName(path.join(p.moves.dest, 'ABANDONED')));
  }
  applyMoves(p);
  crashPoint(opts, 'resume-moved');
  const light = { snapDir: path.join(out, 'snap'), ledgerFile: path.join(out, 'ledger.jsonl'), log: opts.log ?? console.log, removeTree: opts.removeTree ?? null, venv: opts.venv ?? null, crashAt: opts.crashAt ?? null };
  restoreCut(p, light);
  finishVenvs(p, light, opts);
  if (!readJsonLines(light.ledgerFile).rows.some((l) => l.when === 'resume' && l.resume === p.look.resumeNo)) appendLine(light, light.ledgerFile, `${JSON.stringify(resumeLine(p, opts))}\n`);
  crashPoint(opts, 'resume-logged');
}

async function execute(opts, p, say, pending, staleCopy) {
  const out = opts.outDir;
  if (!process.env[TOKEN_KEY]) refuse('run `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN', 'no-token');
  const bind = bindOf(out, p);
  const plan = pending ? pending.plan : planOf({ ...p, unstarted: unstartedOf(p, out) }, out);
  const unstarted = plan.unstarted ?? [];
  let digest = pending?.digest;
  if (pending && treeDigest(p.backup) !== digest) refuse(`${p.backup} no longer matches the digest its journal holds`, 'backup-digest');
  if (!pending) {
    if (staleCopy) {
      fs.rmSync(p.backup, { recursive: true, force: true, maxRetries: 3 });
      fs.rmSync(`${p.backup}.journal.json`, { force: true });
    }
    digest = makeBackup(out, p.backup, plan, bind, say, opts);
  }
  crashPoint(opts, 'resume-backed-up');
  if (pending) for (const r of unstarted) fs.rmSync(runDirs(out, r.seq, r.arm, r.seed).root, { recursive: true, force: true, maxRetries: 3 });
  if (unstarted.length) checkHomes({ outDir: out, runs: unstarted, passEnv: opts.passEnv ?? [] });
  const ctx = await openContext({ ...opts, warmupTag: warmupTagOf(out, p.look.resumeNo) });
  if (p.kept.length && ctx.claudeVersion !== p.kept[0].record.claudeVersion) throw new Error('Claude Code now reports another version than the kept records');
  writeJournal(p.backup, { phase: 'applying', digest, plan, ...bind });
  opts.touched = true;
  writeFileAtomic(path.join(out, ACCEPTED_NAME), `${JSON.stringify({ pid: process.pid, resume: p.look.resumeNo, at: new Date().toISOString() })}\n`);
  applyResume(opts, p, plan);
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
  let lock = null;
  try {
    if (!opts.dryRun) lock = holdLock(lockFileOf(opts.outDir));
    const pending = pendingJournal(opts);
    if (pending) say({ check: 'journal', ok: true, phase: pending.journal.phase, resume: pending.resumeNo });
    const copying = pending?.journal.phase === 'copying';
    const redo = pending && !copying ? { plan: pending.journal.plan, resumeNo: pending.resumeNo, logged: pending.logged, journal: pending.journal } : null;
    const p = await inspect(opts, (name, fields = {}) => say({ check: name, ok: true, ...fields }), redo);
    if (copying && (pending.journal.step !== p.n || pending.journal.keptSha !== p.keptSha)) refuse('the journal of the unfinished backup names another cut-off cell or other kept records than this run folder holds', 'journal-other-cut');
    for (const a of p.actions) say(a);
    if (opts.dryRun) return null;
    return await execute(opts, p, say, redo ? pending.journal : null, copying);
  } catch (err) {
    if (err instanceof ResumeRefusal) say({ check: 'refused', ok: false, code: err.code });
    if (lock !== null && !opts.touched) {
      fs.closeSync(lock);
      fs.rmSync(lockFileOf(opts.outDir), { force: true });
    }
    throw err;
  }
}
