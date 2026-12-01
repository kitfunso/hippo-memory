import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { sqliteServerRuntime } from '../../src/store/sqlite/runtime/server-runtime.js';
import { globalStoresFor, workerSqliteStore } from '../../src/store/sqlite/runtime/worker-store.js';
import { makeRoot } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';

function workerThreads(): number {
  // SAFETY: a process report lists each worker thread of this thread under `workers`.
  return (process.report.getReport() as { workers: unknown[] }).workers.length;
}

function linkTo(root: string, label: string): string | null {
  const link = join(makeRoot(label, { init: false }), 'store');
  return trySymlink(root, link, 'junction') ? link : null;
}

describe('the store pools a server opens on one hippo.db', () => {
  it('gives the prompt hook writer the served pool for its own root, whatever path names the root', async ({
    skip,
  }) => {
    const real = makeRoot('hook-writer');
    const link = linkTo(real, 'hook-writer-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const runtime = sqliteServerRuntime(link);
    try {
      await runtime.hookStores(link, {}).writer.ledger.pilotArm('default', 's-own', 1, { write: true });
      const threads = workerThreads();
      await runtime.hookStores(real, {}).writer.ledger.pilotArm('default', 's-hook', 1, { write: true });
      expect(workerThreads()).toBe(threads);
    } finally {
      await runtime.close(0);
    }
  });

  it('opens one pool for two paths to one store', async ({ skip }) => {
    const real = makeRoot('pools-other');
    const link = linkTo(real, 'pools-other-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const served = workerSqliteStore(makeRoot('pools-served'));
    const stores = globalStoresFor(served, {});
    try {
      expect(stores.open(link)).toBe(stores.open(real));
    } finally {
      await stores.close();
      await served.close();
    }
  });
});
