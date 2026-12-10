import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ARM_TABLE, CAPTURE_ARMS, CARRY_ARMS, HIPPO_ARMS, childEnv } from './arms.mjs';
import { HIPPO_JS, git, sh } from './exec.mjs';
import { runDirs } from './homes.mjs';
import { capturedBy } from './leaks.mjs';
import { withTaught } from './lessons.mjs';
import { findTranscript, lastJson, sessionFiles, toolInputs, transcriptWork } from './records.mjs';
import { runShape, storeEntries } from './runs.mjs';
import { surfaceFiles } from './surfaces.mjs';
import { applyInstructions, instructionDelta, instructionSnapshot, isInstructionPath, stubTextOf } from './workspace.mjs';

export class ResumeRefusal extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export const refuse = (message, code = 'refused') => {
  throw new ResumeRefusal(message, code);
};

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const runKey = (step) => `${step.runName ?? step.sequence.id}|${step.arm}|${step.seed}`;
export const cellLabel = (step) => ({ sequence: step.sequence.id, taskId: step.taskId, arm: step.arm, seed: step.seed, position: step.position });
const where = (step, order) => `cell ${order} (${step.sequence.id} ${step.taskId} ${step.arm} seed${step.seed} position ${step.position})`;

export const fromTurns = (r) => Object.hasOwn(r, 'surfaceRestored');
export const isLeakFrom = (r) => r.invalid === 'leak' && Boolean(r.leakFrom);
export const isPreVoid = (r) => !fromTurns(r) && ((r.invalid === 'leak' && !r.leakFrom) || r.invalid === 'ancestor-instructions');
export const isStaged = (r) => r.invalid !== 'setup' && !isLeakFrom(r);

export function readJsonLines(file) {
  if (!fs.existsSync(file)) return { rows: [], tail: null, keepBytes: 0 };
  const bytes = fs.readFileSync(file);
  const cut = bytes.lastIndexOf(0x0a) + 1;
  const rows = [];
  bytes.subarray(0, cut).toString('utf8').split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    try {
      rows.push(JSON.parse(line));
    } catch {
      refuse(`${file}:${i + 1} is not JSON, and it is not the last line, so the file was not cut by a stop`, 'jsonl-broken');
    }
  });
  const text = bytes.subarray(cut).toString('utf8');
  if (text.trim() === '') return { rows, tail: null, keepBytes: cut };
  let row = null;
  try {
    row = JSON.parse(text);
  } catch {
    row = null;
  }
  return { rows: row === null ? rows : [...rows, row], tail: { text, whole: row !== null }, keepBytes: cut };
}

export function ledgerIndex(lines, steps) {
  const at = new Map();
  for (const line of lines) {
    if (!Number.isInteger(line.order) || line.when === 'resume') continue;
    const step = steps[line.order];
    if (!step || line.arm !== step.arm || line.seed !== step.seed || line.taskId !== step.taskId) refuse(`ledger line ${line.when} at order ${line.order} names a cell the plan does not hold there`, 'ledger-cell');
    at.set(`${line.order}|${line.when}`, line);
  }
  return (order, when) => at.get(`${order}|${when}`) ?? null;
}

const instructionHashes = (snap) => new Map([...snap].map(([rel, bytes]) => [`work/${rel}`, sha(bytes)]));
export function sameInstructions(snap, entries) {
  const got = instructionHashes(snap);
  return got.size === entries.length && entries.every((e) => got.get(e.path) === e.sha256);
}

export function stubInstructions(cached, t, arm) {
  const listing = git(['ls-tree', '-r', '-z', '--full-tree', `${t.baseRef}^{commit}`], cached).split('\0').filter(Boolean);
  const snap = new Map();
  for (const line of listing) {
    const [meta, rel] = line.split('\t');
    const [mode, type, blob] = meta.split(' ');
    if (type !== 'blob' || mode === '120000' || rel === 'CLAUDE.md' || !isInstructionPath(rel)) continue;
    snap.set(rel, git(['cat-file', 'blob', blob], cached, {}, 'buffer'));
  }
  snap.set('CLAUDE.md', Buffer.from(stubTextOf(arm)));
  return snap;
}

const inTemp = (prefix, fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
};

