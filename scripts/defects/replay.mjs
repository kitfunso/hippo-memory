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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  advance,
  isReplayable,
  LEDGER_FILE,
  patchFiles,
  PLANTS_FILE,
  pinProblems,
  protectedFiles,
  readLedger,
  readPlants,
  writeLedger,
} from './ledger.mjs';

const PLANT_DIR_NAME = 'plants';
const PHASE_TIMEOUT_MS = 20 * 60 * 1000;
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const BUILD_STEPS = {
  none: [],
  dist: [[NPM, 'run', 'build']],
  package: [
    [NPM, 'run', 'build:all'],
    [NPM, 'pack'],
  ],
};

function run(command, args, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
  const options = { cwd, env, encoding: 'utf8', timeout: PHASE_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 };
  const done =
    command === NPM && process.platform === 'win32'
      ? spawnSync([command, ...args].join(' '), { ...options, shell: true })
      : spawnSync(command, args, options);
  const text = `${done.stdout ?? ''}${done.stderr ?? ''}`.trim();
  const tail = text.split('\n').slice(-6).join('\n');
  return { ok: done.status === 0 && !done.error, status: done.status, error: done.error, tail };
}

function listFiles(root) {
  const out = spawnSync('git', ['-C', root, 'ls-files', '-z', '-c', '-o', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (out.status !== 0) throw new Error(`git ls-files failed in ${root}: ${out.stderr.trim()}`);
  return out.stdout.split('\0').filter(Boolean);
}

function snapshot(root, modules) {
  const dest = mkdtempSync(join(tmpdir(), 'hippo-replay-'));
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
  return dest;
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

function build(dest, kind) {
  for (const [command, ...args] of BUILD_STEPS[kind]) {
    const step = run(command, args, dest);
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

function judgePlantFailure(failed, plant) {
  const messages = failed.failureMessages ?? [];
  if (messages.join('\n').includes(plant.failure)) return { result: 'FAIL', detail: counterexampleOf(messages) };
  const first = (messages[0] ?? 'no message').split('\n')[0];
  return setup('unpinned', `the pinned test failed, but not with "${plant.failure}": ${first}`);
}

function judge(report, plant, phase) {
  const file = report.testResults?.find((entry) => entry.name.replaceAll('\\', '/').endsWith(plant.owner));
  if (!file) return setup('setup', `vitest reported no result for ${plant.owner}`);
  const tests = file.assertionResults ?? [];
  if (tests.length === 0) {
    return setup('setup', `owner test did not load: ${String(file.message ?? '').split('\n')[0]}`);
  }
  const pinned = tests.filter((test) => test.title === plant.assertion);
  if (pinned.length !== 1) {
    return setup('setup', `${pinned.length} tests titled "${plant.assertion}" in ${plant.owner}, expected 1`);
  }
  const checked = phase === 'plant' ? pinned : tests;
  const failed = checked.find((test) => test.status === 'failed');
  if (failed && phase === 'plant') return judgePlantFailure(failed, plant);
  if (failed) return { result: 'FAIL', detail: counterexampleOf(failed.failureMessages) };
  const skipped = checked.find((test) => test.status !== 'passed');
  return skipped
    ? setup('setup', `test "${skipped.title}" ${skipped.status}, not run`)
    : { result: 'PASS', detail: '' };
}

function runOwner(dest, plant, phase) {
  const out = join(dest, `.replay-${phase}.json`);
  rmSync(out, { force: true });
  const vitest = join(dest, 'node_modules', 'vitest', 'vitest.mjs');
  const done = run(process.execPath, [vitest, 'run', plant.owner, '--reporter=json', `--outputFile=${out}`], dest);
  const report = readReport(out);
  return report === null ? setup('setup', `vitest wrote no report: ${done.tail}`) : judge(report, plant, phase);
}

function runPlantPhase(root, ctx, plant) {
  const dest = snapshot(root, ctx.modules);
  try {
    const patched = applyPatch(dest, join(root, plant.patch), plant);
    if (!patched.ok) return setup('patch', patched.detail);
    const built = build(dest, plant.build);
    if (!built.ok) return setup('build', built.detail);
    return runOwner(dest, plant, 'plant');
  } finally {
    drop(dest);
  }
}

function cleanBuild(ctx, kind) {
  if (!ctx.builds.has(kind)) ctx.builds.set(kind, build(ctx.clean, kind));
  return ctx.builds.get(kind);
}

function verdictOf(clean, plant, restore) {
  const phases = [clean, plant, restore].filter(Boolean);
  if (phases.some((phase) => phase.result === 'SETUP')) return 'setup';
  if (clean.result !== 'PASS') return 'fail';
  if (plant.result === 'PASS') return 'stuck';
  return restore?.result === 'PASS' ? 'proved' : 'fail';
}

function replayPlant(root, ctx, plant) {
  const built = cleanBuild(ctx, plant.build);
  const clean = built.ok ? runOwner(ctx.clean, plant, 'clean') : setup('build', built.detail);
  if (clean.result !== 'PASS') return { clean, plant: null, restore: null, verdict: verdictOf(clean, null, null) };
  const planted = runPlantPhase(root, ctx, plant);
  const restore = planted.result === 'FAIL' ? runOwner(ctx.clean, plant, 'restore') : null;
  return { clean, plant: planted, restore, verdict: verdictOf(clean, planted, restore) };
}

function missing(id, why) {
  return { id, behaviour: '', state: null, clean: setup('setup', why), plant: null, restore: null, verdict: 'setup' };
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
  const { ledger, plants, rows, wanted } = select(root, ids);
  const modules = resolve(opts.modules ?? join(root, 'node_modules'));
  const ctx = { modules, clean: snapshot(root, modules), builds: new Map() };
  const results = [];
  try {
    for (const id of wanted) {
      const plant = plants.find((entry) => entry.id === id);
      const row = rows.get(id);
      if (!plant || !row) {
        results.push(missing(id, `no plant or no ledger row for ${id}; see ${PLANTS_FILE} and ${LEDGER_FILE}`));
        continue;
      }
      if (!isReplayable(row)) {
        results.push(missing(id, `row ${id} is ${row.state}, which has no plant to replay`));
        continue;
      }
      const pins = pinProblems(plant);
      if (pins.length > 0) {
        results.push(missing(id, pins.join('; ')));
        continue;
      }
      const phases = replayPlant(root, ctx, plant);
      results.push({
        id,
        behaviour: row.behaviour,
        state: row.state,
        build: plant.build,
        owner: plant.owner,
        ...phases,
      });
    }
  } finally {
    drop(ctx.clean);
  }
  const kept = opts.write ? keepLedger(ledger, rows, results, plants) : { changed: false, notes: {} };
  if (kept.changed) writeLedger(root, ledger);
  return { results, notes: kept.notes, written: kept.changed };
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

function parseArgs(argv) {
  const opts = { ids: [], json: false, write: false, root: null, modules: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--write') opts.write = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (arg === '--node-modules' && argv[i + 1]) opts.modules = resolve(argv[++i]);
    else if (/^DI?-\d{4}$/.test(arg)) opts.ids.push(arg);
    else {
      throw new Error(
        `unknown argument ${arg}; use ids like D-0001, --json, --write, --root <dir>, --node-modules <dir>`,
      );
    }
  }
  return opts;
}

function headOf(root) {
  const head = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
  const dirty = spawnSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' });
  const sha = head.status === 0 ? head.stdout.trim() : 'no commit';
  return dirty.stdout.trim() === '' ? sha : `${sha}+changes`;
}

function exitCodeOf(results) {
  if (results.some((result) => result.verdict === 'setup')) return 2;
  return results.every((result) => result.verdict === 'proved') ? 0 : 1;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.root ?? fileURLToPath(new URL('../../', import.meta.url));
  const commit = headOf(root);
  const done = replay(root, opts.ids, { write: opts.write, modules: opts.modules });
  if (opts.json) console.log(JSON.stringify({ commit, ...done }));
  else {
    console.log(`replay at ${commit}`);
    if (done.results.length === 0) console.log(`no plant to replay; see ${PLANTS_FILE}`);
    for (const result of done.results) console.log(formatResult(result));
    for (const note of Object.values(done.notes)) console.log(`         ${note}`);
    if (done.written) console.log(`wrote ${LEDGER_FILE}`);
    console.log('patch, build, setup errors and failures that are not the pinned one report apart from FAIL');
  }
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
