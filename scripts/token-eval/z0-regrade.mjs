#!/usr/bin/env node
/** Z0 G5 (prereg 166): regrade every saved check and test, then write the grading file z0-analyze.mjs reads.
 * Usage and readings: benchmarks/token-eval/README.md, "G5 regrade". Exit 0 on success, 1 on bad input or a refusal, 4 when a post-fix withholds runs.regraded.jsonl. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateTasks } from './ab-run.mjs';
import { writeFileAtomic } from './atomic-write.mjs';
import { parseZ0Records } from './z0-records.mjs';
import { POSTFIX_PASSES, listGrades, postfixRetry, runRegrade } from './regrade.mjs';
import { flipsOf } from './g5-flips.mjs';
import { assertCheckersJudged, drawReader, pooledFail, readPinnedDrops, readerSummary, scoreReader } from './reader-sample.mjs';
import { drawStored, scoreStored, storedSummary } from './stored-sample.mjs';

const USAGE = [
  'usage: z0-regrade.mjs regrade --out DIR --tasks FILE [--runs FILE] [--post-fix [--pooled-fail FILE]] [--cell KEY]... [--poetry DIR --pip-constraint FILE]',
  '       z0-regrade.mjs reader --out DIR (--tasks FILE --seed N [--n N] [--round K] [--flip-errors] [--pooled-fail FILE] [--drops FILE] | [--round K] --labels FILE)',
  '       z0-regrade.mjs stored --out DIR (--tasks FILE --seed N [--n N] [--runs FILE] | --labels FILE)',
  '       z0-regrade.mjs grading --out DIR [--flip-errors]',
].join('\n');
const MODES = {
  regrade: { values: ['--out', '--tasks', '--runs', '--poetry', '--pip-constraint', '--pooled-fail'], multi: ['--cell'], flags: ['--post-fix'], required: ['--out', '--tasks'] },
  reader: { values: ['--out', '--tasks', '--seed', '--n', '--round', '--labels', '--pooled-fail', '--drops'], multi: [], flags: ['--flip-errors'], required: ['--out'] },
  stored: { values: ['--out', '--tasks', '--runs', '--seed', '--n', '--labels'], multi: [], flags: [], required: ['--out'] },
  grading: { values: ['--out'], multi: [], flags: ['--flip-errors'], required: ['--out'] },
};
const camel = (flag) => flag.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase());

/** Mode, then its flags; an unknown or repeated flag is refused, so a typo never silently changes a draw or a pass. */
export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const spec = MODES[mode];
  if (!spec) throw new Error(USAGE);
  const args = { mode };
  for (const f of spec.multi) args[camel(f)] = [];
  for (let i = 0; i < rest.length; i++) {
    const f = rest[i];
    if (spec.flags.includes(f)) {
      args[camel(f)] = true;
      continue;
    }
    if (!spec.values.includes(f) && !spec.multi.includes(f)) throw new Error(`${mode}: unknown flag ${f}\n${USAGE}`);
    const v = rest[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${mode}: ${f} needs a value`);
    if (spec.multi.includes(f)) args[camel(f)].push(v);
    else if (camel(f) in args) throw new Error(`${mode}: ${f} given twice`);
    else args[camel(f)] = v;
  }
  for (const f of spec.required) if (args[camel(f)] === undefined) throw new Error(`${mode} needs ${f}\n${USAGE}`);
  for (const f of ['--poetry', '--pip-constraint']) if (args[camel(f)] === '') throw new Error(`${mode}: ${f} needs a value`);
  if ((args.poetry === undefined) !== (args.pipConstraint === undefined)) throw new Error(`${mode}: --poetry and --pip-constraint go together; pass both or neither`);
  if (mode === 'regrade' && args.pooledFail !== undefined && !args.postFix) throw new Error('regrade: --pooled-fail permits only a --post-fix pass');
  return args;
}

/** One writer at a time under `<out>/g5/`; a leftover lock is never broken automatically, since its regrade may still run. */
export function withLock(out, fn) {
  const lock = path.join(out, 'g5', 'regrade.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error(`${lock} exists: another regrade is running, or one was killed; remove the file by hand once none runs`);
  }
  fs.writeSync(fd, `${process.pid}\n`);
  fs.closeSync(fd);
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Keys sorted at every depth, so the same inputs give the same bytes. */
export const sortKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v === null || v === undefined || v.constructor !== Object) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
};

/** --poetry's folder and --pip-constraint's file as the task env takes them, or null when neither is given. */
function venvInputs(args, cwd) {
  if (args.poetry === undefined) return null;
  const poetryDir = path.resolve(cwd, args.poetry);
  const pipConstraint = path.resolve(cwd, args.pipConstraint);
  if (!fs.statSync(poetryDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--poetry ${args.poetry} is not a folder`);
  if (!fs.statSync(pipConstraint, { throwIfNoEntry: false })?.isFile()) throw new Error(`--pip-constraint ${args.pipConstraint} is not a file`);
  return { poetryDir, pipConstraint };
}

