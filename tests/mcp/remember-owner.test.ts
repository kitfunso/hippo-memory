// A note that a member's agent saves names that member, so the member can change it later.
import { describe, expect, it } from 'vitest';
import { forget } from '../../src/api/memories/forget.js';
import { supersede } from '../../src/api/memories/promote.js';
import { rememberUntrusted } from '../../src/api/memories/remember.js';
import type { Actor } from '../../src/api/types.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { apiCtx, type FullContext } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const key = (id: string, owner?: string): Actor => ({
  subject: `api_key:${id}`,
  role: 'member',
  ...(owner && { owner }),
});

/** One member of a shared store under `root`. */
const member = (root: string, id: string, owner?: string): FullContext => apiCtx(root, 'default', key(id, owner));

const sharedRoot = (): string =>
  makeRoot('remember-owner', { config: { sharedStore: true, embeddings: { enabled: false } } });

/** Saves a note as the agent of `ctx`'s caller does, and returns its id. */
async function agentSaves(ctx: FullContext, text: string): Promise<string> {
  const { subject, role, owner } = ctx.actor;
  const call = { name: 'hippo_remember', arguments: { text } };
  const res = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: call },
    mcpContext({ ...ctx, actor: subject, role, owner, project: { name: 'ledger', legacyName: 'ledger' } }),
  );
  // SAFETY: a tools/call reply is { content: [{ type: 'text', text }] }.
  const result = res!.result as { content: { text: string }[] };
  const reply = result.content[0]!.text;
  return /\[(mem_\w+)\]/.exec(reply)![1]!;
}

const ownerOf = (root: string, id: string): string | null | undefined =>
  loadAllEntries(root, 'default').find((row) => row.id === id)?.owner;

describe("a note that a member's agent saved", () => {
  it('is theirs to replace and forget, and no other member can', async () => {
    const root = sharedRoot();
    const [ada, bob] = [member(root, 'k1', 'ada'), member(root, 'k2', 'bob')];
    const id = await agentSaves(ada, 'the deploy script needs the staging flag');
    expect(ownerOf(root, id)).toBe('ada');
    await expect(forget(bob, id)).rejects.toThrow('was written by someone else');
    const next = await supersede(ada, id, 'the deploy script needs the staging flag and a clean tree');
    await expect(supersede(bob, next.newId, 'no flag')).rejects.toThrow('was written by someone else');
    await forget(ada, next.newId);
    expect(ownerOf(root, next.newId)).toBeUndefined();
  });

  it('names no writer when the key belongs to no person, or a connector brought it', async () => {
    const root = sharedRoot();
    const service = member(root, 'k3');
    const saved = await agentSaves(service, 'the nightly job writes to the audit bucket');
    expect(ownerOf(root, saved)).toBeNull();
    await expect(forget(service, saved)).rejects.toThrow('records no writer');
    const brought = await rememberUntrusted(member(root, 'k1', 'ada'), {
      content: 'the pager rota moves on Mondays',
    });
    expect(ownerOf(root, brought.id)).toBeNull();
  });
});
