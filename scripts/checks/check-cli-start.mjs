#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hippo.js');
const DIST_PREFIX = `${pathToFileURL(path.join(ROOT, 'dist')).href.toLowerCase()}/`;

const CEILINGS = [
  { args: ['--version'], ceiling: 4 },
  { args: ['--help'], ceiling: 40 },
];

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

function probeEnv(logFile) {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIPPO_'));
  return { ...Object.fromEntries(inherited), HIPPO_LOAD_LOG: logFile, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
}

function distModulesLoaded(args, logFile) {
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(LOAD_RECORDER)}`, BIN, ...args],
    { encoding: 'utf8', env: probeEnv(logFile) },
  );
  if (result.status !== 0) {
    throw new Error(`hippo ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  }
  const urls = JSON.parse(readFileSync(logFile, 'utf8'));
  return urls.filter((url) => url.toLowerCase().startsWith(DIST_PREFIX));
}

function main() {
  const scratch = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  let failed = false;
  try {
    for (const { args, ceiling } of CEILINGS) {
      const loaded = distModulesLoaded(args, path.join(scratch, 'loads.json'));
      const verdict = loaded.length > ceiling ? 'FAIL' : 'ok';
      console.log(
        `check-cli-start: ${verdict} hippo ${args.join(' ')} loads ${loaded.length} dist modules (ceiling ${ceiling})`,
      );
      if (loaded.length > ceiling) {
        failed = true;
        for (const url of loaded) console.log(`  ${url.slice(DIST_PREFIX.length - 'dist/'.length)}`);
        console.log(
          'Make the new import lazy (a dynamic import in the code path that needs it). Raise the ceiling only for a module the command truly needs.',
        );
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failed) process.exitCode = 1;
}

main();
