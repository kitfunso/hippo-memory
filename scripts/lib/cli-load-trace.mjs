import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/hippo.js', import.meta.url));
const DIST_PREFIX = `${pathToFileURL(path.join(path.dirname(BIN), '..', 'dist')).href.toLowerCase()}/`;
export const VERB_LOADED_EXIT = 64;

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

export async function distModulesLoaded(args, { env, cwd = process.cwd(), exit = 0 }) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-load-trace-'));
  try {
    const logFile = path.join(scratch, 'loads.json');
    const { code, stderr } = await exitOf(args, { ...env, HIPPO_LOAD_LOG: logFile }, cwd);
    if (code !== exit) {
      throw new Error(`hippo ${args.join(' ')} exited ${code}, expected ${exit}: ${stderr.trim()}`);
    }
    const urls = JSON.parse(readFileSync(logFile, 'utf8'));
    const dist = urls.filter((url) => url.toLowerCase().startsWith(DIST_PREFIX));
    return [...new Set(dist.map((url) => url.split('?')[0]))].map((url) =>
      url.slice(DIST_PREFIX.length - 'dist/'.length),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