const INIT_MARKERS = ['.claude/settings.json', '.codex', '.openclaw', '.opencode', 'opencode.json', '.pi'];

export function initReplay(look, s, arm, seed, runName, t) {
  const cached = path.join(look.cacheDir, s.id);
  const markers = INIT_MARKERS.flatMap((rel) => git(['ls-tree', '-z', `${t.baseRef}^{commit}`, '--', rel], cached).split('\0').filter(Boolean).map((l) => [rel, l.split(' ')[1]]));
  const env = runShape(look.shapeCtx, s, arm, seed, runName).env;
  return (work) => {
    const dir = path.dirname(work);
    for (const [rel, type] of markers) {
      if (type === 'tree') fs.mkdirSync(path.join(work, rel), { recursive: true });
      else if (!fs.existsSync(path.join(work, rel))) {
        fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
        fs.writeFileSync(path.join(work, rel), '');
      }
    }
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const scratch = { HOME: home, USERPROFILE: home, HIPPO_HOME: path.join(dir, 'hippo-home'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude-config'), CODEX_HOME: path.join(dir, 'codex-home') };
    const r = sh(`"${process.execPath}" "${HIPPO_JS}" init --no-schedule`, work, { ...childEnv(env), ...scratch });
    if (r.status !== 0) refuse(`hippo init failed in a scratch copy of the ${arm} seed${seed} baseline, so its instruction block cannot be rebuilt: ${r.stderr.slice(-300)}`, 'hippo-init');
  };
}

export function predictPreSession(baseline, changes, init = null) {
  return inTemp('z0-resume-carry-', (dir) => {
    const work = path.join(dir, 'work');
    fs.mkdirSync(work, { recursive: true });
    for (const [rel, bytes] of baseline) {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), bytes);
    }
    if (init) init(work);
    const counts = applyInstructions(work, changes, baseline, path.join(dir, 'tmp'));
    return { counts, preSession: instructionSnapshot(work) };
  });
}

function bundleTrees(outDir, run, taskId) {
  const dir = path.join(outDir, 'grading', run.runName, run.arm, `seed${run.seed}`);
  const [bundle, gradeFile] = [path.join(dir, `${taskId}.bundle`), path.join(dir, `${taskId}.grade.json`)];
  if (!fs.existsSync(bundle) || !fs.existsSync(gradeFile)) return { final: null, trees: [] };
  const grade = JSON.parse(fs.readFileSync(gradeFile, 'utf8'));
  return inTemp('z0-resume-bundle-', (repo) => {
    git(['init', '--quiet', '--bare', repo], os.tmpdir());
    fs.writeFileSync(path.join(repo, 'objects', 'info', 'alternates'), `${path.join(run.cached, '.git', 'objects').split(path.sep).join('/')}\n`);
    git(['fetch', '--quiet', '--no-tags', bundle, 'refs/z0/grade/*:refs/z0/*'], repo);
    const tree = (ref) => {
      const snap = new Map();
      for (const line of git(['ls-tree', '-r', '-z', '--full-tree', ref], repo).split('\0').filter(Boolean)) {
        const [meta, rel] = line.split('\t');
        const [mode, type, blob] = meta.split(' ');
        if (type === 'blob' && mode !== '120000' && isInstructionPath(rel)) snap.set(rel, git(['cat-file', 'blob', blob], repo, {}, 'buffer'));
      }
      return snap;
    };
    const refs = git(['for-each-ref', '--format=%(refname)', 'refs/z0/'], repo).split('\n').map((l) => l.trim()).filter(Boolean);
    const final = refs.includes('refs/z0/final') && git(['rev-parse', 'refs/z0/final'], repo).trim() === grade.final ? tree('refs/z0/final') : null;
    return { final, trees: refs.map(tree) };
  });
}

