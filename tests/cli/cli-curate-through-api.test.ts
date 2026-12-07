// `hippo reject` and `hippo invalidate` reach the trust and learn flows through src/api, as HTTP and MCP do.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { adminActor, ForbiddenError, memoryInvalidate, rejectOnHost, remember } from '../../src/api/index.js';
import { handleInvalidate } from '../../src/surface/cli/curate.js';
import { handleReject } from '../../src/surface/cli/rejections.js';
import { listRejectionsForTenant } from '../../src/domain/trust/reject-flow.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { readEntry, writeEntry } from '../_helpers/root-forms.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

let root: string;
const cli = (tenantId = 'default'): FullContext => apiCtx(root, tenantId, adminActor('cli'));

beforeEach(() => {
  root = makeRoot('cli-curate-api', { config: { embeddings: { enabled: false } } });
});
afterEach(() => removeDir(root));

describe('the CLI curate verbs go through src/api', () => {
  it('hippo reject writes the tombstone under the api actor and removes the row', async () => {
    const id = (await remember(cli(), { content: 'the backup job runs on tuesdays at noon' })).id;
    const run = await runInProcess(() =>
      handleReject({ hippoRoot: root, tenantId: 'default', args: [id], flags: { reason: 'wrong day' } }),
    );
    expect(run.status).toBe(0);
    expect(readEntry(root, id, 'default')).toBeNull();
    expect((await listRejectionsForTenant(sqliteStore(root), 'default')).map((row) => row.rejectedBy)).toEqual([
      adminActor('cli').subject,
    ]);
  });

  it('hippo reject of a row with a lead-in says only that lead-in is refused; --value and a bare row do not', async () => {
    const withLeadIn = createMemory('Yes.', { leadIn: 'user: Is the flight booked?' });
    const bare = createMemory('Sure thing.');
    writeEntry(root, withLeadIn);
    writeEntry(root, bare);
    const reject = (args: string[], flags: Record<string, string>) =>
      runInProcess(() =>
        handleReject({ hippoRoot: root, tenantId: 'default', args, flags: { reason: 'wrong', ...flags } }),
      );

    const byId = await reject([withLeadIn.id], {});
    expect(byId.stdout).toContain('The text is refused under this lead-in only. Use --value to refuse it everywhere.');
    const byBare = await reject([bare.id], {});
    expect(byBare.stdout).not.toContain('under this lead-in only');
    const byValue = await reject([], { value: 'Yes.' });
    expect(byValue.stdout).not.toContain('under this lead-in only');
  });

  it('hippo invalidate weakens the matching row through the api', async () => {
    const id = (await remember(cli(), { content: 'we deploy with jenkins pipelines' })).id;
    const run = await runInProcess(() =>
      handleInvalidate({
        hippoRoot: root,
        tenantId: 'default',
        args: ['jenkins'],
        flags: { reason: 'github actions' },
      }),
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(id);
    expect(readEntry(root, id, 'default')?.confidence).toBe('stale');
  });

  it('rejectOnHost reports every removed row and refuses a caller who is not the host admin', async () => {
    const text = 'the nightly export runs at four in the morning';
    const id = (await remember(cli(), { content: text })).id;
    const result = await rejectOnHost(cli(), { memoryId: parseMemoryId(id), reason: 'wrong time' });
    expect(result).toMatchObject({ content: text, removedIds: [id], successorIds: [], dormantSuccessorIds: [] });
    expect(readEntry(root, id, 'default')).toBeNull();
    const member = apiCtx(root, 'default', { subject: 'api_key:hk_m', role: 'member' });
    await expect(rejectOnHost(member, { value: 'anything else', reason: 'x' })).rejects.toThrow(ForbiddenError);
  });

  it('rejectOnHost keeps the personal refusal for a personal row by id', async () => {
    const owner: FullContext = apiCtx(root, 'default', { subject: 'api_key:hk_a', role: 'member', owner: 'a' });
    const id = (await remember(owner, { content: 'my own reminder about the dentist', personal: true })).id;
    await expect(rejectOnHost(cli(), { memoryId: parseMemoryId(id), reason: 'x' })).rejects.toThrow(
      "Personal memories can't be rejected. Use forget to remove it.",
    );
  });

  it('memoryInvalidate weakens only the context tenant', async () => {
    const here = (await remember(cli(), { content: 'we deploy with jenkins pipelines' })).id;
    const there = (await remember(cli('other'), { content: 'we deploy with jenkins pipelines' })).id;
    const result = await memoryInvalidate(cli(), { from: 'jenkins', to: 'github actions', type: 'migration' }, {});
    expect(result.targets).toEqual([here]);
    expect(readEntry(root, here, 'default')?.confidence).toBe('stale');
    expect(readEntry(root, there, 'other')?.confidence).not.toBe('stale');
  });
});
