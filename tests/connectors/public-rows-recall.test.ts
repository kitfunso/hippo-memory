// On a shared store a recall in a project finds public connector messages, and nothing else changes for them.
import { describe, expect, it } from 'vitest';
import { contextGet } from '../../src/api/context/context.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { detectConflicts } from '../../src/domain/consolidate/conflicts.js';
import { loadConfig } from '../../src/host/config-file.js';
import { ingestMessage } from '../../src/surface/connectors/slack/ingest.js';
import { remember, rememberUntrusted } from '../../src/api/memories/remember.js';
import { supersede } from '../../src/api/memories/promote.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { testInfra } from '../_helpers/infra.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { sqliteStore } = sessionPerTest();

const SLACK = 'the billing export runs from the ledger replica every Friday';
const GITHUB = 'the billing export job fails when the replica lags an hour';
const project = (name: string) => ({ name, legacyName: name });

const store = (): string =>
  makeRoot('public-recall', { config: { sharedStore: true, embeddings: { enabled: false } } });

let ts = 0;
async function say(root: string, text: string): Promise<void> {
  ts += 1;
  await ingestMessage(apiCtx(root), {
    teamId: 'T1',
    channel: { id: 'C1', is_private: false },
    message: { type: 'message', channel: 'C1', ts: `1700${String(ts).padStart(6, '0')}.000100`, text, user: 'U1' },
  });
}

interface Over {
  originProject: string | null;
  scope?: string;
  tenantId?: string;
  tags?: string[];
}

/** A row as a connector or a person on master wrote it. */
function entry(content: string, over: Over) {
  const tags = over.tags ?? (over.scope === undefined ? [] : ['source:slack']);
  const made = createMemory(content, { tenantId: over.tenantId, tags });
  return { ...made, scope: over.scope ?? null, originProject: over.originProject };
}

const row = (root: string, content: string, over: Over): void => writeEntry(root, entry(content, over));

async function mcp(root: string, name: string, args: Record<string, string>, inProject = 'ledger'): Promise<string> {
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
  return JSON.stringify(await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, ctx));
}

const recalled = async (root: string, query: string): Promise<string[]> =>
  (await retrieve(apiCtx(root), { query, filter: { project: project('ledger') } })).results.map((r) => r.content);

describe('a note a person saves', () => {
  it.each([
    ['a Slack tag', { tags: ['ops', 'source:slack'] }],
    ['any source tag, in any case', { tags: ['Source:Wiki'] }],
    ['a Slack address', { artifactRef: 'slack://T1/C1/1.2' }],
    ['a GitHub address', { artifactRef: 'github://acme/ledger/issue/1' }],
  ])('with %s is refused in one sentence, and nothing is stored', async (_name, marks) => {
    const root = store();
    const saved = remember(apiCtx(root), { content: SLACK, scope: 'slack:public:C1', ...marks });
    await expect(saved).rejects.toThrow(BadRequestError);
    await expect(saved).rejects.toThrow(/^only a connector or an importer can set /);
    expect(loadAllEntries(root, 'default')).toEqual([]);
  });

  it('with the tag over MCP is refused, and other tags and addresses are kept', async () => {
    const root = store();
    // The transport turns this error into the reply.
    const saved = mcp(root, 'hippo_remember', { text: SLACK, tag: 'source:slack' });
    await expect(saved).rejects.toThrow('only a connector');
    const { id } = await remember(apiCtx(root), {
      content: GITHUB,
      tags: ['resource:db', 'ops'],
      artifactRef: 'https://github.com/acme/ledger/issues/1',
    });
    expect(loadAllEntries(root, 'default').map((e) => [e.id, e.tags])).toEqual([[id, ['resource:db', 'ops']]]);
  });
});

describe('a note on a store of one person', () => {
  it('takes a source tag and a connector address, as it always did', async () => {
    const root = makeRoot('local-marks', { config: { embeddings: { enabled: false } } });
    const marks = { tags: ['source:book'], artifactRef: 'slack://T1/C1/1.2' };
    const { id } = await remember(apiCtx(root), { content: SLACK, ...marks });
    await supersede(apiCtx(root), id, GITHUB, { tags: ['source:wiki'] });
    expect(
      loadAllEntries(root, 'default')
        .map((e) => e.tags)
        .sort(),
    ).toEqual([['source:book'], ['source:wiki']]);
  });

  it('on a shared store, a supersede with a source tag is refused and the old row stays current', async () => {
    const root = store();
    const { id } = await remember(apiCtx(root), { content: SLACK });
    await expect(supersede(apiCtx(root), id, GITHUB, { tags: ['source:slack'] })).rejects.toThrow('only a connector');
    expect(loadAllEntries(root, 'default').map((e) => [e.id, e.supersededBy])).toEqual([[id, null]]);
  });
});

