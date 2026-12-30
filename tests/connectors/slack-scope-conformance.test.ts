// ConnectorEvents.setChannelScope answers, over two tenants that hold rows of one channel.
import { expect, it, onTestFinished } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { sqliteConnectorEventsSide } from '../_helpers/connector-sides.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { seedTwoTenants, TENANT_A, TENANT_B } from '../_helpers/store-conformance.js';

const imported = (tenantId: string, scope: string): MemoryEntry =>
  createMemory(`an imported ${tenantId} line under ${scope}`, { tenantId, kind: 'raw', scope });

it("moves one tenant's rows of one channel, counts them, and moves nothing the second time", async () => {
  const { dir } = seedTwoTenants();
  const { store } = sqliteConnectorEventsSide(dir);
  onTestFinished(async () => {
    await store.close();
    removeDir(dir);
  });
  const mine = imported(TENANT_A, 'slack:private:C9');
  const other = imported(TENANT_A, 'slack:private:C8');
  const theirs = imported(TENANT_B, 'slack:private:C9');
  for (const entry of [mine, other, theirs]) {
    await store.connectorWrites.writeConnectorEntry({ entry, actor: 'connector:slack' });
  }
  const set = (isPublic: boolean) =>
    store.connectorEvents.setChannelScope?.({ tenantId: TENANT_A, channelId: 'C9' }, isPublic);
  const scopes = async () => [
    (await store.entriesByIds([mine.id], TENANT_A))[0]?.scope,
    (await store.entriesByIds([other.id], TENANT_A))[0]?.scope,
    (await store.entriesByIds([theirs.id], TENANT_B))[0]?.scope,
  ];

  expect([await set(true), await set(true)]).toEqual([1, 0]);
  expect(await scopes()).toEqual(['slack:public:C9', 'slack:private:C8', 'slack:private:C9']);
  expect([await set(false), await set(false)]).toEqual([1, 0]);
  expect(await scopes()).toEqual(['slack:private:C9', 'slack:private:C8', 'slack:private:C9']);
});
