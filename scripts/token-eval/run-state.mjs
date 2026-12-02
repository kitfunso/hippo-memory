import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { HIPPO_ARMS } from './arms.mjs';
import { storeEntries } from './runs.mjs';

export const CRASH_EXIT = 86;

const sha = (bytes) => (bytes === null ? null : createHash('sha256').update(bytes).digest('hex'));
const byFirst = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const VOLATILE = /(^id$|Id$|_id$|^created|^updated|At$|_at$|time|date|session|score|count|strength|decay|retriev|^valid_|superseded|extracted_from)/i;
const ID_LISTS = new Set(['parents', 'conflicts_with']);

const project = (entry) => Object.fromEntries(Object.entries(entry).filter(([k, v]) => !VOLATILE.test(k) && v !== undefined && v !== null)
  .map(([k, v]) => (ID_LISTS.has(k) && Array.isArray(v) ? [k, v.length] : [k, v])).sort(byFirst));

export function storeState(dir) {
  if (!fs.existsSync(dir)) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z0-state-store-'));
  try {
    const copy = path.join(tmp, 'store');
    fs.cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
    const config = path.join(copy, 'config.json');
    return {
      config: fs.existsSync(config) ? sha(fs.readFileSync(config)) : null,
      entries: storeEntries(copy).map((e) => JSON.stringify(project(e))).sort(),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function runStateOf(run) {
  const state = {
    key: `${run.runName}|${run.arm}|${run.seed}`,
    teachSeen: [...run.teachSeen].sort(),
    initDone: Boolean(run.initDone),
    sessionRan: Boolean(run.sessionRan),
    taught: run.taught.map((l) => l.id),
    changes: [...run.changes].map(([rel, { before, after }]) => [rel, sha(before), sha(after)]).sort(byFirst),
    captured: [...run.captured].map(([id, c]) => [id, c.captured, c.capturedAny]).sort(byFirst),
    seenErrors: [...run.seenErrors].sort(),
    launchEnvKeys: Object.keys(run.launchEnv).sort(),
  };
  if (HIPPO_ARMS.has(run.arm)) state.stores = { work: storeState(path.join(run.dirs.work, '.hippo')), global: storeState(run.dirs.hippoHome) };
  return state;
}

export function ctxStateOf(ctx) {
  return {
    leakedRuns: [...ctx.leakedRuns].sort(byFirst),
    foreignDirs: ctx.foreignDirs.map((f) => [f.path, f.order]),
    records: ctx.records.length,
    progress: ctx.progress.last ?? null,
  };
}

export function stateLine(ctx, runs, order) {
  return { order, ctx: ctxStateOf(ctx), runs: [...runs.values()].map(runStateOf).sort((a, b) => (a.key < b.key ? -1 : 1)) };
}

export function dumpState(ctx, runs, order) {
  if (ctx.stateDump) fs.appendFileSync(ctx.stateDump, `${JSON.stringify(stateLine(ctx, runs, order))}\n`);
}

export function crashPoint(ctx, name) {
  const at = ctx.crashAt;
  if (!at || at.name !== name) return;
  at.seen = (at.seen ?? 0) + 1;
  if (at.seen === at.nth) process.exit(CRASH_EXIT);
}

export function appendLine(ctx, file, text) {
  const at = ctx.crashAt;
  if (at?.name === 'torn-append') {
    at.seen = (at.seen ?? 0) + 1;
    if (at.seen === at.nth) {
      fs.appendFileSync(file, text.slice(0, Math.floor(text.length / 2)));
      process.exit(CRASH_EXIT);
    }
  }
  fs.appendFileSync(file, text);
}

const CHECKPOINT_KEEP = 2;

function checkpointFiles(abs, rel, acc) {
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return acc;
  if (st.isSymbolicLink()) acc.push({ path: rel, link: fs.readlinkSync(abs) });
  else if (st.isDirectory()) {
    for (const n of fs.readdirSync(abs).sort()) if (!(rel === '' && n === 'venv')) checkpointFiles(path.join(abs, n), rel ? `${rel}/${n}` : n, acc);
  } else acc.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
  return acc;
}

export function checkpointRun(ctx, run, order) {
  if (!ctx.checkpointSeam) return;
  const r = { name: run.runName, arm: run.arm, seed: run.seed };
  const dir = path.join(ctx.checkpointSeam, `${r.name}-${r.arm}-seed${r.seed}`);
  const dest = path.join(dir, String(order));
  fs.rmSync(dest, { recursive: true, force: true });
  const files = checkpointFiles(run.dirs.root, '', []).map((f) => {
    if (f.link !== undefined) return f;
    const bytes = fs.readFileSync(path.join(run.dirs.root, f.path));
    fs.mkdirSync(path.dirname(path.join(dest, 'root', f.path)), { recursive: true });
    fs.writeFileSync(path.join(dest, 'root', f.path), bytes);
    return { path: f.path, size: bytes.length, sha256: sha(bytes), mtimeMs: f.mtimeMs };
  });
  const manifest = { schema: 'z0-checkpoint/1', order, run: r, root: run.dirs.root.split(path.sep).join('/'), takenAt: new Date().toISOString(), recordsAtTake: ctx.records.length, ok: true, excluded: ['venv'], files };
  fs.writeFileSync(path.join(dest, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  for (const old of fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => b - a).slice(CHECKPOINT_KEEP)) fs.rmSync(path.join(dir, String(old)), { recursive: true, force: true });
}
