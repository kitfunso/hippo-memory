import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { runCliCommand } from '../../src/surface/cli/cli-runtime.js';
import { handleFailures } from '../../src/surface/cli/status.js';
import { makeRoot } from '../_helpers/make-root.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('hippo failures --global reads the global store the command started with, after HIPPO_HOME changes', async () => {
  const started = makeRoot('failures-global-started');
  const moved = join(makeRoot('failures-global-moved', { init: false }), 'missing');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubEnv('HIPPO_HOME', started);
  const report = runCliCommand(async () => {
    vi.stubEnv('HIPPO_HOME', moved);
    await handleFailures({ hippoRoot: moved, tenantId: 'default', args: [], flags: { global: true, json: true } });
  });
  await expect(report).resolves.toBeUndefined();
});
