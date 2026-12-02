import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileAtomic } from './atomic-write.mjs';
import { crashPoint } from './run-state.mjs';
import { readJsonLines, refuse } from './resume-state.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (p) => p.split('\\').join('/');
export const norm = (p) => slash(path.resolve(p)).toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '');
const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
export const LOCK_NAME = 'resume.lock';
export const ACCEPTED_NAME = 'resume.accepted';
const noLock = (rel) => rel !== LOCK_NAME;

export function walkTree(root, skip = () => false) {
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
  const entries = walkTree(root).filter((e) => e.rel !== '' && noLock(e.rel));
  const lines = entries.filter((e) => e.kind !== 'dir').map((e) => (e.kind === 'link' ? `${e.rel}\tlink\t${fs.readlinkSync(e.abs)}` : `${e.rel}\tfile\t${e.size}\t${sha(fs.readFileSync(e.abs))}`));
  const dirs = entries.filter((e) => e.kind === 'dir').map((e) => `${e.rel}\tdir`);
  return sha([...lines, ...dirs].sort().join('\n'));
}

export function backupPathOf(opts, resumeNo) {
  if (!opts.backupDir) refuse('--backup-dir is needed: the backup goes outside the run folder, where no session reads it', 'backup-dir-missing');
  if (`${norm(opts.backupDir)}/`.startsWith(`${norm(opts.outDir)}/`)) refuse('--backup-dir lies inside the run folder; put it outside, where no session reads it', 'backup-dir-inside');
  const unit = path.basename(path.dirname(path.resolve(opts.outDir)));
  return path.join(opts.backupDir, `${unit}-before-resume-${resumeNo}`);
}
export const journalOf = (backup) => `${backup}.journal.json`;
export const readJournal = (backup) => (fs.existsSync(journalOf(backup)) ? JSON.parse(fs.readFileSync(journalOf(backup), 'utf8')) : null);
export function writeJournal(backup, fields) {
  writeFileAtomic(journalOf(backup), `${JSON.stringify({ ...fields, at: new Date().toISOString() })}\n`);
}

export function pendingJournal(opts) {
  const out = opts.outDir;
  const logged = readJsonLines(path.join(out, 'ledger.jsonl')).rows.filter((l) => l.when === 'resume').map((l) => l.resume);
  for (const k of [logged.length + 1, logged.length].filter((x) => x >= 1)) {
    const backup = backupPathOf(opts, k);
    if (!exists(backup) && !exists(journalOf(backup))) continue;
    const journal = readJournal(backup);
    if (!journal) {
      if (k === logged.length) continue;
      refuse(`${backup} exists with no journal; move it away by hand once you have checked it`, 'backup-no-journal');
    }
    if (journal.out !== norm(out)) refuse(`${journalOf(backup)} belongs to another run folder`, 'journal-other-run');
    if (journal.phase === 'resumed') {
      if (logged.includes(k)) continue;
      refuse(`${journalOf(backup)} says resume ${k} was applied, yet the ledger has no line for it`, 'journal-unlogged');
    }
    return { backup, journal, resumeNo: k, logged: logged.includes(k) };
  }
  return null;
}

export function makeBackup(out, backup, plan, bind, say, opts) {
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  writeJournal(backup, { phase: 'copying', ...bind });
  fs.cpSync(out, backup, { recursive: true, verbatimSymlinks: true, errorOnExist: true, preserveTimestamps: true, filter: (src) => norm(src) !== norm(path.join(out, LOCK_NAME)) });
  crashPoint(opts, 'resume-copying');
  const digest = treeDigest(out);
  if (treeDigest(backup) !== digest) throw new Error(`the backup ${backup} does not match the run folder; nothing in the run folder was changed`);
  writeJournal(backup, { phase: 'backed-up', digest, plan, ...bind });
  say({ done: 'backup', to: backup });
  return digest;
}


