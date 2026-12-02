import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { refuse } from './resume-state.mjs';

export const CHECKPOINT_SCHEMA = 'z0-checkpoint/1';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slash = (p) => p.split('\\').join('/');
const norm = (p) => slash(path.resolve(p)).toLowerCase().replace(/\/+$/, '');
const SURFACE_RELS = ['work', 'venv', 'scratch', 'settle.log', 'hippo-home', 'claude-config/CLAUDE.md', 'claude-config/rules', 'codex-home/memories', 'codex-home/AGENTS.md', 'codex-home/AGENTS.override.md'];
const PROJECTS = 'claude-config/projects';

const under = (rel, base) => rel === base || rel.startsWith(`${base}/`);
export const inHomeZone = (rel) => !SURFACE_RELS.some((s) => under(rel, s)) && !/^claude-config\/projects\/[^/]+\/memory(\/|$)/.test(rel);
const changedAt = (st) => Math.max(st.mtimeMs, st.birthtimeMs);

export const checkpointKey = (run) => `${run.runName}-${run.arm}-seed${run.seed}`;

export function findCheckpoint(dir, run, order, notAfter) {
  if (!dir) return null;
  const at = path.join(dir, checkpointKey(run), String(order));
  const file = path.join(at, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (m.schema !== CHECKPOINT_SCHEMA || m.ok !== true || m.order !== order || !Array.isArray(m.files)) refuse(`the checkpoint of run ${run.runName} ${run.arm} seed${run.seed} at order ${order} is not a whole z0-checkpoint/1 copy`, 'checkpoint-bad');
  if (m.run?.name !== run.runName || m.run?.arm !== run.arm || m.run?.seed !== run.seed || norm(m.root) !== norm(run.dirs.root)) refuse(`the checkpoint at order ${order} names another run than ${run.runName} ${run.arm} seed${run.seed}`, 'checkpoint-other-run');
  if (!Number.isFinite(Date.parse(m.takenAt))) refuse(`the checkpoint at order ${order} has no time it was taken`, 'checkpoint-bad');
  if (!(m.recordsAtTake > order)) refuse(`the checkpoint at order ${order} was taken before that cell's record`, 'checkpoint-early');
  if (notAfter !== null && Date.parse(m.takenAt) > notAfter) refuse(`the checkpoint at order ${order} was taken after the cut-off cell started`, 'checkpoint-late');
  return { ...m, copyRoot: path.join(at, 'root') };
}

function liveTree(root) {
  const out = [];
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (!inHomeZone(childRel)) continue;
      const st = fs.lstatSync(childAbs);
      const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file';
      out.push({ abs: childAbs, rel: childRel, kind, st });
      if (kind === 'dir') walk(childAbs, childRel);
    }
  };
  walk(root, '');
  return out;
}

const sameAsCheckpoint = (e, w) => {
  if (w.link !== undefined) return e.kind === 'link' && fs.readlinkSync(e.abs) === w.link;
  return e.kind === 'file' && e.st.size === w.size && sha(fs.readFileSync(e.abs)) === w.sha256;
};

export function homePlan(root, ckpt, { boundary, keptAttempts }) {
  const want = new Map(ckpt.files.filter((f) => inHomeZone(f.path)).map((f) => [f.path, f]));
  const takenAt = Date.parse(ckpt.takenAt);
  if (keptAttempts && fs.statSync(root).mtimeMs > boundary) refuse('the cut-off run\'s folder gained or lost an entry after a kept usage-limit attempt; what it held at the limit cannot be rebuilt', 'home-ambiguous');
  const live = liveTree(root);
  const holds = (rel) => [...want.keys()].some((p) => p.startsWith(`${rel}/`));
  const moves = [];
  const restores = [];
  const movedDirs = [];
  const seen = new Set();
  for (const e of live) {
    if (movedDirs.some((d) => e.rel.startsWith(`${d}/`))) continue;
    seen.add(e.rel);
    const w = want.get(e.rel);
    if (e.kind === 'dir') {
      if (w) refuse(`${e.rel.split('/')[0]} holds a folder where its checkpoint holds a file`, 'home-kind');
      if (keptAttempts && e.st.birthtimeMs < boundary && e.st.mtimeMs > boundary && !e.rel.startsWith(`${PROJECTS}/`)) refuse('a home folder gained or lost an entry after a kept usage-limit attempt; what it held at the limit cannot be rebuilt', 'home-ambiguous');
      const ownBefore = keptAttempts && e.st.birthtimeMs < boundary;
      const atCheckpoint = e.st.birthtimeMs < takenAt;
      if (!holds(e.rel) && !atCheckpoint && !ownBefore && !under(e.rel, PROJECTS)) {
        moves.push({ from: e.abs, to: e.rel });
        movedDirs.push(e.rel);
      }
      continue;
    }
    if (!w) {
      if (e.rel.startsWith(`${PROJECTS}/`) && e.rel.split('/').length > 3) {
        if (keptAttempts && e.st.birthtimeMs < boundary && e.st.mtimeMs > boundary) refuse('a file a kept usage-limit attempt made was changed again after it; what it held at the limit cannot be rebuilt', 'home-ambiguous');
        continue;
      }
      if (keptAttempts && e.st.birthtimeMs < boundary) {
        if (e.st.mtimeMs > boundary) refuse('a file a kept usage-limit attempt made was changed again after it; what it held at the limit cannot be rebuilt', 'home-ambiguous');
        continue;
      }
      moves.push({ from: e.abs, to: e.rel });
      continue;
    }
    if (keptAttempts && changedAt(e.st) > boundary) refuse('a home file was written after a kept usage-limit attempt; what it held at the limit cannot be rebuilt', 'home-ambiguous');
    if (sameAsCheckpoint(e, w)) continue;
    if (w.link !== undefined || e.kind === 'link') refuse('a link in the cut-off run\'s home differs from its checkpoint, whose target the checkpoint never saved', 'home-link');
    if (keptAttempts) continue;
    moves.push({ from: e.abs, to: e.rel });
    restores.push({ copyOf: e.rel, to: e.abs, sha256: w.sha256, size: w.size });
  }
  for (const [rel, w] of want) {
    if (seen.has(rel) || movedDirs.some((d) => rel.startsWith(`${d}/`))) continue;
    if (w.link !== undefined) refuse('a link in the cut-off run\'s home is gone since its checkpoint', 'home-link');
    if (keptAttempts) refuse('a home file is gone since the checkpoint, and a kept usage-limit attempt may have removed it', 'home-ambiguous');
    restores.push({ copyOf: rel, to: path.join(root, rel), sha256: w.sha256, size: w.size });
  }
  for (const r of restores) {
    const from = path.join(ckpt.copyRoot, r.copyOf);
    if (!fs.existsSync(from) || sha(fs.readFileSync(from)) !== r.sha256) refuse('the checkpoint copy of a home file does not hash to its manifest', 'checkpoint-copy');
    r.from = from;
  }
  return { moves, restores };
}

export function applyHomeRestores(restores) {
  for (const r of restores) {
    fs.mkdirSync(path.dirname(r.to), { recursive: true });
    const bytes = fs.readFileSync(r.from);
    if (sha(bytes) !== r.sha256) throw new Error('a checkpoint copy of a home file changed after the resume planned it');
    fs.writeFileSync(r.to, bytes);
    if (sha(fs.readFileSync(r.to)) !== r.sha256) throw new Error('a home file did not restore to its checkpoint hash');
  }
}

