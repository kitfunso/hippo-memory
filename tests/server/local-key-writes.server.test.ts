// The member key in server.key can change the rows saved by local chat capture.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { serveKeyed, type KeyedServer } from '../_helpers/keyed-server.js';
import { makeRoot } from '../_helpers/make-root.js';
import { listMemoryConflicts, readEntry, replaceDetectedConflicts, writeEntry } from '../_helpers/root-forms.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { onHandle } from '../_helpers/test-session.js';

let root: string;
let server: KeyedServer;
let made = 0;

beforeAll(async () => {
  root = makeRoot('local-key-writes', { config: { embeddings: { enabled: false } } });
  server = await serveKeyed({ hippoRoot: root, port: 0 });
});
afterAll(() => server.stop());

function seed(fields: Partial<MemoryEntry> = {}): string {
  const entry = { ...createMemory(`ledger detail ${++made}`), ...fields };
  writeEntry(root, entry);
  return entry.id;
}

async function forget(id: string, headers?: { authorization: string }): Promise<[number, string]> {
  const res = await fetch(`${server.url}/v1/memories/${id}`, { method: 'DELETE', headers });
  return [res.status, await res.text()];
}

describe('the local key on a row by id', () => {
  it('forgets a row with no writer', async () => {
    const id = seed();
    expect((await forget(id))[0]).toBe(200);
    expect(readEntry(root, id)).toBeNull();
  });

  it('takes the copy that hippo saved from the chat with the row, and names what stays', async () => {
    const text = 'Never deploy the Alder service on Friday';
    const content = `Remember this: ${text}.`;
    const id = seed({ content: content.slice(0, -1), source: 'capture', confidence: 'observed', owner: null });
    const copy = seed({
      content,
      source: 'user-message',
      tags: ['user-message'],
      kind: 'raw',
      owner: 'user:local',
      confidence: 'observed',
    });
    const longer = seed({ content: `${content} Ask first.`, source: 'capture', confidence: 'observed' });
    const [status, body] = await forget(id);
    expect(readEntry(root, copy)).toBeNull();
    expect([status, JSON.parse(body)]).toEqual([
      200,
      {
        ok: true,
        id,
        alsoRemoved: [{ id: copy, kind: 'chat copy' }],
        alsoHolds: [{ id: longer, raw: false }],
        marked: true,
      },
    ]);
  });

  it('is refused on a row another person wrote, and on a restricted row it cannot reach', async () => {
    const bobs = seed({ owner: 'bob' });
    const restricted = seed({ scope: 'team:private:pay', owner: 'user:local' });

    const refused = await forget(bobs);
    expect(refused[0]).toBe(403);
    expect(refused[1]).toContain('was written by someone else');
    expect((await forget(restricted))[0]).toBe(404);
    expect([readEntry(root, bobs)?.id, readEntry(root, restricted)?.id]).toEqual([bobs, restricted]);
  });

  it('leaves an ordinary member key refused on a row with no writer', async () => {
    const member = onHandle(root, (db) => createApiKey(db, { tenantId: 'default', role: 'member' }));
    const id = seed();

    const refused = await forget(id, { authorization: `Bearer ${member.plaintext}` });
    expect(refused[0]).toBe(403);
    expect(refused[1]).toContain('records no writer');
    expect(readEntry(root, id)?.id).toBe(id);
  });

  it.skipIf(needsHippoDb('team'))('has the same right over MCP, where a resolve deletes the loser', async () => {
    const [kept, loser] = [seed(), seed()];
    replaceDetectedConflicts(root, [{ memoryAId: kept, memoryBId: loser, reason: 'codes', score: 0.9 }]);
    const [conflict] = await listMemoryConflicts(root);
    const params = { name: 'hippo_resolve', arguments: { conflict_id: conflict!.id, keep: kept, forget: true } };

    const res = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    });

    expect(await res.text()).toContain(`deleted ${loser}`);
    expect(readEntry(root, loser)).toBeNull();
  });
});
