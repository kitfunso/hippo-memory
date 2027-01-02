#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from '../lib/git-env.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { removeDirOfWorker } from '../lib/remove-dir.mjs';
import {
  advance,
  entryProblems,
  isReplayable,
  LEDGER_FILE,
  patchFiles,
  PLANT_DIR,
  PLANTS_FILE,
  protectedFiles,
  readLedger,
  readPlants,
  writeLedger,
} from './ledger.mjs';
import { pinnedTestProblem, typescriptIn, wrapPinnedTest } from './pinned-test.mjs';

const PLANT_DIR_NAME = 'plants';
const PHASE_TIMEOUT_MS = 20 * 60 * 1000;
const BINARY_SNIFF_BYTES = 8000;
const REPORTER = fileURLToPath(new URL('./replay-reporter.mjs', import.meta.url));
const WRAP = fileURLToPath(new URL('./replay-wrap.mjs', import.meta.url));
const RUN_WRAP = '.replay-wrap.mjs';
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const BUILD_STEPS = {
  none: [],
  dist: [[NPM, 'run', 'build']],
  package: [
    [NPM, 'run', 'build:all'],
    [NPM, 'pack'],
  ],
};

function run(command, args, cwd, timeoutMs = PHASE_TIMEOUT_MS) {
  const env = Object.fromEntries(Object.entries(gitEnv()).filter(([key]) => !key.startsWith('VITEST')));
  const options = { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 };
  const done =
    command === NPM && process.platform === 'win32'
      ? spawnSync([command, ...args].join(' '), { ...options, shell: true })
      : spawnSync(command, args, options);
  const text = `${done.stdout ?? ''}${done.stderr ?? ''}`.trim();
  const tail = text.split('\n').slice(-6).join('\n');
  const { status, signal, error } = done;
  return { ok: status === 0 && !error, status, signal, error, tail };
}

