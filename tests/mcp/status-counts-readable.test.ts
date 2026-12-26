// hippo_status counts the rows that its caller can read, so a count never says that a private note exists.
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/api/types.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { replaceDetectedConflicts, writeEntry } from '../_helpers/root-forms.js';

const LEGAL = 'slack:private:Clegal';
const ANN: Actor = { subject: 'api_key:k1', role: 'member', owner: 'ann' };
const BEN: Actor = { subject: 'api_key:k2', role: 'member', owner: 'ben' };

async function status(root: string, actor: Actor): Promise<string> {
  const { subject, ...rights } = actor;
  const res = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hippo_status', arguments: {} } },
    mcpContext({
      ...apiCtx(root, 'default', actor),
      ...rights,
      actor: subject,
      project: { name: 'ledger', legacyName: 'ledger' },
    }),
  );
  return JSON.stringify(res);
}

function seeded(): string {
  const root = makeRoot('status-readable', { config: { sharedStore: true, embeddings: { enabled: false } } });
  const add = (content: string, scope: string | null, extra: Partial<MemoryEntry> = {}): MemoryEntry => {
    const entry = { ...createMemory(content, { scope }), ...extra };
    writeEntry(root, entry);
    return entry;
  };
  const open = add('the pager rota moves on mondays', null);
  const other = add('the pager rota moves on fridays', null);
  const mine = add('a note that only ann reads', 'personal:private:ann', { pinned: true, tags: ['error'] });
  const legal = add('the supplier contract ends in march', LEGAL);
  replaceDetectedConflicts(root, [
    { memoryAId: open.id, memoryBId: other.id, reason: 'day', score: 0.9 },
    { memoryAId: open.id, memoryBId: mine.id, reason: 'day', score: 0.8 },
    { memoryAId: open.id, memoryBId: legal.id, reason: 'day', score: 0.7 },
  ]);
  return root;
}

describe('hippo_status on a shared store', () => {
  it.each([
    ['a member', BEN, 'Memories: 2 (0 pinned, 0 errors)', 1],
    ['the writer of a personal note', ANN, 'Memories: 3 (1 pinned, 1 errors)', 2],
    ['a member with a grant', { ...BEN, scopes: [LEGAL] }, 'Memories: 3 (0 pinned, 0 errors)', 2],
    ['an admin', { subject: 'op', role: 'admin' }, 'Memories: 3 (0 pinned, 0 errors)', 2],
  ] satisfies [string, Actor, string, number][])('counts for %s', async (_name, actor, memories, conflicts) => {
    const text = await status(seeded(), actor);
    expect(text).toContain(memories);
    expect(text).toContain(`Open conflicts: ${conflicts}`);
  });
});
