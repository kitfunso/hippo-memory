// Two processes that record the same scope at the same time leave one row with the later time.
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { onHandle } from '../_helpers/test-session.js';
import { waitFor } from '../_helpers/wait-for.js';

const STORE_URL = pathToFileURL(join(import.meta.dirname, '..', '..', 'dist', 'store/sqlite/store.js')).href;
const EARLIER = '2026-03-01T12:00:00.000Z';
const LATER = '2026-03-01T13:00:00.000Z';

// Each writer reports ready and spins on the barrier, since spawn latency alone would run them one after the other.
function writerScript(root: string, barrier: string, ready: string, now: string): string {
  return `
    import { existsSync, writeFileSync } from 'node:fs';
    import { sqliteStore } from ${JSON.stringify(STORE_URL)};
    const root = ${JSON.stringify(root)};
    const store = sqliteStore(root, { globalRoot: root, fakeNowMs: ${Date.parse(now)} });
    writeFileSync(${JSON.stringify(ready)}, 'ready');
    const deadline = Date.now() + 20000;
    while (existsSync(${JSON.stringify(barrier)})) if (Date.now() > deadline) process.exit(3);
    await store.sessions.markPrivateReads('default', 'ada', ['slack:private:c1']);
    await store.close();
  `;
}

it('keeps one row with the later time when two processes record one scope at once', async () => {
  const root = makeRoot('private-reads-writers');
  const barrier = join(root, 'barrier');
  writeFileSync(barrier, 'wait');
  const ready = [LATER, EARLIER].map((_, i) => join(root, `ready-${i}`));
  const exits = [LATER, EARLIER].map((now, i) => {
    const file = join(root, `writer-${i}.mjs`);
    writeFileSync(file, writerScript(root, barrier, ready[i] ?? '', now));
    const child = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'inherit'] });
    return new Promise((resolve) => child.on('exit', resolve));
  });
  await waitFor(() => ready.every((file) => existsSync(file)), { timeoutMs: 20_000, what: 'both writers ready' });
  rmSync(barrier);
  expect(await Promise.all(exits)).toEqual([0, 0]);
  const rows = onHandle(root, (db) => db.prepare('SELECT scope, last_read_at FROM private_reads').all());
  expect(rows).toEqual([{ scope: 'slack:private:c1', last_read_at: LATER }]);
});
