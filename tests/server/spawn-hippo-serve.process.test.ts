import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { makeRoot } from '../_helpers/make-root.js';
import { hippoServe } from '../_helpers/spawn-hippo.js';

describe('hippoServe', () => {
  it('rejects with the spawn error and both outputs in the message when the node binary does not exist', async () => {
    const exe = join(makeRoot('serve-helper-no-exe'), 'no-such-node');
    await expect(hippoServe(['serve', '--port', '0'], { exe })).rejects.toThrow(
      /failed to start: .*ENOENT.*stdout=.* stderr=/s,
    );
  });

  it('rejects with the exit code and both outputs when the child exits before it is ready', async () => {
    await expect(hippoServe(['--version'])).rejects.toThrow(
      /exited before it was ready \(code=0\)\. stdout=.* stderr=/s,
    );
  });
});
