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