function listFiles(root) {
  const out = spawnSync('git', ['-C', root, 'ls-files', '-z', '-c', '-o', '--exclude-standard'], {
    encoding: 'utf8',
    env: gitEnv(),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (out.status !== 0) throw new Error(`git ls-files failed in ${root}: ${out.stderr.trim()}`);
  return out.stdout.split('\0').filter(Boolean);
}

function copyTree(root, modules, dest) {
  const made = new Set([dest]);
  for (const file of listFiles(root)) {
    const from = join(root, file);
    if (!existsSync(from)) continue;
    const to = join(dest, file);
    if (!made.has(dirname(to))) {
      mkdirSync(dirname(to), { recursive: true });
      made.add(dirname(to));
    }
    copyFileSync(from, to);
  }
  if (existsSync(modules)) symlinkSync(modules, join(dest, 'node_modules'), 'junction');
}

function snapshot(root, modules) {
  const dest = mkdtempSync(join(tmpdir(), 'hippo-replay-'));
  try {
    copyTree(root, modules, dest);
    return dest;
  } catch (err) {
    drop(dest);
    throw err;
  }
}

function unlink(link) {
  try {
    unlinkSync(link);
  } catch {
    rmdirSync(link);
  }
}

function drop(dest) {
  const link = join(dest, 'node_modules');
  if (existsSync(link)) unlink(link);
  removeDirOfWorker(dest);
}

function build(dest, kind, timeoutMs) {
  for (const [command, ...args] of BUILD_STEPS[kind]) {
    const step = run(command, args, dest, timeoutMs);
    if (!step.ok) return { ok: false, detail: `${command} ${args.join(' ')} failed: ${step.tail}` };
  }
  return { ok: true, detail: '' };
}

function fingerprints(dest, files) {
  return files.map((file) => {
    const path = join(dest, file);
    if (!existsSync(path)) return 'missing';
    const bytes = readFileSync(path);
    const binary = bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
    const data = binary ? bytes : bytes.toString('latin1').replaceAll('\r\n', '\n');
    return `${createHash('sha1').update(data).digest('hex')} ${(statSync(path).mode & 0o777).toString(8)}`;
  });
}

function vetPatch(patchFile, plant) {
  let touched;
  try {
    touched = patchFiles(patchFile);
  } catch (err) {
    return err.message;
  }
  const refused = [...protectedFiles(touched), ...touched.filter((file) => file === plant.owner)];
  if (refused.length > 0) {
    return `patch changes ${[...new Set(refused)].join(', ')}; a plant may not change the owner test, its setup files or tests/_helpers`;
  }
  if (JSON.stringify(touched) !== JSON.stringify([...plant.files].sort())) {
    return `patch touches ${touched.join(', ') || 'no file'}, but ${PLANTS_FILE} lists ${plant.files.join(', ')}`;
  }
  return null;
}

const LOCKED = /\b(?:EPERM|EACCES|EBUSY)\b|Permission denied/;

// A busy Windows PC can hold the new config file for a moment.
/** @param {(command: string, args: string[], cwd: string) => { ok: boolean, tail: string, error?: NodeJS.ErrnoException }} [runGit] */
export function initRepo(dest, runGit = run) {
  let init = runGit('git', ['init', '--quiet'], dest);
  for (let retry = 0; retry < 3 && !init.ok && LOCKED.test(`${init.error?.code} ${init.tail}`); retry += 1) {
    init = runGit('git', ['init', '--quiet'], dest);
  }
  return init;
}

function applyPatch(dest, patchFile, plant) {
  const refused = vetPatch(patchFile, plant);
  if (refused) return { ok: false, detail: refused };
  // The patch check uses one folder for every plant, since a git init costs more than the patch on Windows.
  const init = existsSync(join(dest, '.git')) ? { ok: true } : initRepo(dest);
  if (!init.ok) return { ok: false, detail: `git init failed: ${init.tail}` };
  const files = plant.files;
  const before = fingerprints(dest, files);
  const check = run('git', ['apply', '--check', patchFile], dest);
  if (!check.ok) return { ok: false, detail: `git apply --check failed: ${check.tail}` };
  const applied = run('git', ['apply', patchFile], dest);
  if (!applied.ok) return { ok: false, detail: `git apply failed: ${applied.tail}` };
  const changed = fingerprints(dest, files).some((print, index) => print !== before[index]);
  return changed ? { ok: true, detail: '' } : { ok: false, detail: 'git apply ran but changed no file' };
}

function setup(kind, detail) {
  return { result: 'SETUP', kind, detail };
}

const firstLine = (text) => String(text ?? '').split('\n')[0];

function counterexampleOf(messages) {
  const text = (messages ?? []).join('\n');
  const found = /smallest failing input: ([\s\S]*?)(?:\n(?=\S)|$)/.exec(text);
  const line = (found ? found[1] : (text.split('\n')[0] ?? '')).replace(/\s+/g, ' ').trim();
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

function readReport(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readEntries(file) {
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: 'fault', what: 'a torn log line', text: line };
      }
    });
}

function stopped(done, timeoutMs) {
  if (done.error?.code === 'ETIMEDOUT') return `vitest ran past ${timeoutMs / 1000} s and was stopped`;
  if (done.error) return `vitest did not run: ${done.error.message}`;
  if (done.signal) return `vitest was stopped by ${done.signal}`;
  return done.status === null ? 'vitest ended with no exit code' : null;
}

function watchGap(events) {
  if (events?.[0]?.type !== 'armed') {
    return 'the replay reporter never armed its event log, so nothing shows how the run went';
  }
  const fault = events.find((entry) => entry.type === 'fault');
  if (fault) return `${fault.what}: ${firstLine(fault.text)}`;
  const exit = events.findIndex((entry) => entry.type === 'exit');
  if (exit < 0) return 'vitest never reached its exit event: it was stopped';
  if (events[exit - 1]?.type === 'drained') return null;
  return 'vitest did not shut down by itself: the process exited before it drained';
}

function openHook(events, tests) {
  const open = new Map();
  for (const entry of events.filter((event) => event.type === 'hook')) {
    const key = `${entry.entity} ${entry.name}`;
    const count = (open.get(key)?.count ?? 0) + (entry.edge === 'start' ? 1 : -1);
    open.set(key, { ...entry, count });
  }
  const broken = [...open.values()].find((hook) => hook.count !== 0);
  if (!broken) return null;
  const error = tests.find((test) => test.id === broken.entity)?.errors?.[0];
  return `the ${broken.name} hook of ${broken.label} failed${error ? `: ${firstLine(error)}` : ''}`;
}

