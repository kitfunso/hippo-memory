#!/usr/bin/env node
import { distModulesLoaded } from '../lib/cli-load-trace.mjs';

const CEILINGS = [
  { args: ['--version'], ceiling: 4 },
  { args: ['--help'], ceiling: 40 },
];

function probeEnv() {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIPPO_'));
  return { ...Object.fromEntries(inherited), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
}

function main() {
  let failed = false;
  for (const { args, ceiling } of CEILINGS) {
    const loaded = distModulesLoaded(args, { env: probeEnv() });
    const verdict = loaded.length > ceiling ? 'FAIL' : 'ok';
    console.log(
      `check-cli-start: ${verdict} hippo ${args.join(' ')} loads ${loaded.length} dist modules (ceiling ${ceiling})`,
    );
    if (loaded.length > ceiling) {
      failed = true;
      for (const file of loaded) console.log(`  ${file}`);
      console.log(
        'Make the new import lazy (a dynamic import in the code path that needs it). Raise the ceiling only for a module the command truly needs.',
      );
    }
  }
  if (failed) process.exitCode = 1;
}

main();
