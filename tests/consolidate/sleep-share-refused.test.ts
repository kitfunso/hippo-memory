// A global store that takes no copy (a sandbox with a read-only home) ended the whole sleep with exit 1, after the
// project's own rows were already merged and before the graph and the summary were made.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSleep } from '../../src/api/sleep/sleep-run.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

afterEach(() => vi.restoreAllMocks());

describe('a sleep whose global store takes no copy', () => {
  it('finishes the phases after the share, and says so', async () => {
    const root = makeRoot('sleep-no-share');
    writeEntry(root, createMemory('the parcel scanner needs a full battery before the shift'));
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = await runSleep(
      apiCtx(root, 'default', { subject: 'test', role: 'admin' }),
      {},
      { autoShare: () => Promise.reject(new Error('attempt to write a readonly database')) },
    );
    expect(result.ambient?.totalMemories).toBe(1);
    expect(said.mock.calls.map(([line]) => String(line)).join('')).toContain(
      'nothing was shared to the global store: attempt to write a readonly database',
    );
  });
});