function ownerGap(modules, plant) {
  const [owner] = modules;
  if (modules.length === 1 && String(owner.id).replaceAll('\\', '/').endsWith(`/${plant.owner}`)) return null;
  if (modules.length === 0) return `vitest reported no result for ${plant.owner}`;
  const files = modules.map((entry) => String(entry.id).replaceAll('\\', '/')).join(', ');
  return `vitest ran ${modules.length} test files (${files}); a proof needs one execution of ${plant.owner}, in one project`;
}

function endGap(report, owner, plant, exit) {
  const red = owner.tests.some((test) => test.state === 'failed');
  const ended = red ? 'failed' : 'passed';
  const fileEnded = owner.state === ended || (!red && owner.state === 'skipped');
  if (fileEnded && report.reason === ended && exit === (red ? 1 : 0)) return null;
  const tests = red ? 'a test failed' : 'no test failed';
  return `vitest ended ${report.reason} with exit code ${exit} and ${plant.owner} ${owner.state}, but ${tests}`;
}

function runGap(run, plant) {
  const watched = watchGap(run.events);
  if (watched) return watched;
  if (run.report === null) return `vitest wrote no report: ${run.tail}`;
  const unhandled = run.report.unhandled ?? [];
  if (unhandled.length > 0) return `vitest caught an error outside any test: ${firstLine(unhandled[0])}`;
  const modules = run.report.modules ?? [];
  const owned = ownerGap(modules, plant);
  if (owned) return owned;
  const [owner] = modules;
  const outside = [...(owner.errors ?? []), ...(owner.suiteErrors ?? [])];
  if ((owner.tests ?? []).length === 0) return `owner test did not load: ${firstLine(outside[0])}`;
  if (outside.length > 0) return `${plant.owner} failed outside its tests: ${firstLine(outside[0])}`;
  const rerun = owner.tests.find((test) => test.reruns > 0);
  if (rerun) return `test "${rerun.title}" ran more than once; a replay runs each test once`;
  const skipped = owner.tests.find((test) => test.state === 'skipped' && test.neverRan !== true);
  if (skipped) {
    return `test "${skipped.title}" skipped itself while it ran, and vitest drops the errors of such a test; skip it up front with it.skipIf`;
  }
  const hook = openHook(run.events, owner.tests);
  if (hook) return hook;
  return endGap(run.report, owner, plant, run.status);
}

function bodyOf(log, plant, pin) {
  const own = log.every((entry) => entry.row === plant.id && entry.id === pin.id);
  if (own && log.length === 2 && log[0].event === 'start') return log[1];
  const read = log.map((entry) => `${entry.event ?? entry.what} of ${entry.id ?? 'no test'}`).join(', ');
  const why = `the body log of "${pin.title}" holds ${read || 'nothing'}; a proof needs one start and one end, both from test ${pin.id}`;
  return { event: 'unread', why };
}

const PASS = { result: 'PASS', detail: '' };

function cleanOutcome(owner, pin, body) {
  const failed = owner.tests.find((test) => test.state === 'failed');
  if (failed) return { result: 'FAIL', detail: counterexampleOf(failed.errors) };
  if (body.event === 'returned') return PASS;
  return setup('setup', body.why ?? `test "${pin.title}" passed, but its body ${body.event}`);
}

function plantOutcome(pin, plant, body) {
  if (pin.state === 'passed') {
    if (body.event === 'returned') return PASS;
    return setup('setup', body.why ?? `test "${pin.title}" passed, but its body ${body.event}`);
  }
  const errors = pin.errors ?? [];
  const first = firstLine(errors[0]);
  if (errors.length !== 1) return setup('unpinned', `the pinned test holds ${errors.length} errors, not one: ${first}`);
  const [message] = pin.messages ?? [];
  if (!message?.includes(plant.failure)) {
    return setup('unpinned', `the pinned test failed, but not with "${plant.failure}": ${first}`);
  }
  if (body.event !== 'threw') {
    return setup(
      'unpinned',
      body.why ?? `the pinned test failed after its body returned, so its body did not throw: ${first}`,
    );
  }
  if (body.aborted !== false) {
    return setup(
      'unpinned',
      `the body threw after vitest aborted the test (a timeout), so the throw is not the plant's: ${first}`,
    );
  }
  if (body.message !== message) {
    return setup('unpinned', `the pinned test failed, but its body threw another error: ${firstLine(body.message)}`);
  }
  return { result: 'FAIL', detail: counterexampleOf(errors) };
}

