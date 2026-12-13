import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteServerRuntime } from '../../src/store/sqlite/runtime/server-runtime.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot, makeStore, type MadeStore } from '../_helpers/make-root.js';
import { onDb } from '../_helpers/store-worker-server.js';
import { trySymlink } from '../_helpers/symlink.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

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
});
