import * as fs from 'node:fs';
import * as path from 'node:path';
import { takeFileLock } from '../../host/file-lock.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { guardFiles, needsCheck } from '../../infra/guards/guard-files.js';
import { setGuardHook } from '../hooks-install/json-hooks.js';
import { cliGlobalRoot } from './cli-global.js';

/** Read both inputs under the lock so the last writer always sees concurrent changes. */
export function syncGuardHook() {
  const files = guardFiles(cliGlobalRoot());
  fs.mkdirSync(path.dirname(files.lock), PRIVATE_DIR);
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 3000;
  let take = takeFileLock(files.lock);
  while (take.kind === 'held' && Date.now() < deadline) {
    Atomics.wait(idle, 0, 0, 20);
    take = takeFileLock(files.lock);
  }
  if (take.kind !== 'taken') {
    throw new Error('Could not lock the guard hook. Run the command again.');
  }
  try {
    const active = files.enabled() && needsCheck(files.list());
    return { active, changed: setGuardHook(active) };
  } finally {
    take.lock.release();
  }
}
