#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CORE_FILE = path.join(HERE, 'cli-start-core.json');
const CORE_FILE_LABEL = 'scripts/checks/cli-start-core.json';
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;
const VERB_ROW = pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verb-row.js')).href;
const VERB_LOADED_EXIT = 64;
const LAZY_ADVICE = 'Make the new import lazy (a dynamic import in the code path that needs it).';

const CEILINGS = [
  { args: ['--version'], ceiling: 4 },
  { args: ['--help'], ceiling: 40 },
];

const VERB_CEILINGS = {
  init: 259,
  remember: 216,
  supersede: 216,
  recall: 252,
  explain: 214,
  trace: 215,
  refine: 216,
  eval: 218,
  context: 253,
  sleep: 243,
  'daily-runner': 239,
  dedup: 216,
  status: 270,
  audit: 214,
  github: 235,
  slack: 225,
  provenance: 270,
  dag: 212,
  drill: 212,
  assemble: 212,
  'correction-latency': 270,
  outcome: 213,
  conflicts: 215,
  resolve: 215,
  reject: 212,
  rejections: 212,
  unreject: 212,
  dormant: 212,
  projects: 212,
  quarantine: 212,
  'capture-error': 248,
  doctor: 270,
  'support-bundle': 270,
  tokens: 270,
  failures: 270,
  snapshot: 215,
  session: 215,
  handoff: 215,
  card: 213,
  current: 215,
  forget: 213,
  inspect: 270,
  embed: 216,
  watch: 215,
  learn: 215,
  promote: 215,
  share: 215,
  peers: 215,
  sync: 215,
  import: 236,
  export: 215,
  capture: 251,
  setup: 252,
  'last-sleep': 253,
  'session-rules': 254,
  'session-end': 277,
  '__session-end-worker': 266,
  'pre-compact': 244,
  'compact-resume': 247,
  'post-compact': 245,
  'note-written': 245,
  '__note-import-worker': 243,
  'codex-run': 270,
  '__codex-session-end-worker': 257,
  hook: 28,
  predict: 213,
  decide: 219,
  incident: 219,
  process: 219,
  policy: 219,
  skill: 219,
  brief: 219,
  note: 218,
  graph: 217,
  invalidate: 213,
  wm: 215,
  dashboard: 214,
  mcp: 214,
  serve: 214,
  goal: 223,
  auth: 212,
};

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

function assertOneRowPerVerb(verbs, verbCeilings) {
  const missing = verbs.filter((verb) => !Object.hasOwn(verbCeilings, verb));
  const gone = Object.keys(verbCeilings).filter((verb) => !verbs.includes(verb));
  if (missing.length === 0 && gone.length === 0) return;
  throw new Error(
    `VERB_CEILINGS must hold one row per verb: add ${JSON.stringify(missing)} at the count this check prints, remove ${JSON.stringify(gone)}`,
  );
}

