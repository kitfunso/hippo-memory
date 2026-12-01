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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitEnv } from '../lib/git-env.mjs';
import {
  advance,
  entryProblems,
  isReplayable,
  LEDGER_FILE,
  patchFiles,
  PLANTS_FILE,
  protectedFiles,
  readLedger,
  readPlants,
  writeLedger,
} from './ledger.mjs';
import { pinnedTestProblem, wrapPinnedTest } from './pinned-test.mjs';

const PLANT_DIR_NAME = 'plants';
const PHASE_TIMEOUT_MS = 20 * 60 * 1000;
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
  rmSync(dest, { recursive: true, force: true });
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
    const text = readFileSync(path, 'latin1').replaceAll('\r\n', '\n');
    return `${createHash('sha1').update(text).digest('hex')} ${(statSync(path).mode & 0o777).toString(8)}`;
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

function applyPatch(dest, patchFile, plant) {
  const refused = vetPatch(patchFile, plant);
  if (refused) return { ok: false, detail: refused };
  const init = run('git', ['init', '--quiet'], dest);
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
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

function readReport(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function judgePlant(pin, plant, throws) {
  if (pin.state === 'passed') return { result: 'PASS', detail: '' };
  if (pin.state !== 'failed') return setup('setup', `test "${pin.title}" ${pin.state}, not run`);
  const errors = pin.errors ?? [];
  const first = firstLine(errors[0]);
  if (errors.length !== 1) {
    return setup('unpinned', `the pinned test holds ${errors.length} errors, not one: ${first}`);
  }
  const [message] = pin.messages ?? [];
  if (!message?.includes(plant.failure)) {
    return setup('unpinned', `the pinned test failed, but not with "${plant.failure}": ${first}`);
  }
  if (!throws.some((thrown) => thrown.row === plant.id && thrown.message === message)) {
    return setup('unpinned', `the pinned test failed, but its function did not throw that error: ${first}`);
  }
  return { result: 'FAIL', detail: counterexampleOf(errors) };
}

function shutdownFault(report) {
  const unhandled = report.unhandled ?? [];
  if (unhandled.length > 0) return `vitest caught an error outside any test: ${firstLine(unhandled[0])}`;
  if (!report.closed) return 'vitest wrote its report but never reached its exit: it was stopped';
  const closing = report.closed.errors ?? [];
  if (closing.length > 0) return `vitest recorded an error after its report: ${firstLine(closing[0])}`;
  if (report.closed.forced) return 'vitest did not shut down by itself: its close timed out and it forced the exit';
  return report.closed.drained ? null : 'vitest did not shut down by itself: the process exited before it drained';
}

function runFault(report, owner, plant, exit) {
  const shutdown = shutdownFault(report);
  if (shutdown) return shutdown;
  if (!owner) return `vitest reported no result for ${plant.owner}`;
  const outside = [...(owner.errors ?? []), ...(owner.suiteErrors ?? [])];
  if ((owner.tests ?? []).length === 0) return `owner test did not load: ${firstLine(outside[0])}`;
  if (outside.length > 0) return `${plant.owner} failed outside its tests: ${firstLine(outside[0])}`;
  const hook = (owner.brokenHooks ?? [])[0];
  if (hook) return `the ${hook} hook failed`;
  const red = owner.tests.some((test) => test.state === 'failed');
  const ended = red ? 'failed' : 'passed';
  const fileEnded = owner.state === ended || (!red && owner.state === 'skipped');
  if (fileEnded && report.reason === ended && exit === (red ? 1 : 0)) return null;
  const tests = red ? 'a test failed' : 'no test failed';
  return `vitest ended ${report.reason} with exit code ${exit} and ${plant.owner} ${owner.state}, but ${tests}`;
}

function judge(report, plant, phase, exit, throws) {
  const owner = report.modules?.find((entry) => String(entry.id).replaceAll('\\', '/').endsWith(`/${plant.owner}`));
  const fault = runFault(report, owner, plant, exit);
  if (fault) return setup('setup', fault);
  const pinned = owner.tests.filter((test) => test.title === plant.assertion);
  if (pinned.length !== 1) {
    return setup('setup', `${pinned.length} tests titled "${plant.assertion}" in ${plant.owner}, expected 1`);
  }
  const [pin] = pinned;
  const rerun = owner.tests.find((test) => test.reruns > 0);
  if (rerun) return setup('setup', `test "${rerun.title}" ran more than once; a replay runs each test once`);
  const hooked = owner.tests.find((test) => test.state !== 'skipped' && test.brokenHooks?.length > 0);
  if (hooked) {
    const kind = hooked === pin && phase === 'plant' ? 'unpinned' : 'setup';
    const error = firstLine(hooked.errors?.[0]);
    return setup(kind, `a ${hooked.brokenHooks[0]} hook of "${hooked.title}" failed: ${error}`);
  }
  if (phase === 'plant') return judgePlant(pin, plant, throws);
  const failed = owner.tests.find((test) => test.state === 'failed');
  if (failed) return { result: 'FAIL', detail: counterexampleOf(failed.errors) };
  return pin.state === 'passed'
    ? { result: 'PASS', detail: '' }
    : setup('setup', `test "${pin.title}" ${pin.state}, not run`);
}

function withWrappedOwner(dest, plant, side, act) {
  const file = join(dest, plant.owner);
  const text = readFileSync(file, 'utf8');
  copyFileSync(WRAP, join(dest, RUN_WRAP));
  const from = relative(dirname(file), join(dest, RUN_WRAP)).replaceAll('\\', '/');
  const wrap = (body) => `__replayWrap(${JSON.stringify(side)}, ${JSON.stringify(plant.id)}, ${body})`;
  writeFileSync(file, `${wrapPinnedTest(file, plant.assertion, wrap)}\nimport { __replayWrap } from './${from}';\n`);
  try {
    return act();
  } finally {
    writeFileSync(file, text);
  }
}

function readThrows(side) {
  if (!existsSync(side)) return [];
  return readFileSync(side, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function stopped(done, timeoutMs) {
  if (done.error?.code === 'ETIMEDOUT') return `vitest ran past ${timeoutMs / 1000} s and was stopped`;
  if (done.error) return `vitest did not run: ${done.error.message}`;
  if (done.signal) return `vitest was stopped by ${done.signal}`;
  return done.status === null ? 'vitest ended with no exit code' : null;
}

function runOwner(dest, plant, phase, timeoutMs) {
  const out = join(dest, `.replay-${phase}.json`);
  const side = join(dest, `.replay-${phase}.throws`);
  rmSync(out, { force: true });
  rmSync(side, { force: true });
  const vitest = join(dest, 'node_modules', 'vitest', 'vitest.mjs');
  const args = [vitest, 'run', plant.owner, '--retry=0', `--reporter=${REPORTER}`, `--outputFile=${out}`];
  const done = withWrappedOwner(dest, plant, side, () => run(process.execPath, args, dest, timeoutMs));
  const halted = stopped(done, timeoutMs);
  if (halted) return setup('setup', halted);
  const report = readReport(out);
  return report === null
    ? setup('setup', `vitest wrote no report: ${done.tail}`)
    : judge(report, plant, phase, done.status, readThrows(side));
}

function runPlantPhase(ctx, plant) {
  const dest = snapshot(ctx.root, ctx.modules);
  try {
    const patched = applyPatch(dest, join(ctx.root, plant.patch), plant);
    if (!patched.ok) return setup('patch', patched.detail);
    const built = build(dest, plant.build, ctx.timeoutMs);
    if (!built.ok) return setup('build', built.detail);
    return runOwner(dest, plant, 'plant', ctx.timeoutMs);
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
  const phases = [clean, plant, restore].filter(Boolean);
  if (phases.some((phase) => phase.result === 'SETUP')) return 'setup';
  if (clean.result !== 'PASS') return 'fail';
  if (plant.result === 'PASS') return 'stuck';
  return restore?.result === 'PASS' ? 'proved' : 'fail';
}

function replayPlant(ctx, plant) {
  const tree = cleanTree(ctx, plant.build);
  const clean = tree.built.ok ? runOwner(tree.dest, plant, 'clean', ctx.timeoutMs) : setup('build', tree.built.detail);
  if (clean.result !== 'PASS') return { clean, plant: null, restore: null, verdict: verdictOf(clean, null, null) };
  const planted = runPlantPhase(ctx, plant);
  const restore = planted.result === 'FAIL' ? runOwner(tree.dest, plant, 'restore', ctx.timeoutMs) : null;
  return { clean, plant: planted, restore, verdict: verdictOf(clean, planted, restore) };
}

function missing(id, why) {
  return { id, behaviour: '', state: null, clean: setup('setup', why), plant: null, restore: null, verdict: 'setup' };
}

function replayRow(ctx, { plants, rows }, id) {
  const plant = plants.find((entry) => entry.id === id);
  const row = rows.get(id);
  if (!plant || !row) return missing(id, `no plant or no ledger row for ${id}; see ${PLANTS_FILE} and ${LEDGER_FILE}`);
  if (!isReplayable(row)) return missing(id, `row ${id} is ${row.state}, which has no plant to replay`);
  const problems = entryProblems(plant, row);
  if (problems.length > 0) return missing(id, problems.join('; '));
  const unpinned = pinnedTestProblem(join(ctx.root, plant.owner), plant.assertion);
  if (unpinned) return missing(id, `plant ${id}: ${plant.owner} ${unpinned}`);
  const { behaviour, state } = row;
  return { id, behaviour, state, build: plant.build, owner: plant.owner, ...replayPlant(ctx, plant) };
}

function select(root, ids) {
  const ledger = readLedger(root);
  const plants = readPlants(root);
  const rows = new Map([...ledger.rows, ...ledger.intake].map((row) => [row.id, row]));
  const wanted =
    ids.length > 0 ? ids : plants.map((plant) => plant.id).filter((id) => isReplayable(rows.get(id) ?? { state: '' }));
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
  const chosen = select(root, ids);
  const { ledger, plants, rows, wanted } = chosen;
  const modules = resolve(opts.modules ?? join(root, 'node_modules'));
  const ctx = { root, modules, timeoutMs: opts.timeoutMs ?? PHASE_TIMEOUT_MS, cleans: new Map() };
  const results = [];
  try {
    for (const id of wanted) results.push(replayRow(ctx, chosen, id));
  } finally {
    for (const { dest } of ctx.cleans.values()) drop(dest);
  }
  const others =
    ids.length > 0
      ? []
      : [...rows.values()].filter((row) => !wanted.includes(row.id)).map(({ id, state }) => ({ id, state }));
  const kept = opts.write ? keepLedger(ledger, rows, results, plants) : { changed: false, notes: {} };
  if (kept.changed) writeLedger(root, ledger);
  return { results, others, notes: kept.notes, written: kept.changed };
}

const LEDGER_WORD = { proved: 'proved', stuck: 'stuck', fail: 'not proved', setup: 'setup error, not proved' };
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

function parseArgs(argv) {
  const opts = { ids: [], json: false, write: false, root: null, modules: null, timeoutMs: PHASE_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--write') opts.write = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (arg === '--node-modules' && argv[i + 1]) opts.modules = resolve(argv[++i]);
    else if (arg === '--timeout' && argv[i + 1]) opts.timeoutMs = secondsOf(argv[++i]);
    else if (/^DI?-\d{4}$/.test(arg)) opts.ids.push(arg);
    else {
      throw new Error(
        `unknown argument ${arg}; use ids like D-0001, --json, --write, --root <dir>, --node-modules <dir>, --timeout <seconds>`,
      );
    }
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
  if (results.some((result) => result.verdict === 'setup')) return 2;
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
  const commit = headOf(root);
  const done = replay(root, opts.ids, { write: opts.write, modules: opts.modules, timeoutMs: opts.timeoutMs });
  if (opts.json) console.log(JSON.stringify({ commit, ...done }));
  else printText(commit, done);
  process.exitCode = done.results.length === 0 ? 2 : exitCodeOf(done.results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`replay failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