function judge(run, plant, phase) {
  const gap = runGap(run, plant);
  if (gap) return setup('setup', gap);
  const [owner] = run.report.modules;
  const pinned = owner.tests.filter((test) => test.title === plant.assertion);
  if (pinned.length !== 1) {
    return setup('setup', `${pinned.length} tests titled "${plant.assertion}" in ${plant.owner}, expected 1`);
  }
  const [pin] = pinned;
  if (pin.state === 'skipped') return setup('setup', `test "${pin.title}" skipped, not run`);
  const body = bodyOf(run.log, plant, pin);
  return phase === 'plant' ? plantOutcome(pin, plant, body) : cleanOutcome(owner, pin, body);
}

function unusedName(text, base) {
  let name = base;
  for (let count = 1; text.includes(name); count++) name = `${base}${count}`;
  return name;
}

function withWrappedOwner(ts, dest, plant, log, act) {
  const file = join(dest, plant.owner);
  const text = readFileSync(file, 'utf8');
  const runWrap = join(dest, RUN_WRAP);
  const from = relative(dirname(file), runWrap).replaceAll('\\', '/');
  const name = unusedName(text, '__replayWrap');
  const wrap = (test) => `${name}(${JSON.stringify(log)}, ${JSON.stringify(plant.id)}, ${test})`;
  const wrapped = `${wrapPinnedTest(ts, file, plant.assertion, wrap)}\nimport { __replayWrap as ${name} } from './${from}';\n`;
  try {
    copyFileSync(WRAP, runWrap);
    writeFileSync(file, wrapped);
    return act();
  } finally {
    writeFileSync(file, text);
    rmSync(runWrap, { force: true });
  }
}

function runOwner(dest, plant, phase, ctx) {
  const out = join(dest, `.replay-${phase}.json`);
  const events = `${out}.events`;
  const log = join(dest, `.replay-${phase}.body`);
  for (const file of [out, events, log]) rmSync(file, { force: true });
  const vitest = join(dest, 'node_modules', 'vitest', 'vitest.mjs');
  const args = [vitest, 'run', plant.owner, '--retry=0', `--reporter=${REPORTER}`, `--outputFile=${out}`];
  const done = withWrappedOwner(ctx.ts, dest, plant, log, () => run(process.execPath, args, dest, ctx.timeoutMs));
  const halted = stopped(done, ctx.timeoutMs);
  if (halted) return setup('setup', halted);
  const evidence = { status: done.status, tail: done.tail, report: readReport(out), events: readEntries(events) };
  return judge({ ...evidence, log: readEntries(log) ?? [] }, plant, phase);
}

function runPlantPhase(ctx, plant) {
  const dest = snapshot(ctx.root, ctx.modules);
  try {
    const patched = applyPatch(dest, join(ctx.root, plant.patch), plant);
    if (!patched.ok) return setup('patch', patched.detail);
    const built = build(dest, plant.build, ctx.timeoutMs);
    if (!built.ok) return setup('build', built.detail);
    return runOwner(dest, plant, 'plant', ctx);
  } finally {
    drop(dest);
  }
}

function cleanTree(ctx, kind) {
  if (!ctx.cleans.has(kind)) {
    const tree = { dest: snapshot(ctx.root, ctx.modules), built: { ok: false, detail: 'the build did not run' } };
    ctx.cleans.set(kind, tree);
    tree.built = build(tree.dest, kind, ctx.timeoutMs);
  }
  return ctx.cleans.get(kind);
}

function verdictOf(clean, plant, restore) {
  if (clean.result === 'PASS' && plant?.result === 'FAIL' && restore?.result === 'PASS') return 'proved';
  return clean.result === 'PASS' && plant?.result === 'PASS' ? 'stuck' : 'unproven';
}

const said = (name, phase) => `${name}: ${word(phase)}${phase.detail ? `, ${phase.detail}` : ''}`;

