import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { hippoServe } from '../_helpers/spawn-hippo.js';

describe('hippoServe', () => {
  it('rejects ready with the spawn error and both outputs when the node binary does not exist, and stop() resolves, twice', async () => {
    const exe = join(makeRoot('serve-helper-no-exe'), 'no-such-node');
    const served = hippoServe(['serve', '--port', '0'], { exe });
    await expect(served.ready).rejects.toThrow(/failed to start: .*ENOENT.*stdout=.* stderr=/s);
    await served.stop();
    await served.stop();
  });

  it('rejects ready with the exit code and both outputs when the child exits first, and stop() resolves, twice', async () => {
    const served = hippoServe(['--version']);
    await expect(served.ready).rejects.toThrow(/exited before it was ready \(code=0\)\. stdout=.* stderr=/s);
    await served.stop();
    await served.stop();
  });

  it('lets stop() end a start that is still going, so ready rejects and nothing is left running', async () => {
    const workspace = makeStore('serve-helper-stop-early').base;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HIPPO_HOME: join(workspace, 'global-hippo'),
      HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    };
    const served = hippoServe(['serve', '--port', '0'], { cwd: workspace, env });
    await served.stop();
    await expect(served.ready).rejects.toThrow(/exited before it was ready/);
    await served.stop();
  });
});