function rebuildChanges(look, run, kept, lineAt, lastStaged) {
  let changes = new Map();
  let known = true;
  let checked = true;
  let inited = !HIPPO_ARMS.has(run.arm);
  const staged = kept.filter((c) => isStaged(c.record));
  const bundles = new Map(staged.map((c) => [c.order, bundleTrees(look.outDir, run, c.step.taskId)]));
  const pool = new Map();
  const toPool = (snap) => {
    for (const bytes of snap.values()) pool.set(sha(bytes), bytes);
  };
  for (const c of staged) [stubInstructions(run.cached, c.step.t, run.arm), ...bundles.get(c.order).trees].forEach(toPool);
  toPool(instructionSnapshot(run.dirs.work));
  for (const backup of look.priorBackups ?? []) toPool(instructionSnapshot(path.join(backup, path.relative(look.outDir, run.dirs.work))));
  const fromPool = (entries) => (entries.every((e) => pool.has(e.sha256)) ? new Map(entries.map((e) => [e.path.slice('work/'.length), pool.get(e.sha256)])) : null);
  for (const { order, step, record: r } of kept) {
    if (!isStaged(r)) continue;
    const pre = lineAt(order, 'pre-session');
    if (!pre) refuse(`${where(step, order)} has a record past setup and no pre-session ledger line`, 'no-pre-line');
    const baseline = stubInstructions(run.cached, step.t, run.arm);
    const init = inited ? null : initReplay(look, run.s, run.arm, run.seed, run.runName, step.t);
    inited = true;
    const predicted = known ? predictPreSession(baseline, changes, init) : null;
    if (predicted) {
      if (!sameInstructions(predicted.preSession, pre.surfaces.instructions)) refuse(`${where(step, order)}: the carried instruction files do not rebuild to the hashes of its pre-session ledger line`, 'carry-rebuild');
      for (const k of ['carryMerges', 'carryUnionMerges', 'carryDeleteKept']) if (r[k] !== predicted.counts[k]) refuse(`${where(step, order)}: the carry rebuild gives other merge counts than its record`, 'carry-counts');
    }
    const work = () => (order === lastStaged ? instructionSnapshot(run.dirs.work) : null);
    let end = null;
    if (isPreVoid(r)) {
      end = predicted?.preSession ?? work() ?? fromPool(pre.surfaces.instructions);
      if (end && !sameInstructions(end, pre.surfaces.instructions)) end = null;
    } else {
      const endLine = lineAt(order, 'end') ?? refuse(`${where(step, order)} has a record from its session and no end ledger line`, 'no-end-line');
      for (const source of [() => bundles.get(order).final, work, () => fromPool(endLine.surfaces.instructions)]) {
        const snap = source();
        if (snap && sameInstructions(snap, endLine.surfaces.instructions)) {
          end = snap;
          break;
        }
      }
    }
    known = end !== null;
    checked = predicted !== null;
    if (known) changes = instructionDelta(baseline, end);
  }
  return { changes, known, checked };
}

function replayErrors(run, kept) {
  const seen = new Set();
  const projects = path.join(run.dirs.claudeConfig, 'projects');
  for (const { order, step, record: r } of kept) {
    if (!fromTurns(r) || (r.invalid !== null && r.invalid !== 'workspace')) continue;
    const ids = [...new Set([r.sessionId, r.resumeSessionId].filter(Boolean))];
    const files = ids.flatMap((id) => sessionFiles(projects, id));
    if (r.invalid === null) {
      const work = transcriptWork(files, seen);
      for (const k of ['toolCalls', 'fileReads', 'shellReads', 'repeatedErrors']) if (work[k] !== r[k]) refuse(`${where(step, order)}: its transcripts no longer give the tool and error counts its record holds`, 'transcript-counts');
      continue;
    }
    const trial = new Set(seen);
    transcriptWork(files, trial);
    if (trial.size !== seen.size) refuse(`${where(step, order)} is invalid (workspace) and its transcripts hold new error signatures; whether the run counted them cannot be told`, 'workspace-errors');
  }
  return seen;
}