function reasonOf(clean, plant, restore) {
  if (clean.result !== 'PASS') return said('clean', clean);
  if (plant.result === 'PASS') return 'plant: the pinned test stayed green, so the property missed the plant';
  if (plant.result !== 'FAIL') return said('plant', plant);
  return restore.result === 'PASS' ? null : said('restore', restore);
}

function outcome(clean, plant, restore) {
  return { clean, plant, restore, verdict: verdictOf(clean, plant, restore), reason: reasonOf(clean, plant, restore) };
}

function replayPlant(ctx, plant) {
  const tree = cleanTree(ctx, plant.build);
  const clean = tree.built.ok ? runOwner(tree.dest, plant, 'clean', ctx) : setup('build', tree.built.detail);
  if (clean.result !== 'PASS') return outcome(clean, null, null);
  const planted = runPlantPhase(ctx, plant);
  const restore = planted.result === 'FAIL' ? runOwner(tree.dest, plant, 'restore', ctx) : null;
  return outcome(clean, planted, restore);
}

function missing(id, why) {
  return { id, behaviour: '', state: null, ...outcome(setup('setup', why), null, null) };
}

function replayRow(ctx, { plants, rows }, id) {
  const plant = plants.find((entry) => entry.id === id);
  const row = rows.get(id);
  if (!plant || !row) return missing(id, `no plant or no ledger row for ${id}; see ${PLANTS_FILE} and ${LEDGER_FILE}`);
  if (!isReplayable(row)) return missing(id, `row ${id} is ${row.state}, which has no plant to replay`);
  const problems = entryProblems(plant, row);
  if (problems.length > 0) return missing(id, problems.join('; '));
  const unpinned = pinnedTestProblem(ctx.ts, join(ctx.root, plant.owner), plant.assertion);
  if (unpinned) return missing(id, `plant ${id}: ${plant.owner} ${unpinned}`);
  const { behaviour, state } = row;
  return { id, behaviour, state, build: plant.build, owner: plant.owner, ...replayPlant(ctx, plant) };
}

/**
 * One part of the plants, with an even count of each build kind, as a build is the slow part of a replay.
 * @template {{ build: string }} P
 * @param {readonly P[]} plants
 * @param {{ index: number, count: number }} shard
 * @returns {P[]}
 */
export function inShard(plants, { index, count }) {
  /** @type {Record<string, number>} */
  const seen = {};
  return plants.filter(({ build: kind }) => {
    seen[kind] = (seen[kind] ?? 0) + 1;
    return seen[kind] % count === index % count;
  });
}

function select(root, ids, { provedOnly = false, shard = { index: 1, count: 1 } } = {}) {
  const ledger = readLedger(root);
  const plants = readPlants(root);
  const rows = new Map([...ledger.rows, ...ledger.intake].map((row) => [row.id, row]));
  const state = (id) => rows.get(id)?.state ?? '';
  const runs = (id) => (provedOnly ? state(id) === 'proved' : isReplayable({ state: state(id) }));
  const replayable = plants.filter((plant) => runs(plant.id));
  const wanted = ids.length > 0 ? ids : inShard(replayable, shard).map((plant) => plant.id);
  return { ledger, plants, rows, wanted };
}

function keepLedger(ledger, rows, results, plants) {
  const notes = {};
  let changed = false;
  for (const result of results) {
    if (result.verdict !== 'proved' && result.verdict !== 'stuck') continue;
    if (result.state === result.verdict) continue;
    const moved = advance(
      rows.get(result.id),
      result.verdict,
      plants.find((entry) => entry.id === result.id),
    );
    if (!moved) {
      notes[result.id] = `ledger file unchanged: ${result.id} is ${result.state} and cannot move to ${result.verdict}`;
      continue;
    }
    for (const list of [ledger.rows, ledger.intake]) {
      const at = list.findIndex((row) => row.id === result.id);
      if (at >= 0) list[at] = moved.row;
    }
    changed = true;
  }
  return { changed, notes };
}

