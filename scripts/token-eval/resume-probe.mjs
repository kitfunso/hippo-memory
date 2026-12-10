import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { childEnv, taskEnv } from './arms.mjs';
import { git, sh } from './exec.mjs';
import { createVenv } from './homes.mjs';
import { runShape } from './runs.mjs';
import { refuse } from './resume-state.mjs';
import { checkoutBase, instructionSnapshot, rm } from './workspace.mjs';

const slash = (p) => p.split('\\').join('/');
const PROBE_PREFIX = 'z0-resume-probe-';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redirectEnv(env, from, to) {
  const root = slash(path.resolve(from)).replace(/\/+$/, '');
  const pattern = new RegExp(`${[...root].map((c) => (c === '/' ? '[\\\\/]' : escape(c))).join('')}(?=[\\\\/]|$|${escape(path.delimiter)})`, 'gi');
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? v.replace(pattern, () => to) : v]));
}

const sameSnap = (a, b) => a.size === b.size && [...a].every(([rel, bytes]) => b.has(rel) && b.get(rel).equals(bytes));

function probeOnce(look, step, dir) {
  const { t, sequence: s, arm, seed } = step;
  const shape = runShape(look.shapeCtx, s, arm, seed, step.runName ?? s.id);
  const mirror = path.join(dir, 'out');
  const launchEnv = redirectEnv(shape.launchEnv, look.outDir, mirror);
  const cache = path.join(dir, 'cache');
  git(['clone', '--quiet', '--shared', '--no-checkout', path.join(look.cacheDir, s.id), cache], dir);
  const work = path.join(dir, 'work');
  let env = launchEnv;
  if (look.venv) {
    const venv = path.join(dir, 'venv');
    const made = createVenv(venv, childEnv(launchEnv), dir);
    if (made.status !== 0) return { status: made.status };
    env = taskEnv(launchEnv, venv, look.venv);
  }
  checkoutBase(cache, work, s.id, t, arm);
  const before = instructionSnapshot(work);
  const r = sh(t.setup, work, childEnv(env));
  return { status: r.status, same: sameSnap(before, instructionSnapshot(work)) };
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

export function removeProbe(dir, remove = rm) {
  for (let attempt = 1; ; attempt++) {
    try {
      return remove(dir);
    } catch (err) {
      if (attempt >= 6 || (err.cause ?? err).code !== 'EBUSY') throw err;
      Atomics.wait(PAUSE, 0, 0, attempt * 500);
    }
  }
}

export function probeSetup(look, step) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), PROBE_PREFIX));
    try {
      const r = probeOnce(look, step, dir);
      if (r.status === 0) return r.same;
    } finally {
      removeProbe(dir);
    }
  }
  return null;
}

export function setupBaselines(look, cells) {
  const covered = [];
  const done = new Map();
  for (const c of cells) {
    const id = `${c.step.sequence.id}/${c.step.taskId}`;
    if (!done.has(id)) {
      if (!c.step.t.setup) done.set(id, true);
      else {
        const same = probeSetup(look, c.step);
        if (same === null) refuse(`the setup of task ${id} failed twice in a scratch copy, so whether it changes instruction files cannot be told`, 'setup-probe-failed');
        done.set(id, same);
      }
      if (done.get(id) === false) refuse(`the setup of task ${id} changes instruction files, so the carry rebuild's baseline is not the runner's`, 'setup-baseline');
      covered.push(id);
    }
  }
  return covered;
}
