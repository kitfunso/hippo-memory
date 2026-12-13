#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASELINE_FILE = path.join(HERE, 'cli-start-baseline.json');
const BASELINE_LABEL = 'scripts/checks/cli-start-baseline.json';
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_CLI = path.join(ROOT, 'dist', 'cli.js');
const BUNDLE_DIR = path.join(ROOT, 'dist', 'bundle');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;
const BUNDLE_PREFIX = `${DIST_PREFIX}bundle/`;
const VERB_ROW = pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verb-row.js')).href;
const VERB_LOADED_EXIT = 64;
const VERB_HELPER = 'function verb(load, handler, row) {';
const WRITE_COMMAND = 'node scripts/checks/check-cli-start.mjs --write';
const WRITE_HINT = `Run ${WRITE_COMMAND}.`;
const ADVICE = `Make the new import lazy (a dynamic import in the code path that needs it), or accept a module the command truly needs with ${WRITE_COMMAND}, which rewrites ${BASELINE_LABEL} from this run.`;

const FLAGS = ['--version', '--help'];
const HOOK_ARGS = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
const hookInput = (session) =>
  JSON.stringify({ prompt: 'start path probe', hook_event_name: 'UserPromptSubmit', session_id: session });

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const urls = [];
const stopAt = process.env.HIPPO_LOAD_STOP_AT?.toLowerCase();
const patchAt = process.env.HIPPO_LOAD_PATCH_AT?.toLowerCase();
const stoppedVerb =
  'function verb(load, handler, row) {' +
  ' return { ...row, run: async () => { await load(); process.exit(${VERB_LOADED_EXIT}); } }; }';
