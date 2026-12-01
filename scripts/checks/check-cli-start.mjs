#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;
const VERB_ROW = pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verb-row.js')).href;
const VERB_LOADED_EXIT = 64;

const CEILINGS = [
  { args: ['--version'], ceiling: 4 },
  { args: ['--help'], ceiling: 40 },
];

const VERB_CEILINGS = {
  init: 648,
  remember: 604,
  supersede: 604,
  recall: 640,
  explain: 602,
  trace: 603,
  refine: 604,
  eval: 606,
  context: 642,
  sleep: 631,
  'daily-runner': 628,
  dedup: 604,
  status: 658,
  audit: 602,
  github: 623,
  slack: 613,
  provenance: 658,
  dag: 600,
  drill: 600,
  assemble: 600,
  'correction-latency': 658,
  outcome: 601,
  conflicts: 603,
  resolve: 603,
  reject: 600,
  rejections: 600,
  unreject: 600,
  dormant: 600,
  projects: 600,
  quarantine: 600,
  'capture-error': 636,
  doctor: 658,
  'support-bundle': 658,
  tokens: 658,
  failures: 658,
  snapshot: 603,
  session: 603,
  handoff: 603,
  card: 601,
  current: 603,
  forget: 601,
  inspect: 658,
  embed: 604,
  watch: 603,
  learn: 603,
  promote: 603,
  share: 603,
  peers: 603,
  sync: 603,
  import: 624,
  export: 603,
  capture: 639,
  setup: 641,
  'last-sleep': 641,
  'session-rules': 643,
  'session-end': 665,
  '__session-end-worker': 654,
  'pre-compact': 632,
  'compact-resume': 635,
  'post-compact': 633,
  'note-written': 633,
  '__note-import-worker': 631,
  'codex-run': 658,
  '__codex-session-end-worker': 645,
  hook: 417,
  predict: 601,
  decide: 607,
  incident: 607,
  process: 607,
  policy: 607,
  skill: 607,
  brief: 607,
  note: 606,
  graph: 605,
  invalidate: 601,
  wm: 603,
  dashboard: 602,
  mcp: 602,
  serve: 602,
  goal: 611,
  auth: 600,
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
  return [...new Set(dist.map((url) => url.split('?')[0]))];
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

async function verbProbes(scratch) {
  const { COMMANDS } = await import(pathToFileURL(path.join(ROOT, 'dist', 'surface', 'cli', 'verbs.js')).href);
  const verbs = Object.keys(COMMANDS);
  const missing = verbs.filter((verb) => !Object.hasOwn(VERB_CEILINGS, verb));
  const gone = Object.keys(VERB_CEILINGS).filter((verb) => !verbs.includes(verb));
  if (missing.length > 0 || gone.length > 0) {
    throw new Error(
      `VERB_CEILINGS must hold one row per verb: add ${JSON.stringify(missing)} at the count this check prints, remove ${JSON.stringify(gone)}`,
    );
  }
  const home = path.join(scratch, 'home');
  const cwd = path.join(scratch, 'cwd');
  mkdirSync(home);
  mkdirSync(cwd);
  const sandbox = { HIPPO_HOME: home, HIPPO_LOAD_STOP_AT: VERB_ROW, HOME: home, USERPROFILE: home };
  return verbs.map((verb) => ({ args: [verb], ceiling: VERB_CEILINGS[verb], exit: VERB_LOADED_EXIT, sandbox, cwd }));
}

function report({ args, ceiling }, loaded) {
  const verdict = loaded.length > ceiling ? 'FAIL' : 'ok';
  console.log(
    `check-cli-start: ${verdict} hippo ${args.join(' ')} loads ${loaded.length} dist modules (ceiling ${ceiling})`,
  );
  if (loaded.length <= ceiling) return false;
  for (const url of loaded) console.log(`  ${url.slice(DIST_PREFIX.length - 'dist/'.length)}`);
  console.log(
    'Make the new import lazy (a dynamic import in the code path that needs it). Raise the ceiling only for a module the command truly needs.',
  );
  return true;
}

async function main() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  try {
    const flags = CEILINGS.map((row) => ({ ...row, exit: 0 }));
    const probes = [...flags, ...(await verbProbes(scratch))].map((probe, id) => ({ ...probe, id }));
    const loaded = await inPool(probes, availableParallelism(), (probe) => distModulesLoaded(probe, scratch));
    const failed = probes.map((probe, i) => report(probe, loaded[i])).some(Boolean);
    if (failed) process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