export function taughtOf(look, run, kept, notes) {
  const projects = path.join(run.dirs.claudeConfig, 'projects');
  const attempts = readJsonLines(path.join(run.rawDir, 'attempts.jsonl')).rows;
  const errorShape = (o) => o && Object.keys(o).length === 2 && 'error' in o && 'status' in o;
  let taught = [];
  for (const { order, step, record: r } of kept) {
    if (step.role.kind !== 'teach' || !fromTurns(r)) continue;
    const file = path.join(run.rawDir, `${r.taskId}.resume.json`);
    if (!fs.existsSync(file)) {
      if (r.resumeSessionId) refuse(`the follow-up result of plan step ${order}, a teach whose record names its follow-up session, is gone, so what it taught cannot be rebuilt`, 'taught-evidence');
      continue;
    }
    const result = lastJson(fs.readFileSync(file, 'utf8'));
    if (!result && r.resumeSessionId) refuse(`the follow-up result of plan step ${order}, a teach whose record names its follow-up session, holds no whole result, so what it taught cannot be rebuilt`, 'taught-evidence');
    let delivered = Boolean(result) && !errorShape(result);
    if (!delivered && r.timedOut && r.invalid !== 'resume') {
      const line = attempts.filter((a) => a.taskId === r.taskId && a.kind === 'resume').at(-1);
      const main = findTranscript(projects, r.sessionId);
      const rel = main ? path.relative(run.dirs.claudeConfig, main).split(path.sep).join('/') : null;
      delivered = Boolean(r.resumeSessionId && r.resumeSessionId !== r.sessionId) || Boolean(main && line && fs.statSync(main).size > (line.sizesBefore?.[rel] ?? 0));
    }
    if (delivered) taught = withTaught(taught, look.lessons.get(step.role.lessonId).lesson);
  }
  return taught;
}

const hippoKeys = ['hippoWork', 'hippoGlobal'];
const sameStores = (a, b) => hippoKeys.every((k) => JSON.stringify(a[k] ?? []) === JSON.stringify(b[k] ?? []));

function storeEntriesAt(dirs) {
  return inTemp('z0-resume-store-', (tmp) => dirs.map((dir, i) => {
    if (!fs.existsSync(dir)) return { entries: [] };
    const copy = path.join(tmp, String(i));
    fs.cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
    return { entries: storeEntries(copy) };
  }));
}

const filesUnder = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort() : []);

function captureCopy(look, run, order, end) {
  if (!look.captureDir) return { why: 'no --capture-dir was given' };
  const dir = path.join(look.captureDir, String(order));
  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) return { why: `the capture folder has no copy for order ${order}` };
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (m.ok !== true) return { why: `the capture copy for order ${order} is not ok` };
  if (m.order !== order || m.runName !== run.runName || m.arm !== run.arm || m.seed !== run.seed) return { why: `the capture copy for order ${order} names another cell` };
  const listed = end ? hippoKeys.flatMap((k) => end.surfaces[k] ?? []) : [];
  if (!end || listed.some((e) => typeof e.sha256 !== 'string')) return { why: `the end line of order ${order} does not hash every store file` };
  const want = new Map(listed.map((e) => [e.path, e.sha256]));
  const root = path.join(dir, 'root');
  const have = filesUnder(root);
  if (have.length !== want.size || have.some((rel) => want.get(rel) !== sha(fs.readFileSync(path.join(root, rel))))) return { why: `the capture copy for order ${order} does not match the hashes of its end line` };
  return { dirs: [path.join(root, 'work', '.hippo'), path.join(root, 'hippo-home')] };
}

function capturedOf(look, run, kept, lineAt, remaining, leaked, cut, notes) {
  const captured = new Map();
  for (const { order, step } of kept.filter((c) => c.step.role.kind === 'teach' && fromTurns(c.record))) {
    const lessonId = step.role.lessonId;
    const later = kept.filter((c) => c.order > order && c.step.role.kind === 'apply' && c.step.role.lessonId === lessonId && c.record.invalid === null && c.record.chain);
    const seen = new Set(later.map((c) => JSON.stringify([c.record.chain.captured, c.record.chain.capturedAny])));
    if (seen.size > 1) refuse(`${where(step, order)}: later applies of ${lessonId} record different captured values`, 'captured-differ');
    let value = seen.size ? JSON.parse([...seen][0]) : null;
    const end = lineAt(order, 'end');
    const nowSurfaces = cut?.pre ? cut.pre.surfaces : surfaceFiles(run);
    if (end && sameStores(end.surfaces, nowSurfaces)) {
      const dirs = cut?.pre ? [path.join(cut.copyDir, 'hippoWork', '.hippo'), path.join(cut.copyDir, 'hippoGlobal', 'hippo-home')] : [path.join(run.dirs.work, '.hippo'), run.dirs.hippoHome];
      const c = capturedBy(look.lessons.get(lessonId).lesson, storeEntriesAt(dirs));
      if (value && (value[0] !== c.captured || value[1] !== c.capturedAny)) refuse(`${where(step, order)}: the store at its end and a later apply disagree on what it captured`, 'captured-store');
      value = [c.captured, c.capturedAny];
    }
    const needed = !leaked && remaining.some((st) => st.role.kind === 'apply' && st.role.lessonId === lessonId);
    if (!value && needed) {
      const copy = captureCopy(look, run, order, end);
      if (!copy.dirs) refuse(`${where(step, order)}: what its teach captured (S2 chain.captured) cannot be rebuilt: no later valid apply records it, the store has changed since its end, and ${copy.why}`, 'captured-lost');
      const c = capturedBy(look.lessons.get(lessonId).lesson, storeEntriesAt(copy.dirs));
      value = [c.captured, c.capturedAny];
      notes.push(`${where(step, order)}: captured rebuilt from the capture copy for order ${order}`);
    }
    if (value) captured.set(lessonId, { captured: value[0], capturedAny: value[1] });
  }
  return captured;
}

