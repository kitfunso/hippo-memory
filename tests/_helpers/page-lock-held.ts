// A lock of the rule page that is held when hippo first asks for it, and free after one wait.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { vi } from 'vitest';
import { takeRulePageLock } from '../../src/infra/rule-page-file.js';
import { HIPPO_BIN } from './hippo-bin.js';

// In the hippo process only: it holds the page's lock itself and frees it at its first wait.
const HELD_UNTIL_WAIT = `
import { createRequire } from 'node:module';
if (process.argv[1] === process.env.HIPPO) {
  const { DatabaseSync } = createRequire(process.env.HIPPO)('node:sqlite');
  const db = new DatabaseSync(process.env.HELD);
  db.exec('BEGIN IMMEDIATE');
  const wait = Atomics.wait;
  let held = true;
  Atomics.wait = (...args) => {
    if (held) db.close();
    held = false;
    return wait(...args);
  };
}
`;

/** For each hippo that starts after this; `dir` takes the preload file. */
export function pageLockHeldUntilWait(global: string, dir: string): void {
  const taken = takeRulePageLock(global).take;
  if (taken.kind === 'taken') taken.lock.release();
  const preload = path.join(dir, 'held.mjs');
  fs.writeFileSync(preload, HELD_UNTIL_WAIT);
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
  vi.stubEnv('HIPPO', HIPPO_BIN);
  vi.stubEnv('HELD', path.join(global, 'rule-pages.json.lock'));
}