function regradeMode(args, out, cwd, log) {
  const tasksFile = path.resolve(cwd, args.tasks);
  const spec = validateTasks(JSON.parse(fs.readFileSync(tasksFile, 'utf8')), path.dirname(tasksFile));
  const runsFile = args.runs ? path.resolve(cwd, args.runs) : path.join(out, 'runs.jsonl');
  const { records } = parseZ0Records(fs.readFileSync(runsFile, 'utf8'), runsFile);
  const pass = args.postFix ? 'postfix' : 'repro';
  // Passed in, since reader-sample.mjs imports regrade.mjs and the regrade must not import it back.
  const pooled = args.pooledFail !== undefined && pooledFail(path.resolve(cwd, args.pooledFail));
  const assertCheckers = (pairs) => assertCheckersJudged(out, pairs, undefined, pooled);
  const tally = runRegrade({ out, spec, records, runsFile, pass, cells: args.cell, baseEnv: process.env, log, assertCheckers, venv: venvInputs(args, cwd), aliases: [args.given] });
  const wrote = tally.regraded ? `; wrote ${tally.regraded}` : '';
  const line = `${pass}: regraded ${tally.ran} cells (${tally.errors} with errors), skipped ${tally.skipped} done ones${wrote}`;
  if (tally.withheld === null) return `${line}\n`;
  const r = postfixRetry(out, tally.ran);
  throw new Withheld(`${line}\n${tally.withheld}\npass ${r.pass} of ${POSTFIX_PASSES}: ${r.errors} error cells, ${r.setup} at setup, ${tally.ran} rows this pass; retry: ${r.again ? 'yes' : 'no'}`);
}

class Withheld extends Error {}

/** The grading file (166): E7's three fields, then `g5` with the regrade's own counts; no field holds an arm (R11). */
export function buildGrading(out, { flipErrors = false } = {}) {
  const entries = listGrades(out);
  if (entries.length === 0) throw new Error(`no grade.json under ${path.join(out, 'grading')}`);
  const f = flipsOf(out, entries, flipErrors);
  const reader = readerSummary(out);
  const g5 = {
    pass: f.pass, cells: entries.length, unreproducible: { cells: f.unrepro.cells.size, lessons: [...f.unrepro.lessons].sort() }, ...reader.g5, extraEnvKeys: [...f.extra].sort(),
  };
  const grading = { flippedLessons: [...f.flipped].sort(), acceptanceFlips: f.accepted.size, readerSample: reader.readerSample, g5 };
  // Present only once scored, so an unscored stored sample leaves E7's file shape unchanged.
  const storedSample = storedSummary(out);
  if (storedSample) grading.storedSample = storedSample;
  return sortKeys(grading);
}

const count = (v, flag, min) => {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${flag} must be a whole number of at least ${min}, got ${v}`);
  return Number(v);
};

/** A draw needs --tasks and --seed (no default, so the seed is always a recorded choice); scoring takes only --labels. */
function sampleArgs(args, cwd, drawFlags) {
  if (args.labels !== undefined) {
    const extra = drawFlags.filter((f) => args[camel(f)] !== undefined);
    if (extra.length) throw new Error(`${args.mode} --labels scores a drawn sample and takes no ${extra.join(', ')}`);
    return { labels: path.resolve(cwd, args.labels) };
  }
  for (const f of ['--tasks', '--seed']) if (args[camel(f)] === undefined) throw new Error(`${args.mode} needs ${f} to draw, or --labels to score\n${USAGE}`);
  return { tasksFile: path.resolve(cwd, args.tasks), seed: count(args.seed, '--seed', 0), n: count(args.n, '--n', 1) ?? 30 };
}

function readerMode(args, out, cwd) {
  const round = count(args.round, '--round', 1) ?? 1;
  const permits = ['--pooled-fail', '--drops'].filter((f) => args[camel(f)] !== undefined);
  if (permits.length && round !== 2) throw new Error(`reader ${permits.join(' and ')} go only with --round 2`);
  const a = sampleArgs(args, cwd, ['--tasks', '--seed', '--n', '--pooled-fail', '--drops']);
  if (a.labels) return scoreReader(out, round, a.labels);
  const at = (file) => (file === undefined ? undefined : path.resolve(cwd, file));
  const second = round === 2 ? { drops: readPinnedDrops(at(args.drops)), pooled: args.pooledFail !== undefined && pooledFail(at(args.pooledFail)) } : {};
  return drawReader(out, { ...a, round, flipErrors: args.flipErrors === true, aliases: [args.given], ...second });
}

function storedMode(args, out, cwd) {
  const a = sampleArgs(args, cwd, ['--tasks', '--seed', '--n', '--runs']);
  if (a.labels) return scoreStored(out, a.labels);
  return drawStored(out, { ...a, aliases: [args.given], runsFile: args.runs ? path.resolve(cwd, args.runs) : path.join(out, 'runs.jsonl') });
}

function gradingMode(args, out) {
  const file = path.join(out, 'grading.json');
  // Removed first, so a refused grading leaves no older file for the analyzer to read as this one's.
  fs.rmSync(file, { force: true });
  const grading = buildGrading(out, { flipErrors: args.flipErrors === true });
  writeFileAtomic(file, `${JSON.stringify(grading, null, 2)}\n`);
  return `wrote ${file}: ${grading.flippedLessons.length} flipped lessons, ${grading.acceptanceFlips} acceptance flips\n`;
}

const RUN = { regrade: regradeMode, reader: readerMode, stored: storedMode, grading: gradingMode };

/** The whole CLI as a function of argv and cwd, so tests drive it without a child process. */
export function runCli(argv, cwd = process.cwd()) {
  const notes = [];
  try {
    const args = parseArgs(argv);
    const given = path.resolve(cwd, args.out);
    if (!fs.existsSync(given)) throw new Error(`--out ${args.out}: no such folder`);
    // One realpath for every alias of the out dir (a junction, another case), so rows and the lock are shared (test 31).
    const out = fs.realpathSync.native(given);
    // The spelling given too, since the run wrote its paths in that one and a realpath may differ (macOS /var).
    const stdout = withLock(out, () => RUN[args.mode]({ ...args, given }, out, cwd, (m) => notes.push(m)));
    return { code: 0, stdout, stderr: notes.map((n) => `${n}\n`).join('') };
  } catch (err) {
    return { code: err instanceof Withheld ? 4 : 1, stdout: '', stderr: [...notes, err.message].map((n) => `${n}\n`).join('') };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, stdout, stderr } = runCli(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