export function scanWorktrees(files) {
  return toolInputs(files).some(({ name, input }) => /worktree/i.test(`${name ?? ''} ${JSON.stringify(input ?? {})}`));
}

export function transcriptsSettled(run, kept, lineAt) {
  const projects = path.join(run.dirs.claudeConfig, 'projects');
  for (const { order, step, record: r } of kept) {
    if (!fromTurns(r)) continue;
    const end = lineAt(order, 'end');
    if (!end) refuse(`${where(step, order)} has a record from its session and no end ledger line`, 'no-end-line');
    const files = [...new Set([r.sessionId, r.resumeSessionId].filter(Boolean))].flatMap((id) => sessionFiles(projects, id));
    if (files.some((f) => fs.statSync(f).mtimeMs > Date.parse(end.at))) refuse(`${where(step, order)}: a transcript of its session was written after its end ledger line, so its error signatures cannot be trusted`, 'transcript-late');
  }
}

export function rebuildRun(look, { key, kept, remaining, leaked, cut }) {
  const [runName, arm, seedText] = key.split('|');
  const s = remaining[0]?.sequence ?? kept[0].step.sequence;
  const dirs = runDirs(look.outDir, runName, arm, Number(seedText));
  const run = { s, arm, seed: Number(seedText), runName, dirs, cached: path.join(look.cacheDir, s.id), rawDir: path.join(look.outDir, 'raw', runName, arm, `seed${seedText}`) };
  const notes = [];
  const lastStaged = kept.filter((c) => isStaged(c.record)).at(-1)?.order ?? -1;
  transcriptsSettled(run, kept, look.lineAt);
  const state = {
    teachSeen: new Set(kept.filter((c) => c.step.role.kind === 'teach').map((c) => c.step.role.lessonId)),
    initDone: HIPPO_ARMS.has(arm) && kept.some((c) => isStaged(c.record)),
    sessionRan: kept.some((c) => fromTurns(c.record)),
    seenErrors: replayErrors(run, kept),
    taught: ARM_TABLE[arm].taught === null ? taughtOf(look, run, kept, notes) : refuse(`arm ${arm} reads its taught lessons, which the resume cannot rebuild exactly`, 'taught-arms'),
    changes: new Map(),
    captured: CAPTURE_ARMS.has(arm) ? capturedOf(look, run, kept, look.lineAt, remaining, leaked, cut, notes) : new Map(),
  };
  if (CARRY_ARMS.has(arm)) {
    const { changes, known, checked } = rebuildChanges(look, run, kept, look.lineAt, lastStaged);
    const needed = !leaked && remaining.length > 0;
    if (needed && !known) refuse(`run ${key}: the instruction files of its last carry cell cannot be read back to the hashes of its ledger line, so the carried changes cannot be rebuilt`, 'carry-unknown');
    if (needed && !checked && lastStaged >= 0) refuse(`run ${key}: the baseline of its last carry cell cannot be checked, because an earlier cell's instruction files are lost`, 'carry-unchecked');
    state.changes = changes;
  }
  return { state, notes, run };
}
