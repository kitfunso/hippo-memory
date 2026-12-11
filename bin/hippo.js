#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { enableCompileCache } from 'node:module';

enableCompileCache();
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
  const { runCli } = await import('../dist/bundle/cli.js').catch((err) => {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' || !/dist[\\/]bundle[\\/]/.test(String(err.message))) throw err;
    console.error('hippo: the build in dist/bundle is missing or partial. Run npm run build.');
    process.exit(1);
  });

  runCli();
}