describe('a recall in a project on a shared store', () => {
  it('finds a public Slack and a public GitHub message over MCP and REST', async () => {
    const root = store();
    await say(root, SLACK);
    await rememberUntrusted(apiCtx(root), {
      content: GITHUB,
      kind: 'raw',
      scope: 'github:public:acme/ledger',
      tags: ['source:github'],
      artifactRef: 'github://acme/ledger/issue/1',
      event: { connector: 'slack', eventId: 'e1' },
    });
    expect(loadAllEntries(root, 'default').map((e) => e.originProject)).toEqual([null, null]);
    const text = await mcp(root, 'hippo_recall', { query: 'billing export' });
    expect(text).toContain(SLACK);
    expect(text).toContain(GITHUB);
    expect(await recalled(root, 'billing export')).toEqual(expect.arrayContaining([SLACK, GITHUB]));
  });

  it('finds a row written before, and nothing else that has no place in the project', async () => {
    const root = store();
    row(root, 'billing export note from the old import', { originProject: null, scope: 'slack:public:C9' });
    row(root, 'billing export note of the walk project', { originProject: 'walk' });
    row(root, 'billing export note a person left', { originProject: null });
    row(root, 'billing export note under a look-alike scope', { originProject: null, scope: 'slack:publicity:C1' });
    row(root, 'billing export note of another tenant', {
      originProject: null,
      scope: 'slack:public:C9',
      tenantId: 'theirs',
    });
    const bare = { originProject: null, scope: 'slack:public:C9', tags: [] };
    row(root, 'billing export note a person filed under a channel scope', bare);
    expect(await recalled(root, 'billing export')).toEqual(['billing export note from the old import']);
    const text = await mcp(root, 'hippo_recall', { query: 'billing export' });
    expect(text).toContain('from the old import');
    for (const other of ['walk project', 'a person left', 'look-alike', 'another tenant', 'under a channel scope']) {
      expect(text).not.toContain(other);
    }
  });

  it('puts the project note first, above chat that does not say the word', async () => {
    const root = store();
    for (let i = 0; i < 40; i++) await say(root, `standup chatter number ${i}`);
    row(root, 'the project keeps its migrations in one folder', { originProject: 'ledger' });
    expect((await recalled(root, 'project'))[0]).toBe('the project keeps its migrations in one folder');
  });
});

describe('the project rows keep their place in a recall', () => {
  const topics = ['invoice', 'payroll', 'refund', 'ledger', 'audit', 'quota', 'tariff', 'voucher', 'rebate', 'escrow'];
  const note = (topic: string) => `the ${topic} export of this project keeps two decimal places in each row`;
  const open = { originProject: null, scope: 'slack:public:C1' };

  it('puts the own note in the top 10 behind 600 public rows, and finds a message with no rival', async () => {
    const root = store();
    const chatter = topics.flatMap((topic) =>
      Array.from({ length: 60 }, (_, i) => entry(`${topic} export chatter ${i}`, open)),
    );
    const notes = topics.map((topic) => entry(note(topic), { originProject: 'ledger' }));
    const lone = entry('the zebra migration runs on Sunday', open);
    await sqliteStore(root).lessonWrites.writeTogether([...chatter, ...notes, lone]);
    for (const topic of topics) {
      const found = await recalled(root, `${topic} export`);
      expect(found).toContain(note(topic));
      expect(found.filter((c) => c.includes('chatter')).length).toBeLessThanOrEqual(5);
    }
    expect(await mcp(root, 'hippo_recall', { query: 'refund export' })).toContain(note('refund'));
    expect(await recalled(root, 'zebra migration')).toContain(lone.content);
  });

  it('finds a project note by the text that led into it, behind a full window of public rows', async () => {
    const root = store();
    const chatter = Array.from({ length: 250 }, (_, i) => entry(`billing amounts chatter ${i}`, open));
    const led = { ...entry('Yes, half to even', { originProject: 'ledger' }), leadIn: 'Round the billing amounts?' };
    await sqliteStore(root).lessonWrites.writeTogether([...chatter, led]);
    expect(await recalled(root, 'billing amounts')).toContain('Yes, half to even');
  });

  it('puts the message that answers best above a project note that shares a small word', async () => {
    const root = store();
    const answer = 'the wifi password is on the kitchen board';
    row(root, answer, open);
    row(root, 'port 8080 is for the staging host', { originProject: 'ledger' });
    expect((await recalled(root, 'where is the wifi password'))[0]).toBe(answer);
  });

  it('gives no place to a project note that does not hold the query words', async () => {
    const root = store();
    const chatter = Array.from({ length: 12 }, (_, i) => entry(`zebra migration step ${i}`, open));
    const unrelated = topics.map((topic) => entry(note(topic), { originProject: 'ledger' }));
    await sqliteStore(root).lessonWrites.writeTogether([...chatter, ...unrelated]);
    const found = await recalled(root, 'zebra migration');
    expect(found.filter((c) => c.startsWith('zebra'))).toHaveLength(10);
  });
});

describe('outside a recall, a public message stays as before', () => {
  it('takes no place in context without a query, the prompt hook or context with a query', async () => {
    const root = store();
    const open = { originProject: null, scope: 'slack:public:C1' };
    const chatter = Array.from({ length: 250 }, (_, i) => entry(`billing export chatter ${i}`, open));
    await sqliteStore(root).lessonWrites.writeTogether(chatter);
    row(root, 'billing export keeps two decimal places', { originProject: 'ledger' });
    const block = await mcp(root, 'hippo_context', {});
    expect(block).toContain('two decimal places');
    expect(block).not.toContain('chatter');
    const read = async (opts: { q?: string; prompt?: string; pinnedOnly?: boolean }) =>
      (await contextGet(apiCtx(root), { ...opts, currentProject: project('ledger'), sharedStore: true })).entries.map(
        (e) => e.entry.content,
      );
    expect(await read({ q: 'billing export' })).toEqual(['billing export keeps two decimal places']);
    const hooked = await read({ pinnedOnly: true, prompt: 'how does the billing export work?' });
    expect(hooked.join()).not.toContain('chatter');
  });

  it('pairs in no conflict with a project row', async () => {
    const root = store();
    await say(root, 'Always deploy the billing export service on Friday afternoon');
    row(root, 'Never deploy the billing export service on Friday afternoon', { originProject: 'ledger' });
    expect(
      await detectConflicts(loadAllEntries(root, 'default'), new Date(), { strength: PRODUCTION_STRENGTH }),
    ).toEqual([]);
  });
});
