import { afterEach, describe, expect, it, vi } from 'vitest';
import { assembleContext } from '../../src/api/context/context.js';
import type { Context } from '../../src/api/types.js';
import type { HippoStore, StoreGroups } from '../../src/base/ports/store-index.js';
import { loadConfig } from '../../src/host/config-file.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { cleanups, execOn, holdWholeFile, newRoot, patientStore, undoAll } from '../_helpers/store-worker-server.js';

afterEach(undoAll);

function pinsOnly(project: string) {
  return {
    q: '',
    budget: 1500,
    pinnedOnly: true,
    includeRecent: 0,
    crossProject: false,
    currentProject: resolveProjectIdentity(project),
  };
}

function onWorkers(root: string): HippoStore & StoreGroups {
  const { store } = patientStore(root);
  cleanups.push(() => store.close());
  return store;
}

function contextOn(local: HippoStore & StoreGroups, project: string, home: string): Context {
  const ctx = apiCtx(project);
  const { reach } = ctx;
  if (reach === undefined) throw new Error('the project store has no reach');
  const global = { root: home, store: onWorkers(home), config: loadConfig(home) };
  return { ...ctx, store: local, reach: { ...reach, global } };
}

describe('context on worker stores', () => {
  it('fails with the local read error while the global read still waits for its store', async () => {
    const home = newRoot('context-global-held');
    vi.stubEnv('HIPPO_HOME', home);
    const project = newRoot('context-local-no-memories');
    const local = onWorkers(project);
    await assembleContext(contextOn(local, project, newRoot('context-global-open')), pinsOnly(project));
    execOn(project, 'DROP TABLE memories');
    const ctx = contextOn(local, project, home);
    holdWholeFile(home);

    await expect(assembleContext(ctx, pinsOnly(project))).rejects.toThrow(/no such table: memories/);
  });
});
