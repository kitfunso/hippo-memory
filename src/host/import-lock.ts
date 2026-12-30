// One import at a time per store folder: an import reads the stored rows once and then writes, so two at once
// would each miss what the other one writes.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { takeFileLock, type LockTake } from './file-lock.js';
import { PRIVATE_DIR } from './private-dir.js';

const IMPORT_LOCK_FILE = 'import.lock.db';
const WAIT_MS = 600_000;
const TICK_MS = 100;

export interface ImportTurn {
  /** How long to wait for an import that runs; 10 minutes unless given. */
  readonly waitMs?: number;
  /** Called once when another import holds the store. */
  readonly onWait?: () => void;
}

function warnUnguarded(hippoRoot: string, take: Exclude<LockTake, { kind: 'taken' }>): void {
  const unusable = take.kind === 'unusable';
  const why = unusable ? errorMessage(take.cause) : 'it still runs';
  log.warn(
    `import into ${hippoRoot} goes on without waiting for another import: ${why}`,
    unusable ? errorFields(take.cause) : {},
  );
}

/** Runs `work` while no other import writes to the store folder. When the wait ends or the lock file
 * cannot be made it says so and runs `work` anyway: a second copy of a note does less harm than none. */
export async function oneImportAtATime<T>(
  hippoRoot: string,
  work: () => T | Promise<T>,
  { waitMs = WAIT_MS, onWait }: ImportTurn = {},
): Promise<T> {
  fs.mkdirSync(hippoRoot, PRIVATE_DIR);
  const file = path.join(hippoRoot, IMPORT_LOCK_FILE);
  const deadline = Date.now() + waitMs;
  let take = takeFileLock(file);
  if (take.kind === 'held') onWait?.();
  while (take.kind === 'held' && Date.now() < deadline) {
    await pause(TICK_MS);
    take = takeFileLock(file);
  }
  if (take.kind !== 'taken') warnUnguarded(hippoRoot, take);
  try {
    return await work();
  } finally {
    if (take.kind === 'taken') take.lock.release();
  }
}
