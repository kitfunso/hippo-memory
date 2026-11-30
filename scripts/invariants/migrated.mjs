import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHippoDbReadOnly } from '../../dist/db/open.js';
import { initStore } from '../../dist/store/sqlite/runtime/handles.js';

let held;

export function migratedDb() {
  if (held) return held;
  const base = mkdtempSync(join(tmpdir(), 'hippo-invariants-'));
  const root = join(base, '.hippo');
  mkdirSync(root);
  initStore(root);
  held = openHippoDbReadOnly(root);
  process.on('exit', () => {
    held.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return held;
}
