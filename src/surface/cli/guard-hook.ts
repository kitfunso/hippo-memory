import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorMessage } from '../../base/util/log.js';
import { waitForFileLock } from '../../host/file-lock.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { guardFiles, needsCheck } from '../../infra/guards/guard-files.js';
import { setGuardHook } from '../hooks-install/json-hooks.js';
import { cliGlobalRoot } from './cli-global.js';

/** Read both inputs under the lock so the last writer always sees concurrent changes. */
export function syncGuardHook(command?: 'on' | 'off') {
  const files = guardFiles(cliGlobalRoot());
  fs.mkdirSync(path.dirname(files.lock), PRIVATE_DIR);
  const take = waitForFileLock(files.lock);
  if (take.kind !== 'taken') {
    const why = take.kind === 'unusable' ? `: ${errorMessage(take.cause)}` : '';
    throw new Error(`Could not lock the guard hook${why}. Run the command again.`);
  }
  try {
    const enabled = files.enabled();
    const guards = enabled ? files.list() : [];
    // Another hippo home can own the entry in the same Claude settings file.
    const changed = (enabled || command === 'off') && setGuardHook(needsCheck(guards));
    return { guards, changed };
  } finally {
    take.lock.release();
  }
}
