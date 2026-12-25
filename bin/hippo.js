#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The default import above, as a missing named export stops an old Node before this check can run.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 16)) {
  console.error(`hippo needs Node 22.16 or later; this is ${process.versions.node}.`);
  process.exit(1);
}
const { enableCompileCache, getCompileCacheDir } = nodeModule;

function privateCacheDir() {
  if (process.getuid === undefined) return path.join(tmpdir(), 'node-compile-cache');
  const dir = path.join(tmpdir(), `hippo-compile-cache-${process.getuid()}`);
  let made;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    made = lstatSync(dir);
  } catch (err) {
    if (err?.syscall === undefined && err?.code !== 'ERR_ACCESS_DENIED') throw err;
    return undefined;
  }
  return made.isDirectory() && made.uid === process.getuid() && (made.mode & 0o077) === 0 ? dir : undefined;
}

const cacheDir =
  getCompileCacheDir() === undefined &&
  process.env.NODE_COMPILE_CACHE === undefined &&
  process.env.NODE_DISABLE_COMPILE_CACHE === undefined
    ? privateCacheDir()
    : undefined;
if (cacheDir !== undefined) enableCompileCache(cacheDir);
// node:sqlite warns once per process, and an agent reads the lines on each hippo call.
const emit = process.emitWarning;
process.emitWarning = (w, ...rest) =>
  rest[0] === 'ExperimentalWarning' && /SQLite/.test(String(w)) ? undefined : emit.call(process, w, ...rest);

const [, , first, ...more] = process.argv;

async function answersVersionAlone() {
  if ((first !== '--version' && first !== '-v') || more.length > 0) return false;
  const { validateFlags } = await import('../dist/base/util/env.js');
  return validateFlags().length === 0;
}

if (await answersVersionAlone()) {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (!/^\d+\.\d+\.\d+/.test(manifest.version)) throw new Error('package.json has no version');
  console.log(manifest.version);
} else {
  const bundle = new URL('../dist/bundle/', import.meta.url).href;
  const { runCli } = await import('../dist/bundle/cli.js').catch((err) => {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !String(err.url).startsWith(bundle)) throw err;
    console.error('hippo: the build in dist/bundle is missing or partial. Run npm run build.');
    process.exit(1);
  });

  runCli();
}