export function priorResumes(opts, priors) {
  return priors.map((l) => {
    const backup = backupPathOf(opts, l.resume);
    const journal = readJournal(backup);
    const until = Date.parse(journal?.at) + 1;
    if (!journal || journal.phase !== 'resumed' || journal.out !== norm(opts.outDir) || journal.step !== l.step || !Number.isFinite(until)) {
      refuse(`resume ${l.resume} has no finished journal for this run folder and its step under --backup-dir; pass the backup folder that resume used`, 'journal-prior');
    }
    return { line: l, backup, until };
  });
}

const VENV_FILES = { re: '^raw/[^/]+/[^/]+/seed\\d+/[^/]+\\.venv(-remove)?\\.txt$' };

export function priorArtefacts(opts, priors) {
  return priorResumes(opts, priors).flatMap(({ line: l, until }) => [...resumeOwn(l.resume), VENV_FILES, ...(typeof l.cutoffDir === 'string' ? [{ prefix: slash(l.cutoffDir) }] : [])].map((o) => ({ ...o, until })));
}

export const resumeOwn = (k) => [
  { prefix: `exit-before-resume-${k}.txt`, numbered: true }, { re: `^warmup\\.resume-${k}(-\\d+)?(/|$)` }, { re: `^warmups/[^/]*\\.resume-${k}(-\\d+)?\\.(start\\.)?json$` },
];

export const ownMatcher = (own) => {
  const rules = own.map((o) => ({ ...o, re: o.re ? new RegExp(o.re) : null }));
  const named = (o, rel) => (o.re ? o.re.test(rel) : rel === o.prefix || rel.startsWith(`${o.prefix}/`) || (o.numbered === true && rel.startsWith(o.prefix) && /^\.\d+$/.test(rel.slice(o.prefix.length))));
  return (rel, at = null) => rules.some((o) => named(o, rel) && (o.until === undefined || at === null || at <= o.until));
};

const fileMap = (root, skip) => {
  const map = new Map();
  if (!exists(root)) return map;
  for (const e of walkTree(root, skip)) if (e.rel !== '' && e.kind !== 'dir' && !skip(e.rel)) map.set(e.rel, e);
  return map;
};

const sameEntry = (a, b) => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'link') return fs.readlinkSync(a.abs) === fs.readlinkSync(b.abs);
  return a.size === b.size && sha(fs.readFileSync(a.abs)) === sha(fs.readFileSync(b.abs));
};

function movedCopy(dest, to, sub, saved) {
  for (let i = 1; i < 50; i++) {
    const at = path.join(dest, i === 1 ? to : `${to}.${i}`, ...(sub ? [sub] : []));
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) return false;
    if (sameEntry({ abs: at, kind: st.isSymbolicLink() ? 'link' : 'file', size: st.size }, saved)) return true;
  }
  return false;
}

export function checkRedo(out, backup, plan) {
  const own = ownMatcher(plan.own);
  const destRel = slash(path.relative(out, plan.moves.dest));
  const skip = (rel) => rel === LOCK_NAME || rel === ACCEPTED_NAME || rel === destRel || rel.startsWith(`${destRel}/`) || own(rel);
  const live = fileMap(out, skip);
  const saved = fileMap(backup, skip);
  const moved = plan.moves.moves.map((m) => ({ rel: slash(path.relative(out, m.from)), to: m.to }));
  const bad = (why) => refuse(`the run folder changed since the resume's backup (${why}); the journal's plan no longer fits it`, 'redo-changed');
  for (const [rel, f] of saved) {
    const l = live.get(rel);
    if (l) {
      if (!sameEntry(l, f)) bad('a file differs');
      continue;
    }
    const m = moved.find((x) => rel === x.rel || rel.startsWith(`${x.rel}/`));
    if (!m) bad('a file is gone');
    if (!movedCopy(plan.moves.dest, m.to, rel === m.rel ? '' : rel.slice(m.rel.length + 1), f)) bad('a moved file is not in the cut-off folder');
  }
  for (const rel of live.keys()) if (!saved.has(rel)) bad('a new file');
}

