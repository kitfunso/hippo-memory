// What a caller sees, counts or links must be made of rows that the caller can read, whatever surface answers.
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { graphView } from '../../src/api/objects/graph.js';
import { incidentOpen } from '../../src/api/objects/object-kinds.js';
import { retrieve } from '../../src/api/recall/recall.js';
import type { Actor } from '../../src/api/types.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { DashboardReads } from '../../src/base/ports/store/dashboard-reads.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sqliteDashboardReads } from '../_helpers/env-global-opens.js';
import { insertEntityAt, insertRelationAt } from '../_helpers/graph-seed.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';
import { replaceDetectedConflicts } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry } = sessionPerTest();
beforeEach(() => void vi.stubEnv('HIPPO_HOME', makeRoot('readable-global', { init: false })));
afterEach(() => void vi.unstubAllEnvs());

const LEGAL = 'slack:private:Clegal';
const PROJECT = { name: 'ledger', legacyName: 'ledger' };

/** What a drawn row is; `origin` null is a row that names no project. */
const KINDS = {
  open: { scope: null, tags: [], origin: 'ledger' },
  'of ann': { scope: 'personal:private:ann', tags: [], origin: 'ledger' },
  'of ben': { scope: 'personal:private:ben', tags: [], origin: 'ledger' },
  'private channel': { scope: LEGAL, tags: [], origin: 'ledger' },
  'public channel': { scope: 'slack:public:C1', tags: ['source:slack'], origin: null },
  // A person typed this tag, so the row is no message of a channel.
  'typed tag': { scope: 'slack:public:C1', tags: ['SOURCE:SLACK'], origin: null },
} as const;
type Kind = keyof typeof KINDS;
const KIND_NAMES = ['open', 'of ann', 'of ben', 'private channel', 'public channel', 'typed tag'] as const;

const CALLERS = {
  ann: { subject: 'api_key:k1', role: 'member', owner: 'ann' },
  ben: { subject: 'api_key:k2', role: 'member', owner: 'ben' },
  'ben with a grant': { subject: 'api_key:k2', role: 'member', owner: 'ben', scopes: [LEGAL] },
  'an admin': { subject: 'op', role: 'admin' },
} satisfies Record<string, Actor>;
const CALLER_NAMES = ['ann', 'ben', 'ben with a grant', 'an admin'] as const;

const isPersonal = ({ kind }: { readonly kind: Kind }): boolean => kind === 'of ann' || kind === 'of ben';

/** The rule in its own words: a personal row is for its person, a private channel for an admin or a grant. */
function reads(caller: Actor, { kind }: { readonly kind: Kind }): boolean {
  if (isPersonal({ kind })) return kind === `of ${caller.owner}`;
  if (kind === 'private channel') return caller.role === 'admin' || caller.scopes !== undefined;
  return true;
}

interface Row {
  readonly text: string;
  readonly kind: Kind;
  readonly id: string;
}
type Pair = readonly [Row, Row];

interface Scene {
  readonly ctx: FullContext;
  readonly rows: readonly Row[];
  /** Each pair is an open conflict and a link of the graph. */
  readonly pairs: readonly Pair[];
  readonly seen: readonly Row[];
  readonly seenPairs: readonly Pair[];
}

interface Drawn {
  readonly kinds: readonly Kind[];
  readonly links: readonly (readonly [number, number])[];
  readonly limit: number;
}

const drawn = map(
  both(both(arr(pick(KIND_NAMES), 1, 4), arr(both(int(0, 4), int(0, 4)), 0, 4)), int(1, 4)),
  // The first row is open and linked to the next, so that a caller often has a pair to see.
  ([[kinds, links], limit]): Drawn => ({ kinds: ['open', ...kinds], links: [[0, 1], ...links], limit }),
);