async function verbProbes(scratch) {
  const { COMMANDS } = await import(pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verbs.js')).href);
  const verbs = Object.keys(COMMANDS);
  assertOneRowPerVerb(verbs, VERB_CEILINGS);
  const home = path.join(scratch, 'home');
  const cwd = path.join(scratch, 'cwd');
  mkdirSync(home);
  mkdirSync(cwd);
  const sandbox = { HIPPO_HOME: home, HIPPO_LOAD_STOP_AT: VERB_ROW, HOME: home, USERPROFILE: home };
  return verbs.map((verb) => ({ args: [verb], exit: VERB_LOADED_EXIT, sandbox, cwd }));
}

export function sharedCore(loadsByVerb) {
  const loadSets = Object.values(loadsByVerb).map((loaded) => new Set(loaded));
  return [...(loadSets[0] ?? [])].filter((name) => loadSets.every((loaded) => loaded.has(name))).sort();
}

export function measureStartPath(loadsByVerb, recordedCore, verbCeilings) {
  assertOneRowPerVerb(Object.keys(loadsByVerb), verbCeilings);
  const core = sharedCore(loadsByVerb);
  const recorded = new Set(recordedCore);
  const shared = new Set([...recorded, ...core]);
  const verbs = Object.entries(loadsByVerb).map(([verb, loaded]) => {
    const extra = loaded.filter((name) => !shared.has(name));
    return { verb, extra, ceiling: verbCeilings[verb], over: extra.length > verbCeilings[verb] };
  });
  return { core, added: core.filter((name) => !recorded.has(name)), verbs };
}

const listed = (names) => names.map((name) => `  ${name}`);

function flagReport({ args, ceiling }, loaded) {
  const over = loaded.length > ceiling;
  const lines = [
    `check-cli-start: ${over ? 'FAIL' : 'ok'} hippo ${args.join(' ')} loads ${loaded.length} dist modules (ceiling ${ceiling})`,
  ];
  if (over) {
    lines.push(...listed(loaded), `${LAZY_ADVICE} Raise the ceiling only for a module the command truly needs.`);
  }
  return { lines, failed: over };
}

export function reportStartPath({ core, added, verbs }) {
  const lines = [];
  if (added.length === 0) {
    lines.push(
      `check-cli-start: ok ${core.length} dist modules load in every verb, all recorded in ${CORE_FILE_LABEL}`,
    );
  } else {
    lines.push(
      `check-cli-start: FAIL ${added.length} dist modules load in every verb but are not recorded in ${CORE_FILE_LABEL}`,
      ...listed(added),
      `${LAZY_ADVICE} Run node scripts/checks/check-cli-start.mjs --write only for a module every command truly needs.`,
    );
  }
  for (const { verb, extra, ceiling, over } of verbs) {
    lines.push(
      `check-cli-start: ${over ? 'FAIL' : 'ok'} hippo ${verb} loads ${extra.length} dist modules beyond the shared core (ceiling ${ceiling})`,
    );
    if (over) {
      lines.push(
        ...listed(extra),
        `${LAZY_ADVICE} Raise the ${verb} row of VERB_CEILINGS only for a module that command truly needs.`,
      );
    }
  }
  return { lines, failed: added.length > 0 || verbs.some((row) => row.over) };
}

function readRecordedCore() {
  const fix = `run node scripts/checks/check-cli-start.mjs --write`;
  if (!existsSync(CORE_FILE)) throw new Error(`${CORE_FILE_LABEL} is missing: ${fix}`);
  const names = JSON.parse(readFileSync(CORE_FILE, 'utf8'));
  if (!Array.isArray(names)) throw new Error(`${CORE_FILE_LABEL} must be a JSON array of dist module paths: ${fix}`);
  return names;
}

function writeRecordedCore(names) {
  writeFileSync(CORE_FILE, `${JSON.stringify(names, null, 2)}\n`);
  console.log(`check-cli-start: wrote ${names.length} dist modules to ${CORE_FILE_LABEL}`);
  return names;
}

async function main(write) {
  const recordedBefore = write ? [] : readRecordedCore();
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  try {
    const flags = CEILINGS.map((row) => ({ ...row, exit: 0 }));
    const verbs = await verbProbes(scratch);
    const probes = [...flags, ...verbs].map((probe, id) => ({ ...probe, id }));
    const loaded = await inPool(probes, availableParallelism(), (probe) => distModulesLoaded(probe, scratch));
    const loadsByVerb = Object.fromEntries(verbs.map((probe, i) => [probe.args[0], loaded[flags.length + i]]));
    const recorded = write ? writeRecordedCore(sharedCore(loadsByVerb)) : recordedBefore;
    const reports = [
      ...flags.map((row, i) => flagReport(row, loaded[i])),
      reportStartPath(measureStartPath(loadsByVerb, recorded, VERB_CEILINGS)),
    ];
    for (const { lines } of reports) console.log(lines.join('\n'));
    if (reports.some((report) => report.failed)) process.exitCode = 1;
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
