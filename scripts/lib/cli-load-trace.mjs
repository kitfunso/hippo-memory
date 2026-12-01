import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const urls = [];
registerHooks({
  load(url, context, next) {
    urls.push(url);
    return next(url, context);
  },
});
process.on('exit', () => writeFileSync(process.env.HIPPO_LOAD_LOG, JSON.stringify(urls)));
`;

export function distModulesLoaded(args, { env, cwd = process.cwd() }) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-load-trace-'));
  try {
    const logFile = path.join(scratch, 'loads.json');
    const result = spawnSync(
      process.execPath,
      ['--import', `data:text/javascript,${encodeURIComponent(LOAD_RECORDER)}`, BIN, ...args],
      { encoding: 'utf8', cwd, env: { ...env, HIPPO_LOAD_LOG: logFile } },
    );
    if (result.status !== 0) {
      throw new Error(`hippo ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
    }
    return JSON.parse(readFileSync(logFile, 'utf8'))
      .filter((url) => url.toLowerCase().startsWith(DIST_PREFIX))
      .map((url) => url.slice(DIST_PREFIX.length - 'dist/'.length));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
