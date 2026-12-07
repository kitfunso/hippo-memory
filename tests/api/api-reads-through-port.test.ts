// reject and authKeyTenant read through ctx.store when the context names one, never the folder hippoRoot names.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { adminActor, authCreate, authKeyTenant, NotFoundError, reject } from '../../src/api/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { listRejectionsForTenant } from '../../src/domain/trust/reject-flow.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { readEntry, writeEntry } from '../_helpers/root-forms.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

const TENANT = 'acme';
const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function root(): string {
  const made = makeRoot('api-port-reads');
  roots.push(made);
  return made;
}

function ctxAt(hippoRoot: string): FullContext {
  return apiCtx(hippoRoot, TENANT, adminActor('cli'));
}

describe('reads through a served store', () => {
  it('reject by id looks the memory up in the served store', async () => {
    const served = root();
    const plain = root();
    const onlyInFolder = createMemory('the folder holds this row, the served store does not', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      tenantId: TENANT,
    });
    writeEntry(plain, onlyInFolder);
    const ctx = { ...ctxAt(plain), store: portOnlyStore(served, ['rejections']) };
    await expect(reject(ctx, { memoryId: parseMemoryId(onlyInFolder.id), reason: 'wrong' })).rejects.toThrow(
      NotFoundError,
    );
    expect(readEntry(plain, onlyInFolder.id, TENANT)).not.toBeNull();
    expect(await listRejectionsForTenant(sqliteStore(plain), TENANT)).toEqual([]);
  });

  it('authKeyTenant finds a key in the served store', async () => {
    const served = root();
    const { keyId } = await authCreate(ctxAt(served), { label: 'served key' });
    const ctx = { ...ctxAt(root()), tenantId: 'default', store: portOnlyStore(served) };
    expect(await authKeyTenant(ctx, keyId)).toBe(TENANT);
    expect(await authKeyTenant({ ...ctx, store: sqliteStore(ctx.hippoRoot) }, keyId)).toBeUndefined();
  });
});