function seed(ctx: FullContext, { kinds, links }: Drawn): Scene {
  const { hippoRoot: root, tenantId } = ctx;
  const rows = kinds.map((kind, i): Row => {
    const { scope, tags, origin } = KINDS[kind];
    const text = `pager ${i} ${kind}`;
    const entry = { ...createMemory(text, { scope, tenantId, tags: [...tags] }), originProject: origin };
    writeEntry(root, entry);
    return { text, kind, id: entry.id };
  });
  const ends = links.map((link) => link.map((n) => n % rows.length).sort()).filter(([a, b]) => a !== b);
  const pairs = [...new Set(ends.map(String))].map((link): Pair => {
    const [a, b] = link.split(',').map(Number);
    return [rows[a!]!, rows[b!]!];
  });
  replaceDetectedConflicts(
    root,
    pairs.map(([a, b]) => ({ memoryAId: a.id, memoryBId: b.id, reason: 'day', score: 0.9 })),
    tenantId,
  );
  seedGraph(ctx, rows, pairs);
  const seen = rows.filter((row) => reads(ctx.actor, row));
  return { ctx, rows, pairs, seen, seenPairs: pairs.filter((pair) => pair.every((row) => seen.includes(row))) };
}

function seedGraph({ hippoRoot: root, tenantId }: FullContext, rows: readonly Row[], pairs: readonly Pair[]): void {
  const nodes = new Map<Row, number>();
  for (const row of rows) {
    const memoryId = parseMemoryId(row.id);
    nodes.set(row, insertEntityAt(root, tenantId, { entityType: 'decision', name: row.text, memoryId }).id);
  }
  for (const [a, b] of pairs) {
    const [fromEntityId, toEntityId] = [nodes.get(a)!, nodes.get(b)!];
    const memoryId = parseMemoryId(a.id);
    insertRelationAt(root, tenantId, { fromEntityId, toEntityId, relType: 'references', memoryId });
  }
}

const listOf = (found: readonly string[]): string => [...found].sort().join(', ');
const texts = (rows: readonly Row[]): string => listOf(rows.map((row) => row.text));

async function tool(ctx: FullContext, name: string): Promise<string> {
  const { subject, ...rights } = ctx.actor;
  const caller = mcpContext({ ...ctx, ...rights, actor: subject, project: PROJECT });
  const params = { name, arguments: {} };
  return JSON.stringify(await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, caller));
}

async function checkTools({ ctx, rows, seen, seenPairs }: Scene, shared: boolean): Promise<void> {
  const status = await tool(ctx, 'hippo_status');
  expect(/Memories: (\d+)/.exec(status)?.[1], 'memories that hippo_status counts').toBe(`${seen.length}`);
  expect(/Open conflicts: (\d+)/.exec(status)?.[1], 'conflicts that hippo_status counts').toBe(`${seenPairs.length}`);
  const list = await tool(ctx, 'hippo_conflicts');
  // In a project the list keeps to pairs of that project, with no private channel.
  const ofProject = ({ kind }: Row): boolean => kind !== 'private channel' && KINDS[kind].origin === PROJECT.name;
  const inProject = seenPairs.filter((pair) => pair.every(ofProject));
  const listed = rows.filter((row) => inProject.some((pair) => pair.includes(row)));
  expect(texts(rows.filter((row) => list.includes(row.id))), 'rows that hippo_conflicts names').toBe(texts(listed));
  // A team's store lists ids only, and a personal row is never quoted.
  const quoted = listed.filter((row) => !shared && !isPersonal(row));
  expect(texts(rows.filter((row) => list.includes(row.text))), 'texts that hippo_conflicts shows').toBe(texts(quoted));
}

async function checkGraph({ ctx, seen, seenPairs }: Scene, limit: number): Promise<void> {
  const { nodes, edges, truncated } = await graphView(ctx, { limit });
  const names = seen.map((row) => row.text);
  const hidden = nodes.map((node) => node.name).filter((name) => !names.includes(name));
  expect(listOf(hidden), 'graph nodes out of reach').toBe('');
  expect(nodes.length, 'number of graph nodes').toBe(Math.min(limit, seen.length));
  // At exactly the limit the graph may say that it was cut.
  const most = Math.max(seen.length, seenPairs.length);
  if (most !== limit) expect(truncated, 'whether the graph says that it was cut').toBe(most > limit);
  if (most >= limit) return;
  const nameOf = (id: number) => nodes.find((node) => node.id === id)?.name;
  const links = edges.map(({ from, to }) => `${nameOf(from)} to ${nameOf(to)}`);
  expect(listOf(links), 'links of the graph').toBe(listOf(seenPairs.map(([a, b]) => `${a.text} to ${b.text}`)));
}

