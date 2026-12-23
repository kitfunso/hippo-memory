// On a shared store a public Slack message is found in each project, and sleep keeps it apart from people's rows.
import { describe, expect, it } from 'vitest';
import { rememberUntrusted } from '../../src/api/memories/remember.js';
import { contextGet } from '../../src/api/context/context.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { consolidate } from '../../src/index.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { detectConflicts } from '../../src/domain/consolidate/conflicts.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { ingestMessage } from '../../src/surface/connectors/slack/ingest.js';
import { loadConfig } from '../../src/host/config-file.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { testInfra } from '../_helpers/infra.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { sqliteStore } = sessionPerTest();

const PUBLIC = 'the billing export runs from the ledger replica every Friday';
const OWN = 'the billing export of the ledger keeps two decimal places';
const project = (name: string) => ({ name, legacyName: name });

function store(sharedStore = true): string {
  return makeRoot('public-row', { config: { sharedStore, embeddings: { enabled: false } } });
}

let ts = 0;
async function say(root: string, text: string, isPrivate = false): Promise<void> {
  ts += 1;
  await ingestMessage(apiCtx(root), {
    teamId: 'T1',
    channel: { id: 'C1', is_private: isPrivate },
    message: { type: 'message', channel: 'C1', ts: `1700000${ts}.000100`, text, user: 'U1' },
  });
}

function note(root: string, content: string, originProject: string): string {
  const entry = { ...createMemory(content), originProject };
  writeEntry(root, entry);
  return entry.id;
}

const rows = (root: string) => loadAllEntries(root, 'default');

async function mcp(root: string, inProject: string, name: string, args: Record<string, string>): Promise<string> {
  const ctx = mcpContext({
    hippoRoot: root,
    tenantId: 'default',
    actor: 'api_key:k1',
    role: 'member',
    owner: 'ada',
    scopes: [],
    project: project(inProject),
    store: sqliteStore(root),
    config: loadConfig(root),
    infra: testInfra(),
  });
  const params = { name, arguments: args };
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, ctx);
  return JSON.stringify(res);
}

describe('a public Slack message on a shared store', () => {
  it('is found over MCP from two projects, and over REST with and without a project', async () => {
    const root = store();
    await say(root, PUBLIC);
    for (const name of ['ledger', 'walk']) {
      expect(await mcp(root, name, 'hippo_recall', { query: 'billing export' })).toContain(PUBLIC);
    }
    const found = async (filter?: { project: ReturnType<typeof project> }) =>
      (await retrieve(apiCtx(root), { query: 'billing export', filter })).results.map((r) => r.content);
    expect(await found()).toContain(PUBLIC);
    expect(await found({ project: project('walk') })).toContain(PUBLIC);
  });

  it('comes into hippo_context and the context a prompt hook reads, beside the project row', async () => {
    const root = store();
    await say(root, PUBLIC);
    note(root, OWN, 'ledger');
    const block = await mcp(root, 'ledger', 'hippo_context', {});
    expect(block).toContain(PUBLIC);
    expect(block).toContain(OWN);
    const asked = await contextGet(apiCtx(root), {
      q: 'billing export',
      currentProject: project('ledger'),
      sharedStore: true,
    });
    const texts = asked.entries.map((e) => e.entry.content);
    expect(texts).toEqual(expect.arrayContaining([PUBLIC, OWN]));
    // The prompt hook's own read: pinned rows, plus what matches the prompt.
    const hooked = await contextGet(apiCtx(root), {
      pinnedOnly: true,
      prompt: 'when does the billing export run?',
      currentProject: project('walk'),
      sharedStore: true,
    });
    expect(hooked.entries.map((e) => e.entry.content)).toContain(PUBLIC);
  });

  it('leaves a private row, a project row and a local store as they were', async () => {
    const shared = store();
    await say(shared, PUBLIC, true);
    note(shared, OWN, 'ledger');
    expect(await mcp(shared, 'walk', 'hippo_recall', { query: 'billing export' })).not.toContain(PUBLIC);
    expect(await mcp(shared, 'walk', 'hippo_recall', { query: 'billing export' })).not.toContain(OWN);
    const local = store(false);
    await say(local, PUBLIC);
    expect(rows(local)[0]?.tags).not.toContain('every-project');
  });

  it('is not paired in a conflict with a project row or a user-global row', async () => {
    const root = store();
    await say(root, 'Always deploy the billing export service on Friday afternoon');
    const never = note(root, 'Never deploy the billing export service on Friday afternoon', 'ledger');
    const global = note(root, 'Never deploy the billing export service on a Friday afternoon', '');
    const always = note(root, 'Always deploy the billing export service on Friday afternoon, per ops', 'ledger');
    const found = await detectConflicts(rows(root), new Date(), { strength: PRODUCTION_STRENGTH });
    const pairs = found.map((c) => [c.memoryAId, c.memoryBId].sort());
    // The control: two people's rows of one project still pair.
    expect(pairs).toContainEqual([never, always].sort());
    const slack = rows(root).find((e) => ![never, global, always].includes(e.id))?.id;
    expect(pairs.flat()).not.toContain(slack);
  });

  it('is not merged with a user-global note', async () => {
    const root = store();
    const text = 'the billing export runs from the ledger replica every Friday morning';
    await say(root, `${text} at nine`);
    const mine = note(root, `${text} at ten`, '');
    await consolidate(root, { dryRun: false });
    expect(rows(root).flatMap((e) => e.parents)).not.toContain(mine);
  });

  it('is not taken as the duplicate of a user-global note', async () => {
    const root = store();
    const mine = note(root, PUBLIC, '');
    await rememberUntrusted(apiCtx(root), {
      content: PUBLIC,
      scope: 'slack:public:C1',
      tags: ['source:slack'],
      artifactRef: 'slack://T1/C1/1',
      event: { connector: 'slack', eventId: 'fact-1' },
    });
    await consolidate(root, { dryRun: false });
    expect(rows(root).map((e) => e.id)).toContain(mine);
    expect(rows(root)).toHaveLength(2);
  });
});
