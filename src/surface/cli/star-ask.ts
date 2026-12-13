// The one-time GitHub star line printed after a successful `hippo init`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { processEnv } from '../../base/util/env.js';
import { errorCode, errorFields, log } from '../../base/util/log.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { boolFlag, type CliFlags } from './flag-values.js';

export const STAR_LINE =
  'Hippo is free and MIT. A star helps other developers find it: https://github.com/kitfunso/hippo-memory';

export interface StarAskEnv {
  isTTY: boolean | undefined;
  env: NodeJS.ProcessEnv;
}

/** Prints the star line once per machine, in an interactive terminal only. */
export function maybeAskForStar(
  globalRoot: string,
  flags: CliFlags,
  { isTTY, env }: StarAskEnv = { isTTY: process.stdout.isTTY, env: processEnv() },
): void {
  const ci = env.CI;
  if (!isTTY || (ci && ci !== 'false')) return;
  if (boolFlag(flags, 'json') || boolFlag(flags, 'quiet') || env.HIPPO_READ_ONLY === '1') return;
  const marker = path.join(globalRoot, '.star-ask-shown');
  try {
    fs.mkdirSync(globalRoot, PRIVATE_DIR);
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: 'wx' });
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return;
    log.warn('could not record the star ask', errorFields(err));
  }
  console.log(`\n${STAR_LINE}`);
}