registerHooks({
  load(url, context, next) {
    urls.push(url);
    if (url.toLowerCase() === patchAt) {
      const loaded = next(url, context);
      const source = Buffer.from(loaded.source).toString('utf8');
      const renamed = stoppedVerb + '\\nfunction shippedVerb(load, handler, row) {';
      return { ...loaded, source: source.replace(${JSON.stringify(VERB_HELPER)}, renamed) };
    }
    if (url.toLowerCase() !== stopAt) return next(url, context);
    const source = 'export * from ' + JSON.stringify(url + '?verb-row') + ';\\n' + 'export ' + stoppedVerb;
    return { format: 'module', source, shortCircuit: true };
  },
});
process.on('exit', () => writeFileSync(process.env.HIPPO_LOAD_LOG, JSON.stringify(urls)));
`;
const RECORDER = `data:text/javascript,${encodeURIComponent(LOAD_RECORDER)}`;

function probeEnv(logFile, sandbox) {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIPPO_'));
  return { ...Object.fromEntries(inherited), HIPPO_LOAD_LOG: logFile, HIPPO_SKIP_AUTO_INTEGRATIONS: '1', ...sandbox };
}

function exitOf({ entry, args, input }, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', RECORDER, entry, ...args], {
      env,
      cwd,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin?.end(input);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const moduleName = (url) => url.slice(DIST_PREFIX.length - 'dist/'.length);
const inDist = (url) => url.startsWith(DIST_PREFIX);
const entryOf = (args) => (args[0] === '--version' ? BIN : DIST_CLI);
const builtinsOf = (urls) => [...new Set(urls.filter((url) => url.startsWith('node:')))].sort();
const namesOf = (urls, keep) =>
  [
    ...new Set(
      urls
        .map((url) => url.split('?')[0])
        .filter((url) => keep(url.toLowerCase()))
        .map(moduleName),
    ),
  ].sort();
const shippedNames = (urls) => [...namesOf(urls, inDist), ...builtinsOf(urls)];

async function loadedUrls(probe, scratch) {
  const label = `${probe.args.join(' ')}${probe.shipped ? ' through bin/hippo.js' : ''}`;
  const logFile = path.join(scratch, `${probe.id}.json`);
  const env = probeEnv(logFile, probe.sandbox);
  const { code, stdout, stderr } = await exitOf(probe, env, probe.sandbox ? probe.cwd : ROOT);
  if (code !== probe.exit) {
    throw new Error(`hippo ${label} exited ${code}, expected ${probe.exit}: ${stderr.trim()}`);
  }
  return { urls: JSON.parse(readFileSync(logFile, 'utf8')), stdout };
}

async function hookRow(scratch) {
  const home = path.join(scratch, 'hook');
  const store = path.join(home, '.hippo');
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(store, 'config.json'), JSON.stringify({ embeddings: { enabled: false } }));
  const sandbox = { HIPPO_HOME: store, HOME: home, USERPROFILE: home };
  const run = (id, args, input) => ({ id, entry: BIN, args, input, exit: 0, sandbox, cwd: home });
  await loadedUrls(run('hook-seed', ['remember', 'start path probe', '--pin', '--global']), scratch);
  await loadedUrls(run('hook-1', HOOK_ARGS, hookInput('hook-1')), scratch);
  const { urls, stdout } = await loadedUrls(run('hook-2', HOOK_ARGS, hookInput('hook-2')), scratch);
  if (stdout.trim() === '') {
    throw new Error('check-cli-start: the hook row printed nothing, so it never reached the render path');
  }
  const bundled = (url) => url.startsWith(BUNDLE_PREFIX);
  return {
    bundle: namesOf(urls, bundled),
    dist: namesOf(urls, (url) => inDist(url) && !bundled(url)),
    builtins: builtinsOf(urls),
  };
}

async function inPool(items, size, work) {
  const results = [];
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      const i = next++;
      try {
        results[i] = await work(items[i]);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  if (errors.length > 0) throw errors[0];
  return results;
}

function assertOneRow(section, unit, names, rows) {
  const missing = names.filter((name) => !Object.hasOwn(rows, name));
  const gone = Object.keys(rows).filter((name) => !names.includes(name));
  if (missing.length === 0 && gone.length === 0) return;
  throw new Error(
    `${BASELINE_LABEL} "${section}" must hold one row per ${unit}: add ${JSON.stringify(missing)}, remove ${JSON.stringify(gone)}. ${WRITE_HINT}`,
  );
}

async function verbProbes(scratch) {
  const { COMMANDS } = await import(pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verbs.js')).href);
  const home = path.join(scratch, 'home');
  const cwd = path.join(scratch, 'cwd');
  mkdirSync(home);
  mkdirSync(cwd);
  const sandbox = { HIPPO_HOME: home, HIPPO_LOAD_STOP_AT: VERB_ROW, HOME: home, USERPROFILE: home };
  return Object.keys(COMMANDS).map((verb) => ({ entry: DIST_CLI, args: [verb], exit: VERB_LOADED_EXIT, sandbox, cwd }));
}

function verbHelperUrl() {
  const holders = readdirSync(BUNDLE_DIR)
    .filter((file) => file.endsWith('.js'))
    .map((file) => [file, readFileSync(path.join(BUNDLE_DIR, file), 'utf8').split(VERB_HELPER).length - 1])
    .filter(([, count]) => count > 0);
  if (holders.length !== 1 || holders[0][1] !== 1) {
    throw new Error(
      `check-cli-start: the shipped verb rows stop at "${VERB_HELPER}", which dist/bundle must hold once; it holds ${JSON.stringify(Object.fromEntries(holders))}`,
    );
  }
  return pathToFileURL(path.join(BUNDLE_DIR, holders[0][0])).href;
}

function shippedProbes(scratch, verbs) {
  const home = path.join(scratch, 'shipped-home');
  const cwd = path.join(scratch, 'shipped-cwd');
  mkdirSync(home);
  mkdirSync(cwd);
  const sandbox = { HIPPO_HOME: home, HIPPO_LOAD_PATCH_AT: verbHelperUrl(), HOME: home, USERPROFILE: home };
  return [
    ...FLAGS.map((flag) => ({ entry: BIN, args: [flag], exit: 0, shipped: true })),
    ...verbs.map((verb) => ({ entry: BIN, args: [verb], exit: VERB_LOADED_EXIT, sandbox, cwd, shipped: true })),
  ];
}

const inSortedOrder = (record) =>
  Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  );

export function sharedCore(loadsByVerb) {
  const loadSets = Object.values(loadsByVerb).map((loaded) => new Set(loaded));
  return [...(loadSets[0] ?? [])].filter((name) => loadSets.every((loaded) => loaded.has(name))).sort();
}

function baselineRows({ flags, verbs }) {
  const core = sharedCore(verbs);
  const inCore = new Set(core);
  const outside = Object.entries(verbs).map(([verb, loaded]) => [verb, loaded.filter((name) => !inCore.has(name))]);
  return {
    flags: inSortedOrder(Object.fromEntries(Object.entries(flags).map(([flag, loaded]) => [flag, [...loaded].sort()]))),
    core,
    beyondCore: [...new Set(outside.flatMap(([, names]) => names))].sort(),
    verbs: inSortedOrder(Object.fromEntries(outside.map(([verb, names]) => [verb, names.length]))),
  };
}

export function recordBaseline({ flags, verbs, shipped, hook }) {
  if (hook.dist.length > 0) {
    throw new Error(`the hook row loaded dist files outside dist/bundle: ${hook.dist.join(', ')}`);
  }
  return {
    ...baselineRows({ flags, verbs }),
    shipped: baselineRows(shipped),
    hook: { bundle: [...hook.bundle].sort(), builtins: [...hook.builtins].sort() },
  };
}

export const serializeBaseline = (baseline) => `${JSON.stringify(baseline, null, 2)}\n`;

const isRecord = (value) => value?.constructor === Object;
const isRows = (rows) =>
  Array.isArray(rows?.core) &&
  Array.isArray(rows.beyondCore) &&
  isRecord(rows.flags) &&
  Object.values(rows.flags).every(Array.isArray) &&
  isRecord(rows.verbs) &&
  Object.values(rows.verbs).every(Number.isInteger);

export function parseBaseline(text) {
  const baseline = JSON.parse(text);
  const isBaseline =
    isRows(baseline) &&
    isRows(baseline.shipped) &&
    Array.isArray(baseline.hook?.bundle) &&
    Array.isArray(baseline.hook.builtins);
  if (!isBaseline) throw new Error(`${BASELINE_LABEL} is not a start-path baseline. ${WRITE_HINT}`);
  return baseline;
}

function measureRows({ flags, verbs }, baseline, section) {
  assertOneRow(`${section}flags`, 'flag', Object.keys(flags), baseline.flags);
  assertOneRow(`${section}verbs`, 'verb', Object.keys(verbs), baseline.verbs);
  const core = new Set(baseline.core);
  const known = new Set([...baseline.core, ...baseline.beyondCore, ...Object.values(baseline.flags).flat()]);
  const flagRows = Object.entries(flags).map(([flag, loaded]) => {
    const recorded = new Set(baseline.flags[flag]);
    const added = loaded.filter((name) => !recorded.has(name));
    return { flag, loaded, recorded: recorded.size, added, over: added.length > 0 };
  });
  const verbRows = Object.entries(verbs).map(([verb, loaded]) => {
    const extra = loaded.filter((name) => !core.has(name));
    return { verb, extra, ceiling: baseline.verbs[verb], over: extra.length > baseline.verbs[verb] };
  });
  const loaders = new Map();
  const loadedBy = (name, kind, row) => {
    const entry = loaders.get(name) ?? { verbs: [], flags: [] };
    entry[kind].push(row);
    loaders.set(name, entry);
  };
  for (const { verb, extra } of verbRows) {
    for (const name of extra.filter((extraName) => !known.has(extraName))) loadedBy(name, 'verbs', verb);
  }
  for (const { flag, added } of flagRows) {
    for (const name of added.filter((addedName) => !known.has(addedName))) loadedBy(name, 'flags', flag);
  }
  const fresh = [...loaders.keys()].sort().map((name) => ({ name, ...loaders.get(name) }));
  const loadedAnywhere = new Set(Object.values(verbs).flat());
  const unloadedCore = baseline.core.filter((name) => !loadedAnywhere.has(name));
  return { flags: flagRows, verbs: verbRows, fresh, unloadedCore };
}

export function measureStartPath({ flags, verbs, shipped, hook }, baseline) {
  const recordedBundle = new Set(baseline.hook.bundle);
  const added = hook.bundle.filter((name) => !recordedBundle.has(name));
  const recordedBuiltins = new Set(baseline.hook.builtins);
  const addedBuiltins = hook.builtins.filter((name) => !recordedBuiltins.has(name));
  const hookMeasure = {
    loaded: hook.bundle,
    recorded: recordedBundle.size,
    added,
    dist: hook.dist,
    builtins: hook.builtins,
    recordedBuiltins: recordedBuiltins.size,
    addedBuiltins,
    over: added.length > 0 || hook.dist.length > 0 || addedBuiltins.length > 0,
  };
  return {
    ...measureRows({ flags, verbs }, baseline, ''),
    shipped: measureRows(shipped, baseline.shipped, 'shipped.'),
    hook: hookMeasure,
  };
}

const listed = (names) => names.map((name) => `  ${name}`);
const status = (over) => `check-cli-start: ${over ? 'FAIL' : 'ok'}`;
const DIST_ROWS = { unit: 'dist modules', via: '' };
const SHIPPED_ROWS = { unit: 'files and builtins', via: ' through bin/hippo.js' };

function rowLines({ flags, verbs, fresh }, { unit, via }) {
  const freshNames = new Set(fresh.map((row) => row.name));
  const lines = [];
  for (const { flag, loaded, recorded, added, over } of flags) {
    lines.push(`${status(over)} hippo ${flag}${via} loads ${loaded.length} ${unit} (recorded ${recorded})`);
    lines.push(...listed(added.filter((name) => !freshNames.has(name))));
  }
  for (const { verb, extra, ceiling, over } of verbs) {
    lines.push(
      `${status(over)} hippo ${verb}${via} loads ${extra.length} ${unit} beyond the recorded core (ceiling ${ceiling})`,
    );
    const explained = extra.filter((name) => freshNames.has(name)).length;
    if (over && extra.length - ceiling > explained) {
      lines.push(...listed(extra.filter((name) => !freshNames.has(name))));
    }
  }
  return lines;
}

function freshLines({ verbs, fresh }, { unit, via }) {
  if (fresh.length === 0) return [];
  const where = ({ verbs: verbLoaders, flags: flagLoaders }) => {
    const verbPart = verbLoaders.length === verbs.length ? `all ${verbs.length} verbs` : verbLoaders.join(', ');
    return [...(verbLoaders.length > 0 ? [verbPart] : []), ...flagLoaders].join(', ');
  };
  return [
    `check-cli-start: ${fresh.length} ${unit} are new to the start path${via}:`,
    ...fresh.map((row) => `  ${row.name}: new in ${where(row)}`),
  ];
}

const rowsFailed = ({ flags, verbs, fresh }) =>
  flags.some((row) => row.over) || verbs.some((row) => row.over) || fresh.length > 0;
const rowCounts = ({ flags, verbs }) => [
  ...flags.map((row) => [row.loaded.length, row.recorded]),
  ...verbs.map((row) => [row.extra.length, row.ceiling]),
];

export function reportStartPath(measure) {
  const { shipped, hook } = measure;
  const lines = [...rowLines(measure, DIST_ROWS), ...rowLines(shipped, SHIPPED_ROWS)];
  const bundleOver = hook.added.length > 0 || hook.dist.length > 0;
  lines.push(`${status(bundleOver)} hippo hook loads ${hook.loaded.length} bundle files (recorded ${hook.recorded})`);
  lines.push(...listed(hook.added), ...listed(hook.dist.map((name) => `${name} (dist file outside the bundle)`)));
  lines.push(
    `${status(hook.addedBuiltins.length > 0)} hippo hook loads ${hook.builtins.length} node builtins (recorded ${hook.recordedBuiltins})`,
  );
  lines.push(...listed(hook.addedBuiltins));
  const failed = rowsFailed(measure) || rowsFailed(shipped) || hook.over;
  const below = [
    ...rowCounts(measure),
    ...rowCounts(shipped),
    [hook.loaded.length, hook.recorded],
    [hook.builtins.length, hook.recordedBuiltins],
  ];
  const belowCount = below.filter(([count, ceiling]) => count < ceiling).length;
  const unloadedCore = [...measure.unloadedCore, ...shipped.unloadedCore];
  if (belowCount > 0 || unloadedCore.length > 0) {
    const lockIn = failed ? '' : ` Run ${WRITE_COMMAND} to lock that in.`;
    lines.push(
      `check-cli-start: ${belowCount} rows load fewer modules than the baseline records, and ${unloadedCore.length} recorded core modules load in no verb.${lockIn}`,
      ...listed(unloadedCore),
    );
  }
  lines.push(...freshLines(measure, DIST_ROWS), ...freshLines(shipped, SHIPPED_ROWS));
  if (failed) lines.push(ADVICE);
  return { lines, failed };
}

function readBaseline() {
  if (!existsSync(BASELINE_FILE)) throw new Error(`${BASELINE_LABEL} is missing. ${WRITE_HINT}`);
  return parseBaseline(readFileSync(BASELINE_FILE, 'utf8'));
}

function writeBaseline(baseline) {
  writeFileSync(BASELINE_FILE, serializeBaseline(baseline));
  const counts = `${baseline.core.length} core modules, ${Object.keys(baseline.verbs).length} verbs, ${baseline.shipped.core.length} shipped core files and builtins, ${baseline.hook.bundle.length} hook bundle files, ${baseline.hook.builtins.length} hook builtins`;
  console.log(`check-cli-start: wrote ${counts} and ${Object.keys(baseline.flags).length} flags to ${BASELINE_LABEL}`);
  return baseline;
}

async function main(write) {
  const baselineBefore = write ? null : readBaseline();
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  try {
    const flagProbes = FLAGS.map((flag) => ({ entry: entryOf([flag]), args: [flag], exit: 0 }));
    const verbProbeList = await verbProbes(scratch);
    const verbNames = verbProbeList.map((probe) => probe.args[0]);
    if (baselineBefore) assertOneRow('verbs', 'verb', verbNames, baselineBefore.verbs);
    const shipped = shippedProbes(scratch, verbNames);
    const probes = [...flagProbes, ...verbProbeList, ...shipped].map((probe, id) => ({ ...probe, id }));
    const loaded = await inPool(probes, availableParallelism(), async (probe) => {
      const { urls } = await loadedUrls(probe, scratch);
      return probe.shipped ? shippedNames(urls) : namesOf(urls, inDist);
    });
    const hook = await hookRow(scratch);
    const rowsFrom = (start) => ({
      flags: Object.fromEntries(FLAGS.map((flag, i) => [flag, loaded[start + i]])),
      verbs: Object.fromEntries(verbNames.map((verb, i) => [verb, loaded[start + FLAGS.length + i]])),
    });
    const loads = { ...rowsFrom(0), shipped: rowsFrom(FLAGS.length + verbNames.length), hook };
    const baseline = write ? writeBaseline(recordBaseline(loads)) : baselineBefore;
    const report = reportStartPath(measureStartPath(loads, baseline));
    console.log(report.lines.join('\n'));
    if (report.failed) process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== '--write');
  if (unknown.length > 0) throw new Error(`unknown argument ${JSON.stringify(unknown)}; the only flag is --write`);
  await main(args.includes('--write'));
}
