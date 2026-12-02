#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASELINE_FILE = path.join(HERE, 'cli-start-baseline.json');
const BASELINE_LABEL = 'scripts/checks/cli-start-baseline.json';
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;
const VERB_ROW = pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verb-row.js')).href;
const VERB_LOADED_EXIT = 64;
const WRITE_COMMAND = 'node scripts/checks/check-cli-start.mjs --write';
const WRITE_HINT = `Run ${WRITE_COMMAND}.`;
const ADVICE = `Make the new import lazy (a dynamic import in the code path that needs it), or accept a module the command truly needs with ${WRITE_COMMAND}, which rewrites ${BASELINE_LABEL} from this run.`;

const FLAGS = ['--version', '--help'];

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const urls = [];
const stopAt = process.env.HIPPO_LOAD_STOP_AT?.toLowerCase();
const loadedOnly =
  'export function verb(load, handler, row) {' +
  ' return { ...row, run: async () => { await load(); process.exit(${VERB_LOADED_EXIT}); } }; }';
registerHooks({
  load(url, context, next) {
    urls.push(url);
    if (url.toLowerCase() !== stopAt) return next(url, context);
    const source = 'export * from ' + JSON.stringify(url + '?verb-row') + ';\\n' + loadedOnly;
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

function exitOf(args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', RECORDER, BIN, ...args], {
      env,
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

const moduleName = (url) => url.slice(DIST_PREFIX.length - 'dist/'.length);

async function distModulesLoaded(probe, scratch) {
  const label = probe.args.join(' ');
  const logFile = path.join(scratch, `${probe.id}.json`);
  const env = probeEnv(logFile, probe.sandbox);
  const { code, stderr } = await exitOf(probe.args, env, probe.sandbox ? probe.cwd : ROOT);
  if (code !== probe.exit) {
    throw new Error(`hippo ${label} exited ${code}, expected ${probe.exit}: ${stderr.trim()}`);
  }
  const urls = JSON.parse(readFileSync(logFile, 'utf8'));
  const dist = urls.filter((url) => url.toLowerCase().startsWith(DIST_PREFIX));
  return [...new Set(dist.map((url) => moduleName(url.split('?')[0])))];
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
  return Object.keys(COMMANDS).map((verb) => ({ args: [verb], exit: VERB_LOADED_EXIT, sandbox, cwd }));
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

export function recordBaseline({ flags, verbs }) {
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

export const serializeBaseline = (baseline) => `${JSON.stringify(baseline, null, 2)}\n`;

export function parseBaseline(text) {
  const baseline = JSON.parse(text);
  const isRecord = (value) => value?.constructor === Object;
  const isBaseline =
    Array.isArray(baseline?.core) &&
    Array.isArray(baseline.beyondCore) &&
    isRecord(baseline.flags) &&
    Object.values(baseline.flags).every(Array.isArray) &&
    isRecord(baseline.verbs) &&
    Object.values(baseline.verbs).every(Number.isInteger);
  if (!isBaseline) throw new Error(`${BASELINE_LABEL} is not a start-path baseline. ${WRITE_HINT}`);
  return baseline;
}

export function measureStartPath({ flags, verbs }, baseline) {
  assertOneRow('flags', 'flag', Object.keys(flags), baseline.flags);
  assertOneRow('verbs', 'verb', Object.keys(verbs), baseline.verbs);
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

const listed = (names) => names.map((name) => `  ${name}`);
const status = (over) => `check-cli-start: ${over ? 'FAIL' : 'ok'}`;

export function reportStartPath({ flags, verbs, fresh, unloadedCore }) {
  const freshNames = new Set(fresh.map((row) => row.name));
  const lines = [];
  for (const { flag, loaded, recorded, added, over } of flags) {
    lines.push(`${status(over)} hippo ${flag} loads ${loaded.length} dist modules (recorded ${recorded})`);
    lines.push(...listed(added.filter((name) => !freshNames.has(name))));
  }
  for (const { verb, extra, ceiling, over } of verbs) {
    lines.push(
      `${status(over)} hippo ${verb} loads ${extra.length} dist modules beyond the recorded core (ceiling ${ceiling})`,
    );
    const explained = extra.filter((name) => freshNames.has(name)).length;
    if (over && extra.length - ceiling > explained) {
      lines.push(...listed(extra.filter((name) => !freshNames.has(name))));
    }
  }
  const failed = flags.some((row) => row.over) || verbs.some((row) => row.over) || fresh.length > 0;
  const below = [
    ...flags.map((row) => [row.loaded.length, row.recorded]),
    ...verbs.map((row) => [row.extra.length, row.ceiling]),
  ];
  const belowCount = below.filter(([count, ceiling]) => count < ceiling).length;
  if (belowCount > 0 || unloadedCore.length > 0) {
    const lockIn = failed ? '' : ` Run ${WRITE_COMMAND} to lock that in.`;
    lines.push(
      `check-cli-start: ${belowCount} rows load fewer modules than the baseline records, and ${unloadedCore.length} recorded core modules load in no verb.${lockIn}`,
      ...listed(unloadedCore),
    );
  }
  if (fresh.length > 0) {
    const where = ({ verbs: verbLoaders, flags: flagLoaders }) => {
      const verbPart = verbLoaders.length === verbs.length ? `all ${verbs.length} verbs` : verbLoaders.join(', ');
      return [...(verbLoaders.length > 0 ? [verbPart] : []), ...flagLoaders].join(', ');
    };
    lines.push(
      `check-cli-start: ${fresh.length} dist modules are new to the start path:`,
      ...fresh.map((row) => `  ${row.name}: new in ${where(row)}`),
    );
  }
  if (failed) lines.push(ADVICE);
  return { lines, failed };
}

function readBaseline() {
  if (!existsSync(BASELINE_FILE)) throw new Error(`${BASELINE_LABEL} is missing. ${WRITE_HINT}`);
  return parseBaseline(readFileSync(BASELINE_FILE, 'utf8'));
}

function writeBaseline(baseline) {
  writeFileSync(BASELINE_FILE, serializeBaseline(baseline));
  const counts = `${baseline.core.length} core modules, ${Object.keys(baseline.verbs).length} verbs`;
  console.log(`check-cli-start: wrote ${counts} and ${Object.keys(baseline.flags).length} flags to ${BASELINE_LABEL}`);
  return baseline;
}

async function main(write) {
  const baselineBefore = write ? null : readBaseline();
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  try {
    const flagProbes = FLAGS.map((flag) => ({ args: [flag], exit: 0 }));
    const verbProbeList = await verbProbes(scratch);
    const verbNames = verbProbeList.map((probe) => probe.args[0]);
    if (baselineBefore) assertOneRow('verbs', 'verb', verbNames, baselineBefore.verbs);
    const probes = [...flagProbes, ...verbProbeList].map((probe, id) => ({ ...probe, id }));
    const loaded = await inPool(probes, availableParallelism(), (probe) => distModulesLoaded(probe, scratch));
    const loads = {
      flags: Object.fromEntries(FLAGS.map((flag, i) => [flag, loaded[i]])),
      verbs: Object.fromEntries(verbNames.map((verb, i) => [verb, loaded[FLAGS.length + i]])),
    };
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