function replay(root, ids, opts = {}) {
  const chosen = select(root, ids, opts);
  const { ledger, plants, rows, wanted } = chosen;
  const modules = resolve(opts.modules ?? join(root, 'node_modules'));
  const ts = typescriptIn(modules);
  const ctx = { root, modules, ts, timeoutMs: opts.timeoutMs ?? PHASE_TIMEOUT_MS, cleans: new Map() };
  const results = [];
  try {
    for (const id of wanted) results.push(replayRow(ctx, chosen, id));
  } finally {
    for (const { dest } of ctx.cleans.values()) drop(dest);
  }
  const others =
    ids.length > 0 || opts.provedOnly
      ? []
      : [...rows.values()].filter((row) => !wanted.includes(row.id)).map(({ id, state }) => ({ id, state }));
  const kept = opts.write ? keepLedger(ledger, rows, results, plants) : { changed: false, notes: {} };
  if (kept.changed) writeLedger(root, ledger);
  return { results, others, notes: kept.notes, written: kept.changed };
}

function patchCopy(root, plant, dest) {
  try {
    for (const file of plant.files) {
      const from = join(root, file);
      if (!existsSync(from)) continue;
      mkdirSync(dirname(join(dest, file)), { recursive: true });
      copyFileSync(from, join(dest, file));
    }
    return applyPatch(dest, join(root, plant.patch), plant);
  } finally {
    for (const file of plant.files) rmSync(join(dest, file), { force: true });
  }
}

function noPlantEntry(id) {
  const detail = `${PLANTS_FILE} has no entry for ${id}`;
  return { id, patch: `${PLANT_DIR}/${id}.patch`, files: [], ok: false, detail };
}

function checkPatches(root) {
  const ledger = readLedger(root);
  const plants = readPlants(root);
  const proved = [...ledger.rows, ...ledger.intake].filter((row) => row.state === 'proved');
  const dest = mkdtempSync(join(tmpdir(), 'hippo-patch-check-'));
  try {
    return proved.map(({ id }) => {
      const plant = plants.find((entry) => entry.id === id);
      if (!plant) return noPlantEntry(id);
      return { id, patch: plant.patch, files: plant.files, ...patchCopy(root, plant, dest) };
    });
  } finally {
    removeDirOfWorker(dest);
  }
}

function refreshLine({ id, patch, files }) {
  const tree = `../plant-${id}`;
  const names = files.length > 0 ? files.join(' ') : '<the files of the patch>';
  const steps = [
    `git worktree add --detach ${tree}`,
    `put the same defect back in ${names} there`,
    `git -C ${tree} diff -- ${names} > ${patch}`,
    `git worktree remove --force ${tree}`,
    `node scripts/defects/replay.mjs ${id}, which must print proved`,
  ];
  return `Fix: refresh ${patch} against this tree: ${steps.join('; ')}. See "Add a plant" in tests/property/README.md.`;
}

function patchCheckExit(results) {
  const stale = results.filter((result) => !result.ok);
  for (const result of stale) {
    console.error([`PATCH ERROR ${result.patch}`, result.detail, refreshLine(result)].join('\n'));
  }
  if (results.length === 0) console.error(`no proved plant to check; see ${LEDGER_FILE} and ${PLANTS_FILE}`);
  else if (stale.length > 0) console.error(`${stale.length} of ${results.length} proved plant patches do not apply`);
  else console.log(`all ${results.length} proved plant patches apply to this tree`);
  return results.length === 0 ? 2 : stale.length > 0 ? 1 : 0;
}

const LEDGER_WORD = { proved: 'proved', stuck: 'stuck', unproven: 'unproven' };
const KIND_WORD = {
  patch: 'PATCH ERROR',
  build: 'BUILD ERROR',
  setup: 'SETUP ERROR',
  unpinned: 'OTHER FAILURE',
};

function word(phase) {
  return phase.result === 'SETUP' ? KIND_WORD[phase.kind] : phase.result;
}

function line(label, what, phase) {
  const out = [`${label.padEnd(9)}${what.padEnd(43)} ${word(phase)}`];
  if (phase.detail) out.push(`${' '.repeat(9)}${phase.result === 'FAIL' ? 'counterexample: ' : ''}${phase.detail}`);
  return out;
}

