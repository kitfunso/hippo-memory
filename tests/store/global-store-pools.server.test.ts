import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentMachine } from '../../src/infra/machine.js';
import { sqliteServerRuntime } from '../../src/store/sqlite/runtime/server-runtime.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { globalStoresFor, workerSqliteStore } from '../_helpers/env-global-workers.js';
import { makeRoot, makeStore, type MadeStore } from '../_helpers/make-root.js';
import { onDb } from '../_helpers/store-worker-server.js';
import { trySymlink } from '../_helpers/symlink.js';
import { waitFor } from '../_helpers/wait-for.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

function workerThreads(): number {
  // SAFETY: a process report lists each worker thread of this thread under `workers`.
  return (process.report.getReport() as { workers: unknown[] }).workers.length;
}

function linkTo(root: string, label: string): string | null {
  const link = join(makeRoot(label, { init: false }), 'store');
  return trySymlink(root, link, 'junction') ? link : null;
}

function retarget(link: string, root: string): void {
  unlinkSync(link);
  trySymlink(root, link, 'junction');
}

function storeInRepo(label: string, origin: string): MadeStore {
  const made = makeStore(label);
  const { base } = made;
  mkdirSync(join(base, '.git'));
  writeFileSync(join(base, '.git', 'config'), `[remote "origin"]\n\turl = ${origin}\n`);
  return made;
}

