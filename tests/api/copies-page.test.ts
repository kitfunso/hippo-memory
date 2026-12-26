// Copies of one text take one place under a limit or a budget, so the page still fills.
import { describe, expect, it } from 'vitest';
import { contextGet } from '../../src/api/context/context.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { loadConfig } from '../../src/host/config-file.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { testInfra } from '../_helpers/infra.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const { sqliteStore } = sessionPerTest();

const COPY = 'payments deploy release desk: ask for a freeze check first';
const OTHERS = [
  'window opens at ten',
  'rolls back with the blue switch',
  'needs the signing token',
  'waits for two runs',
];

function store(holders = ['ann', 'ben', 'cat', 'dan', 'eve']): string {
  const root = makeRoot('copies-page', { config: { embeddings: { enabled: false } } });
  for (const owner of holders) writeEntry(root, createMemory(COPY, { owner }));
  for (const text of OTHERS) writeEntry(root, createMemory(`payments deploy ${text}`));
  return root;
}

const query = 'payments deploy release desk';
const here = { q: query, currentProject: { name: 'ledger', legacyName: 'ledger' } };

describe('a page over a store where several people hold one text', () => {
  it('recall fills its limit with different texts', async () => {
    const found = await retrieve(apiCtx(store()), { query, window: { limit: 5 } });
    expect(new Set(found.results.map((r) => r.content)).size).toBe(5);
    expect(found.results).toHaveLength(5);
  });

  it('the MCP tool shows what it would with one copy, and counts no copy as left out', async () => {
    const shown = async (root: string): Promise<string> => {
      const ctx = mcpContext({
        hippoRoot: root,
        tenantId: 'default',
        actor: 'api_key:k1',
        role: 'member',
        owner: 'ann',
        scopes: [],
        project: here.currentProject,
        store: sqliteStore(root),
        config: loadConfig(root),
        infra: testInfra(),
      });
      const params = { name: 'hippo_recall', arguments: { query, budget: 200 } };
      return JSON.stringify(await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, ctx));
    };
    const header = (reply: string) => /Found \d+ memories/.exec(reply)?.[0];
    const reply = await shown(store());
    expect(header(reply)).toBe(header(await shown(store(['ann']))));
    expect(reply).not.toContain('## Cutoff');
  });

  it('context fills its limit and its budget with different texts', async () => {
    const root = store();
    const limited = await contextGet(apiCtx(root), { ...here, limit: 5 });
    expect(limited.entries).toHaveLength(5);
    // Five places of the budget would go to the copies, which leaves no room for the other notes.
    const budgeted = await contextGet(apiCtx(root), { ...here, budget: 70 });
    expect(new Set(budgeted.entries.map((r) => r.entry.content)).size).toBeGreaterThan(3);
  });
});