async function checkRecall({ ctx, seen }: Scene): Promise<void> {
  // An admin names a private channel to recall from it, and a typed tag makes no row a message for every project.
  const wanted = seen.filter(
    ({ kind }) => kind !== 'typed tag' && (kind !== 'private channel' || ctx.actor.role !== 'admin'),
  );
  // A window of just that size also shows that no other row takes a place in it.
  const window = { limit: 50, scorerWindow: Math.max(1, wanted.length) };
  const { results } = await retrieve(ctx, { query: 'pager', window, filter: { project: PROJECT } });
  expect(listOf(results.map((r) => r.content)), 'rows that a recall in the project shows').toBe(texts(wanted));
}

/** The dashboard has no caller, so it shows a personal row to nobody. */
async function checkDashboard(board: DashboardReads, { ctx, rows, pairs }: Scene): Promise<void> {
  const open = rows.filter((row) => !isPersonal(row));
  const { projects, openConflicts } = await board.totals(ctx.tenantId, Date.now());
  const hits = await board.search(ctx.tenantId, 'pager');
  const sum = (counts: readonly number[]): number => counts.reduce((a, b) => a + b, 0);
  expect(sum(projects.map((p) => p.live)), 'memories on the dashboard').toBe(open.length);
  expect(sum(hits.map((p) => p.hits)), 'dashboard search hits').toBe(open.length);
  expect(openConflicts, 'conflicts on the dashboard').toBe(pairs.filter((p) => !p.some(isPersonal)).length);
}

/** What a link to `id` answers, with the id taken out so that two refusals can be compared. */
const linkTo = (ctx: FullContext, id: string): Promise<string> =>
  incidentOpen(ctx, { incidentText: 'the pager was silent', linkedMemoryIds: [id] }).then(
    () => 'linked',
    (err: Error) => err.message.replaceAll(id, '<id>'),
  );

async function checkLinks({ ctx, rows, seen }: Scene): Promise<void> {
  const refusal = await linkTo(ctx, 'mem_000000000000');
  expect(refusal, 'a link to an id that no row has').not.toBe('linked');
  const linked: Row[] = [];
  for (const row of rows) {
    const answer = await linkTo(ctx, row.id);
    if (answer === 'linked') linked.push(row);
    else expect(answer, 'a refusal beside that of an id that no row has').toBe(refusal);
  }
  expect(texts(linked), 'rows that a link takes').toBe(texts(seen));
}

it('a caller sees, counts and links only the rows that the caller can read', async () => {
  let run = 0;
  for (const store of ['shared', 'of one person'] as const) {
    const config = { sharedStore: store === 'shared', embeddings: { enabled: false } };
    const root = makeRoot('readable', { config });
    const board = sqliteDashboardReads(root);
    onTestFinished(() => board.close());
    for (const [n, caller] of CALLER_NAMES.entries()) {
      // A failed input names its caller and its store.
      const asked = map(drawn, (input) => ({ caller, store, ...input }));
      await forAll(n, 8, asked, async (input) => {
        // A tenant of its own for each run, so that one store serves them all.
        const scene = seed(apiCtx(root, `run-${run++}`, CALLERS[caller]), input);
        await checkTools(scene, config.sharedStore);
        await checkGraph(scene, input.limit);
        // One more than the caller can read: a hidden row or link must not fill it.
        await checkGraph(scene, Math.max(scene.seen.length, scene.seenPairs.length) + 1);
        await checkRecall(scene);
        await checkDashboard(board, scene);
        await checkLinks(scene);
      });
    }
  }
});