function armsIn(root: string, session: string): number {
  return onDb(root, (db) =>
    Number(db.prepare('SELECT count(*) AS n FROM token_ledger WHERE session_id = ?').get(session)?.['n']),
  );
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
      await runtime.store.ledger?.pilotArm('default', 's-served', 1, { write: true });
      const threads = workerThreads();
      await runtime.hookStores(link, {}).writer.ledger.pilotArm('default', 's-link', 1, { write: true });
      await runtime.hookStores(real, {}).writer.ledger.pilotArm('default', 's-real', 1, { write: true });
      expect({ served: armsIn(real, 's-served'), threads: workerThreads() }).toEqual({ served: 1, threads });
    } finally {
      await runtime.close(0);
    }
  });

  it('books a hook for another store in that store after the link the server started through moves to it', async ({
    skip,
  }) => {
    const real = makeRoot('served-start');
    const other = makeRoot('served-other');
    const link = linkTo(real, 'served-start-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const runtime = sqliteServerRuntime(link);
    try {
      retarget(link, other);
      await runtime.hookStores(other, {}).writer.ledger.pilotArm('default', 's-other', 1, { write: true });
      expect([armsIn(real, 's-other'), armsIn(other, 's-other')]).toEqual([0, 1]);
    } finally {
      await runtime.close(0);
    }
  });

  it('reaches the global store a server started with after the HIPPO_HOME link moves', async ({ skip }) => {
    const home = makeRoot('reach-home');
    const link = linkTo(home, 'reach-home-link');
    if (link === null) return skip('this machine cannot make a folder link');
    vi.stubEnv('HIPPO_HOME', link);
    const runtime = sqliteServerRuntime(makeRoot('reach-served'));
    try {
      retarget(link, makeRoot('reach-moved-home'));
      expect(runtime.reachOf(false, {}).global?.root).toBe(realpathSync.native(home));
    } finally {
      await runtime.close(0);
    }
  });

  it('names projects by the remote rule of the global store a server started with after the HIPPO_HOME link moves', async ({
    skip,
  }) => {
    const home = makeRoot('rule-home');
    const link = linkTo(home, 'rule-home-link');
    if (link === null) return skip('this machine cannot make a folder link');
    vi.stubEnv('HIPPO_HOME', link);
    const { base: project, root } = storeInRepo('rule-served', 'https://github.com/acme/moved-rule');
    const runtime = sqliteServerRuntime(root);
    try {
      retarget(link, makeRoot('rule-moved-home', { config: { projectIdentity: { remote: false } } }));
      expect({
        server: runtime.host.projectIdentity(project).name,
        worker: (await runtime.store.folderFiles?.home())?.project.name,
        globalRoot: currentMachine(runtime.host).globalRoot(),
      }).toEqual({
        server: 'github.com/acme/moved-rule',
        worker: 'github.com/acme/moved-rule',
        globalRoot: realpathSync.native(home),
      });
    } finally {
      await runtime.close(0);
    }
  });

  it('gives the hook readers of a store the caller gave the remote rule the server started with', async ({ skip }) => {
    const home = makeRoot('given-rule-home');
    const link = linkTo(home, 'given-rule-home-link');
    if (link === null) return skip('this machine cannot make a folder link');
    vi.stubEnv('HIPPO_HOME', link);
    const { root } = storeInRepo('given-rule-served', 'https://github.com/acme/given-rule');
    const runtime = sqliteServerRuntime(root, { store: sqliteStore(root) });
    try {
      retarget(link, makeRoot('given-rule-moved-home', { config: { projectIdentity: { remote: false } } }));
      const { project } = await runtime.hookStores(root, {}).reader.folderFiles.home();
      expect(project.name).toBe('github.com/acme/given-rule');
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

  it('keeps one pool for a store whose folder moved and whose old name became a link to it', async ({ skip }) => {
    const parent = makeRoot('pools-old-name', { init: false });
    const old = join(parent, 'store');
    renameSync(makeRoot('pools-old-name-store'), old);
    const served = workerSqliteStore(makeRoot('pools-old-name-served'));
    const stores = globalStoresFor(served, {});
    try {
      stores.open(old);
      const moved = join(parent, 'moved');
      renameSync(old, moved);
      if (!trySymlink(moved, old, 'junction')) return skip('this machine cannot make a folder link');
      expect(stores.open(old)).toBe(stores.open(moved));
    } finally {
      await stores.close();
      await served.close();
    }
  });

  it('keeps a pool on the folder it opened in after the link it came through moves', async ({ skip }) => {
    const real = makeRoot('pools-moved');
    const link = linkTo(real, 'pools-moved-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const served = workerSqliteStore(makeRoot('pools-moved-served'));
    const stores = globalStoresFor(served, {});
    try {
      stores.open(link);
      renameSync(link, `${link}-moved`);
      await stores.open(real).ledger.pilotArm('default', 's-moved', 1, { write: true });
      expect({ booked: armsIn(real, 's-moved'), atLink: existsSync(link) }).toEqual({ booked: 1, atLink: false });
    } finally {
      await stores.close();
      await served.close();
    }
  });

  it('opens the store a link points at now after the link is pointed at another store', async ({ skip }) => {
    const first = makeRoot('pools-first');
    const link = linkTo(first, 'pools-first-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const served = workerSqliteStore(makeRoot('pools-first-served'));
    const stores = globalStoresFor(served, {});
    try {
      const before = stores.open(link);
      const later = makeRoot('pools-first-later');
      retarget(link, later);
      const after = stores.open(link);
      expect([after === before, after === stores.open(later)]).toEqual([false, true]);
    } finally {
      await stores.close();
      await served.close();
    }
  });

  it('books a hook through a link in the store the link points at now', async ({ skip }) => {
    const real = makeRoot('hook-writer-first');
    const link = linkTo(real, 'hook-writer-first-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const runtime = sqliteServerRuntime(real);
    try {
      await runtime.hookStores(link, {}).writer.ledger.pilotArm('default', 's-before', 1, { write: true });
      const other = makeRoot('hook-writer-first-other');
      retarget(link, other);
      await runtime.hookStores(link, {}).writer.ledger.pilotArm('default', 's-after', 1, { write: true });
      expect([armsIn(real, 's-before'), armsIn(real, 's-after'), armsIn(other, 's-after')]).toEqual([1, 0, 1]);
    } finally {
      await runtime.close(0);
    }
  });

  it('keeps one pool for a store folder under a link that is made after the pool opens', async ({ skip }) => {
    const parent = makeRoot('pools-later', { init: false });
    const link = linkTo(parent, 'pools-later-link');
    if (link === null) return skip('this machine cannot make a folder link');
    const served = workerSqliteStore(makeRoot('pools-later-served'));
    const stores = globalStoresFor(served, {});
    try {
      const before = stores.open(join(link, 'global'));
      mkdirSync(join(parent, 'global'));
      expect(stores.open(join(link, 'global'))).toBe(before);
    } finally {
      await stores.close();
      await served.close();
    }
  });

  it('stops the threads of a pool idle past its bound, and starts them again on the next call', async () => {
    const served = workerSqliteStore(makeRoot('pools-idle-served'));
    const stores = globalStoresFor(served, { idleStopMs: 50 });
    const root = makeRoot('pools-idle');
    try {
      const before = workerThreads();
      await stores.open(root).ledger.pilotArm('default', 's-idle-1', 1, { write: true });
      const busy = workerThreads();
      await waitFor(() => workerThreads() === before, { what: 'the idle pool threads to stop' });
      await stores.open(root).ledger.pilotArm('default', 's-idle-2', 1, { write: true });
      const booked = armsIn(root, 's-idle-1') + armsIn(root, 's-idle-2');
      expect({ started: busy > before, booked }).toEqual({ started: true, booked: 2 });
    } finally {
      await stores.close();
      await served.close();
    }
  });
});