function formatResult(result) {
  const out = [`${result.id}  ${result.behaviour}`];
  out.push(...line('clean', basename(result.owner ?? 'owner test'), result.clean));
  const built = result.build === 'none' ? 'no build' : 'rebuilt';
  if (result.plant) out.push(...line('plant', `${PLANT_DIR_NAME}/${result.id}.patch, ${built}`, result.plant));
  if (result.restore) out.push(...line('restore', 'clean build, again', result.restore));
  out.push(`${'ledger'.padEnd(9)}${result.id.padEnd(43)} ${LEDGER_WORD[result.verdict]}`);
  return out.join('\n');
}

function secondsOf(text) {
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`--timeout takes a number of seconds over 0, not ${text}`);
  }
  return seconds * 1000;
}

function shardOf(text) {
  const [index, count] = text.split('/').map(Number);
  if (!/^\d+\/\d+$/.test(text) || index < 1 || index > count) {
    throw new Error(`--shard takes a part and the number of parts, such as 2/6, not ${text}`);
  }
  return { index, count };
}

function parseArgs(argv) {
  const opts = {
    ids: [],
    json: false,
    write: false,
    root: null,
    modules: null,
    timeoutMs: PHASE_TIMEOUT_MS,
    provedOnly: false,
    checkPatches: false,
    shard: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--write') opts.write = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (arg === '--node-modules' && argv[i + 1]) opts.modules = resolve(argv[++i]);
    else if (arg === '--timeout' && argv[i + 1]) opts.timeoutMs = secondsOf(argv[++i]);
    else if (arg === '--shard' && argv[i + 1]) opts.shard = shardOf(argv[++i]);
    else if (arg === '--proved') opts.provedOnly = true;
    else if (arg === '--check-patches') opts.checkPatches = true;
    else if (/^DI?-\d{4}$/.test(arg)) opts.ids.push(arg);
    else {
      throw new Error(
        `unknown argument ${arg}; use ids like D-0001, --json, --write, --proved, --shard <part>/<parts>, --check-patches, --root <dir>, --node-modules <dir>, --timeout <seconds>`,
      );
    }
  }
  if (opts.checkPatches && (opts.ids.length > 0 || opts.json || opts.write || opts.provedOnly || opts.shard)) {
    throw new Error('--check-patches runs alone; the only argument it takes is --root <dir>');
  }
  if (opts.shard && (opts.ids.length > 0 || !opts.provedOnly)) {
    throw new Error('--shard splits the list of proved plants, so it needs --proved and takes no id');
  }
  return opts;
}

function headOf(root) {
  const env = gitEnv();
  const head = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', env });
  const dirty = spawnSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8', env });
  const sha = head.status === 0 ? head.stdout.trim() : 'no commit';
  return dirty.stdout.trim() === '' ? sha : `${sha}+changes`;
}

function exitCodeOf(results) {
  if (results.some((result) => result.verdict === 'unproven')) return 2;
  return results.every((result) => result.verdict === 'proved') ? 0 : 1;
}

function printText(commit, done) {
  console.log(`replay at ${commit}`);
  if (done.results.length === 0) console.log(`no plant to replay; see ${PLANTS_FILE}`);
  for (const result of done.results) console.log(formatResult(result));
  for (const other of done.others) console.log(`${other.id.padEnd(9)}${other.state}, no plant to replay`);
  if (done.others.length > 0) {
    const proved = done.results.filter((result) => result.verdict === 'proved').length;
    console.log(`${proved} of ${done.results.length + done.others.length} ledger rows proved`);
  }
  for (const note of Object.values(done.notes)) console.log(`         ${note}`);
  if (done.written) console.log(`wrote ${LEDGER_FILE}`);
  console.log('patch, build, setup errors and failures that are not the pinned one report apart from FAIL');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.root ?? fileURLToPath(new URL('../../', import.meta.url));
  if (opts.checkPatches) {
    process.exitCode = patchCheckExit(checkPatches(root));
    return;
  }
  const commit = headOf(root);
  const done = replay(root, opts.ids, {
    write: opts.write,
    modules: opts.modules,
    timeoutMs: opts.timeoutMs,
    provedOnly: opts.provedOnly,
    shard: opts.shard,
  });
  if (opts.json) console.log(JSON.stringify({ commit, ...done }));
  else printText(commit, done);
  process.exitCode = done.results.length === 0 ? 2 : exitCodeOf(done.results);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`replay failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
