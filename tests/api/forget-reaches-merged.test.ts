// Sleep merges near-duplicates into one row: removing a source takes its text out of that row at once.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forget,
  promote,
  rawArchive,
  quarantineEdit,
  quarantineMerge,
  reject,
  autoShareToGlobal,
  shareToGlobal,
  sleepWholeStore,
  storeRefinement,
  supersede,
} from '../../src/api/index.js';
import { conflictResolve } from '../../src/api/memories/conflicts.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { dormantForget } from '../../src/api/sleep/dormant.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { undoMerges, type SourceRemoval } from '../../src/base/records/merge-undo.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { importVault } from '../../src/entry/importers.js';
import { handleCommentDeleted } from '../../src/surface/connectors/github/deletion.js';
import { handleMessageDeleted } from '../../src/surface/connectors/slack/deletion.js';
import { handleMessageChanged } from '../../src/surface/connectors/slack/edit.js';
import { messageRef } from '../../src/surface/connectors/slack/ref.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { listMemoryConflicts, replaceDetectedConflicts } from '../_helpers/root-forms-parts/conflicts.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const A = 'billing deploys run on tuesday after the morning standup';
const B = 'billing deploys need a signed tag and run on tuesday';
const C = 'billing deploys run on tuesday and need two approvals';
const TS = (n: number) => `170000000${n}.000100`;

type Fields = (n: number) => Partial<MemoryEntry>;
const note: Fields = () => ({});
const raw: Fields = () => ({ kind: 'raw' });
const slack: Fields = (n) => ({ kind: 'raw', artifactRef: messageRef('T1', 'C1', TS(n)) });
const github: Fields = (n) => ({ kind: 'raw', artifactRef: `github://acme/app/comment/${n}` });

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

const sleep = (root: string) => sleepWholeStore(apiCtx(root), { noShare: true });
const merges = (root: string) => loadAllEntries(root, 'default').filter((row) => row.source === 'consolidation');

/** A store where one sleep merged `A`, `B` and `C`; replay off, since it lengthens half-lives. */
async function merged(fields: Fields = note) {
  const root = makeRoot('forget-merged', { config: { replay: { count: 0 } } });
  const sources = [A, B, C].map((text, n) => add(root, text, { tags: [`only-${n}`], ...fields(n) }));
  await sleep(root);
  const [merge] = merges(root);
  expect(merge!.content).toContain(A);
  return { root, sources, merge: merge! };
}

/** Moves a row to the dormant store, as a sleep with dormant memories on does. */
function fade(root: string, entry: MemoryEntry): void {
  const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
}

/** Every place that still holds `text`: rows, the full-text index, dormant rows and markdown files. */
function placesHolding(root: string, text: string): string[] {
  const inStore = onHandle(
    root,
    (db) =>
      db
        .prepare(
          `SELECT 'row ' || id AS place, content AS body FROM memories
         UNION ALL SELECT 'index ' || id, content || tags FROM memories_fts
         UNION ALL SELECT 'dormant ' || id, entry_json FROM dormant_memories`,
        )
        // SAFETY: each arm of the union selects two TEXT columns under these names.
        .all() as Array<{ place: string; body: string }>,
  );
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md'));
  return [
    ...inStore.filter(({ body }) => body.includes(text)).map(({ place }) => place),
    ...files.filter((f) => readFileSync(join(root, f), 'utf8').includes(text)),
  ];
}

async function resolveAgainst(ctx: FullContext, loser: MemoryEntry, choice: { forget?: true; rejectLoser?: true }) {
  const winner = add(ctx.hippoRoot, 'the safe code is 9020');
  replaceDetectedConflicts(ctx.hippoRoot, [{ memoryAId: loser.id, memoryBId: winner.id, reason: 'codes', score: 0.9 }]);
  const [conflict] = await listMemoryConflicts(ctx.hippoRoot);
  return conflictResolve(ctx, conflict!.id, { keepId: winner.id, ...choice });
}

const slackEdit = (ctx: FullContext) =>
  handleMessageChanged(ctx, {
    teamId: 'T1',
    channel: { id: 'C1', is_private: false },
    message: { type: 'message', channel: 'C1', user: 'U1', ts: TS(0), text: 'the kitchen closes at noon on friday' },
    eventId: 'Ev_edit',
  });

type Take = (ctx: FullContext, gone: MemoryEntry) => Promise<object | void>;
/** Each way a person or a connector removes the source `gone`. */
const PATHS: ReadonlyArray<readonly [string, Fields, Take]> = [
  ['forget', note, (ctx, gone) => forget(ctx, gone.id)],
  ['reject by id', note, (ctx, gone) => reject(ctx, { memoryId: parseMemoryId(gone.id), reason: 'x' })],
  ['reject by value', note, (ctx) => reject(ctx, { value: A, reason: 'x' })],
  ['reject of a raw row', raw, (ctx) => reject(ctx, { value: A, reason: 'x' })],
  ['archive', raw, (ctx, gone) => rawArchive(ctx, gone.id, 'x')],
  ['conflict forget', note, (ctx, gone) => resolveAgainst(ctx, gone, { forget: true })],
  ['conflict reject', note, (ctx, gone) => resolveAgainst(ctx, gone, { rejectLoser: true })],
  [
    'dormant forget',
    note,
    (ctx, gone) => {
      fade(ctx.hippoRoot, gone);
      return dormantForget(ctx, gone.id);
    },
  ],
  [
    'Slack delete',
    slack,
    (ctx) => handleMessageDeleted(ctx, { teamId: 'T1', channelId: 'C1', deletedTs: TS(0), eventId: 'Ev_delete' }),
  ],
  ['Slack edit', slack, slackEdit],
  [
    'GitHub comment delete',
    github,
    (ctx, gone) =>
      handleCommentDeleted(ctx, {
        artifactRef: gone.artifactRef!,
        idempotencyKey: 'k1',
        deliveryId: 'd1',
        eventName: 'issue_comment',
      }),
  ],
];

describe('removing a source of a merged memory', () => {
  it.each(PATHS)('%s takes its text out, and gives the other sources back', async (_name, fields, take) => {
    const { root, sources, merge } = await merged(fields);
    const [gone, ...left] = sources;
    const leftIds = left.map((row) => row.id).sort();
    const ctx = apiCtx(root);

    await take(ctx, gone!);

    expect(placesHolding(root, A).filter((place) => !place.endsWith('.md'))).toEqual([]);
    expect(placesHolding(root, 'only-0').filter((place) => place.startsWith('index'))).toEqual([]);
    // The markdown files follow the commit.
    await vi.waitFor(() => expect(placesHolding(root, A)).toEqual([]), { timeout: 5_000 });
    // Before the recall, which lengthens the half-life of what it shows.
    expect(left.map((row) => readEntry(root, row.id)!.halfLifeDays)).toEqual(left.map((row) => row.halfLifeDays));
    const { results } = await retrieve(ctx, { query: 'billing deploys on tuesday' });
    const found = results.filter((row) => row.content.includes('billing'));
    expect(found.map((row) => row.id).sort()).toEqual(leftIds);

    await sleep(root);

    const [again, ...more] = merges(root);
    expect(more).toEqual([]);
    expect(again!.id).not.toBe(merge.id);
    expect([...again!.parents].sort()).toEqual(leftIds);
    expect(placesHolding(root, A)).toEqual([]);
  });

  it('carries on the text of a source that faded, with no tag of the removed one', async () => {
    const { root, sources } = await merged();
    fade(root, sources[2]!);

    await forget(apiCtx(root), sources[0]!.id);

    const [carrier, ...more] = merges(root);
    expect(more).toEqual([]);
    expect(carrier!.content).toBe(mergedText(mergedHeader(1), [C]));
    expect(carrier!.parents).toEqual([sources[2]!.id]);
    expect(carrier!.tags).toEqual(['only-1', 'only-2']);
  });

  it('is not undone by a sleep that read the source before it went', async () => {
    const root = makeRoot('forget-merged-race');
    const [a, b] = [add(root, A), add(root, B)];
    const merge = {
      ...createMemory(mergedText(mergedHeader(2), [A, B]), { source: 'consolidation' }),
      parents: [a.id, b.id],
    };
    const snapshot = new Map([a, b].map((row) => [row.id, readEntry(root, row.id)!]));
    const faded = [a, b].map((row) => ({ ...snapshot.get(row.id)!, halfLifeDays: 2 }));

    await forget(apiCtx(root), a.id);
    batchWriteAndDeleteInFolder(root, [merge, ...faded], [], { snapshot });

    expect(loadAllEntries(root, 'default').map((row) => [row.content, row.halfLifeDays])).toEqual([
      [B, b.halfLifeDays],
    ]);
  });
});

const FACT = 'the vault code is 4471';

/** A fact sleep read out of `source`. */
const factOf = (root: string, source: MemoryEntry, text: string, fields: Partial<MemoryEntry> = {}) =>
  add(root, text, {
    layer: Layer.Semantic,
    confidence: 'inferred',
    tags: ['extracted'],
    dagLevel: 1,
    extractedFrom: source.id,
    ...fields,
  });

describe('removing a memory that facts were read out of', () => {
  it.each(PATHS)('%s takes each fact and the summary over it', async (_name, fields, take) => {
    const root = makeRoot('forget-facts');
    const [gone, other] = [A, 'the kettle is in the blue kitchen'].map((text, n) => add(root, text, fields(n)));
    const summary = add(root, `summary: ${FACT}`, {
      layer: Layer.Semantic,
      confidence: 'inferred',
      tags: ['dag-summary'],
      dagLevel: 2,
    });
    factOf(root, gone!, FACT, { dagParentId: summary.id });
    fade(root, factOf(root, gone!, `${FACT} at night`));
    const kept = factOf(root, other!, 'the kettle is blue');

    await take(apiCtx(root), gone!);

    expect(placesHolding(root, FACT).filter((place) => !place.endsWith('.md'))).toEqual([]);
    await vi.waitFor(() => expect(placesHolding(root, FACT)).toEqual([]), { timeout: 5_000 });
    expect(readEntry(root, kept.id)).not.toBeNull();
  });

  it('keeps the fact a person chose over its source in a conflict', async () => {
    const root = makeRoot('forget-facts-conflict');
    const source = add(root, A);
    const fact = factOf(root, source, FACT);
    replaceDetectedConflicts(root, [{ memoryAId: source.id, memoryBId: fact.id, reason: 'codes', score: 0.9 }]);
    const [conflict] = await listMemoryConflicts(root);

    await conflictResolve(apiCtx(root), conflict!.id, { keepId: fact.id, forget: true });

    expect(loadAllEntries(root, 'default').map((entry) => entry.id)).toEqual([fact.id]);
  });

  it('names what went, and marks what a person pinned or edited', async () => {
    const { root, sources, merge } = await merged();
    const ctx = apiCtx(root);
    writeEntry(root, { ...readEntry(root, merge.id)!, pinned: true });
    const pinned = factOf(root, sources[0]!, FACT, { pinned: true });
    const old = factOf(root, sources[0]!, 'the vault is on floor two');
    const { newId } = await supersede(ctx, old.id, 'the vault is on floor three');

    const done = await forget(ctx, sources[0]!.id);

    expect(done.alsoRemoved).toEqual(
      expect.arrayContaining([
        { id: merge.id, kind: 'merged', pinned: true },
        { id: pinned.id, kind: 'fact', pinned: true },
        { id: old.id, kind: 'fact' },
        { id: newId, kind: 'fact', edited: true },
      ]),
    );
    expect(done.alsoRemoved).toHaveLength(4);
    expect(placesHolding(root, 'the vault').filter((place) => !place.endsWith('.md'))).toEqual([]);
  });

  it('names an edit of the merged memory, which stays', async () => {
    const { root, sources, merge } = await merged();
    const ctx = apiCtx(root);
    const { newId } = await supersede(ctx, merge.id, 'billing ships on tuesday');
    const { newId: again } = await supersede(ctx, newId, 'billing ships on tuesday at ten');

    const done = await forget(ctx, sources[0]!.id);

    expect(done.alsoRemoved).toEqual([{ id: merge.id, kind: 'merged' }]);
    expect(done.keptEdits).toEqual([newId, again]);
    expect(readEntry(root, again)).not.toBeNull();
  });

  it.each([
    ['a dormant forget', PATHS.find(([name]) => name === 'dormant forget')![2]],
    ['a conflict resolve with forget', PATHS.find(([name]) => name === 'conflict forget')![2]],
    ['a conflict resolve with a reject', PATHS.find(([name]) => name === 'conflict reject')![2]],
  ])('names what went on %s', async (_what, take) => {
    const { root, sources, merge } = await merged();
    const pinned = factOf(root, sources[0]!, FACT, { pinned: true });

    const done = await take(apiCtx(root), sources[0]!);

    expect(done).toMatchObject({
      alsoRemoved: [
        { id: merge.id, kind: 'merged' },
        { id: pinned.id, kind: 'fact', pinned: true },
      ],
    });
  });

  it('counts the sources that stay when the merged memory itself goes', async () => {
    const { root, sources, merge } = await merged();

    expect(await forget(apiCtx(root), merge.id)).toEqual({ ok: true, id: merge.id, keptSources: sources.length });
  });

  it('names over MCP what went on a resolve', async () => {
    const { root, sources, merge } = await merged();
    const winner = add(root, 'the safe code is 9020');
    replaceDetectedConflicts(root, [{ memoryAId: sources[0]!.id, memoryBId: winner.id, reason: 'codes', score: 0.9 }]);
    const [conflict] = await listMemoryConflicts(root);
    const { actor, ...ctx } = apiCtx(root);
    const params = { name: 'hippo_resolve', arguments: { conflict_id: conflict!.id, keep: winner.id, forget: true } };

    const answer = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
      mcpContext({ ...ctx, actor: actor.subject, role: 'admin' }),
    );

    expect(JSON.stringify(answer)).toContain(`deleted ${sources[0]!.id}\\n  Also removed merged memory ${merge.id}`);
  });

  it('keeps the short reply when nothing else went', async () => {
    const root = makeRoot('forget-alone');
    const alone = add(root, A);

    expect(await forget(apiCtx(root), alone.id)).toEqual({ ok: true, id: alone.id, marked: true });
  });
});

describe('a row in the personal scope of somebody else', () => {
  it.each(PATHS)('%s leaves it as it is, and names it nowhere', async (_name, fields, take) => {
    const root = makeRoot('forget-others');
    const [gone, other] = [A, B].map((text, n) => add(root, text, fields(n)));
    const theirs = { scope: 'personal:private:bob' };
    const held = (over: Partial<MemoryEntry> = {}) =>
      add(root, mergedText(mergedHeader(2), [A, B]), {
        ...theirs,
        source: 'consolidation',
        layer: Layer.Semantic,
        parents: [gone!.id, other!.id],
        ...over,
      });
    const kept = [held(), factOf(root, gone!, FACT, theirs)];
    const asleep = [held(), factOf(root, gone!, `${FACT} at night`, theirs)];
    for (const entry of asleep) fade(root, entry);
    const before = kept.map((entry) => readEntry(root, entry.id));

    const reply = JSON.stringify((await take(apiCtx(root), gone!)) ?? {});

    expect(kept.map((entry) => readEntry(root, entry.id))).toEqual(before);
    const audit = JSON.stringify(onHandle(root, (db) => auditRowsOn(db)).filter((entry) => entry.op !== 'remember'));
    for (const { id } of [...kept, ...asleep]) {
      expect(reply).not.toContain(id);
      expect(audit).not.toContain(id);
    }
    const faded = onHandle(root, (db) => db.prepare('SELECT id FROM dormant_memories').all());
    expect(faded).toEqual(expect.arrayContaining(asleep.map(({ id }) => expect.objectContaining({ id }))));
  });
});

describe('a removal that no person asked for', () => {
  /** A pinned fact, an edited one and a plain one, all read out of `source`. */
  async function threeFacts(root: string, source: MemoryEntry) {
    const pinned = factOf(root, source, FACT, { pinned: true });
    const old = factOf(root, source, 'the vault is on floor two');
    const { newId } = await supersede(apiCtx(root), old.id, 'ask dana for the vault first');
    const plain = factOf(root, source, 'the vault opens at nine');
    return { stay: [pinned.id, newId], go: [old.id, plain.id] };
  }
  const here = (root: string, ids: readonly string[]) => ids.filter((id) => readEntry(root, id));

  it.each([
    ['a renamed note', (folder: string) => renameSync(join(folder, 'a.md'), join(folder, 'b.md'))],
    ['an edited note', (folder: string) => writeFileSync(join(folder, 'a.md'), `${A} now`)],
  ])('keeps the facts a person pinned or edited on the import of %s, and tells it', async (_what, change) => {
    const root = makeRoot('import-facts');
    const folder = makeRoot('import-facts-notes');
    writeFileSync(join(folder, 'a.md'), A);
    const run = () => importVault(folder, { tenantId: 'default', hippoRoot: root, name: 'notes' });
    const [note] = (await run()).entries;
    const { stay, go } = await threeFacts(root, note!);
    change(folder);

    const done = await run();

    expect(here(root, [...stay, ...go])).toEqual(stay);
    expect(done.archived).toBe(1);
    expect([...done.keptRows!].sort()).toEqual([...stay].sort());
  });

  /** What a person did to a merged memory; each answers the row that now holds the merge. */
  const OWNED: ReadonlyArray<readonly [string, boolean, (root: string, held: MemoryEntry) => Promise<string>]> = [
    [
      'pinned',
      false,
      async (root, held) => {
        writeEntry(root, { ...held, pinned: true });
        return held.id;
      },
    ],
    [
      'reworded in review',
      true,
      async (root, held) => (await quarantineEdit(apiCtx(root), held.id, 'billing keys are with dana')).newId,
    ],
    [
      'corrected in one line in review',
      true,
      async (root, held) =>
        (await quarantineEdit(apiCtx(root), held.id, held.content.replace(A, `${A}, never on friday`))).newId,
    ],
    [
      'joined to another memory in review',
      true,
      async (root, held) => {
        const { originProject } = held;
        const into = add(root, 'rosalind has the blue binder', { originProject });
        return (await quarantineMerge(apiCtx(root), held.id, into.id, 'keys are with dana, the binder too')).newId;
      },
    ],
  ];
  const EDITED = (folder: string) => writeFileSync(join(folder, 'n0.md'), 'the kitchen closes at noon on friday');
  it.each(OWNED)('keeps a merged memory %s on an import, and tells it', async (_what, review, own) => {
    const root = makeRoot('import-merges', { config: { review: { enabled: review }, replay: { count: 0 } } });
    const folder = makeRoot('import-merges-notes');
    [A, B, C].forEach((text, n) => writeFileSync(join(folder, `n${n}.md`), text));
    const run = () => importVault(folder, { tenantId: 'default', hippoRoot: root, name: 'notes' });
    await run();
    await sleep(root);
    const id = await own(root, merges(root)[0]!);
    const before = readEntry(root, id);
    EDITED(folder);

    const done = await run();

    expect(done.archived).toBe(1);
    expect(readEntry(root, id)).toEqual(before);
    expect(done.keptRows).toEqual([id]);
  });

  it.each(OWNED)('keeps a merged memory %s on a Slack edit', async (_what, review, own) => {
    const root = makeRoot('slack-merges', { config: { review: { enabled: review }, replay: { count: 0 } } });
    for (const [n, text] of [A, B, C].entries()) add(root, text, slack(n));
    await sleep(root);
    const id = await own(root, merges(root)[0]!);
    const before = readEntry(root, id);

    await slackEdit(apiCtx(root));

    expect(readEntry(root, id)).toEqual(before);
    expect(loadAllEntries(root, 'default').filter((row) => row.content === A)).toEqual([]);
  });

  it('takes a merged memory that a model reworded, as no person wrote it', async () => {
    const { root, merge } = await merged(slack);
    await storeRefinement(apiCtx(root), merge, 'billing deploys follow the monday rule');

    await slackEdit(apiCtx(root));

    expect(readEntry(root, merge.id)).toBeNull();
  });

  it('keeps a merge over a pinned one, whose text still has a source', async () => {
    const { root, merge } = await merged(slack);
    writeEntry(root, { ...merge, pinned: true });
    const top = add(root, mergedText(mergedHeader(2), [A, 'the kettle is blue']), {
      source: 'consolidation',
      confidence: 'inferred',
      parents: [merge.id],
    });

    await slackEdit(apiCtx(root));

    expect(readEntry(root, top.id)?.content).toBe(top.content);
  });

  it.each([
    ['keeps them on a Slack edit', slackEdit, true],
    ['takes them on a Slack delete', PATHS.find(([name]) => name === 'Slack delete')![2], false],
  ] as const)('%s', async (_what, take, kept) => {
    const root = makeRoot('slack-facts');
    const message = add(root, A, slack(0));
    // An empty store reads the old markdown files in again.
    add(root, B);
    const { stay, go } = await threeFacts(root, message);

    await take(apiCtx(root), message);

    expect(here(root, [...stay, ...go])).toEqual(kept ? stay : []);
  });
});

describe('removing a memory with a copy in the global store', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('forget-global');
    vi.stubEnv('HIPPO_HOME', home);
  });
  afterEach(() => void vi.unstubAllEnvs());

  const COPIES: ReadonlyArray<readonly [string, (ctx: FullContext, id: string) => Promise<string>]> = [
    ['promoted', async (ctx, id) => (await promote(ctx, id)).globalId],
    [
      'shared',
      async (ctx, id) => {
        const outcome = await shareToGlobal(ctx, parseMemoryId(id), { force: true });
        if (outcome.kind !== 'shared') throw new Error(outcome.kind);
        return outcome.entry.id;
      },
    ],
    [
      'automatic',
      async (ctx) => {
        const [copy, ...more] = await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });
        expect(more).toEqual([]);
        return copy!.id;
      },
    ],
  ];
  const REMOVALS: ReadonlyArray<
    readonly [string, (ctx: FullContext, id: string) => Promise<{ alsoRemoved?: unknown }>]
  > = [
    ['forget', (ctx, id) => forget(ctx, id)],
    ['reject', (ctx, id) => reject(ctx, { memoryId: parseMemoryId(id), reason: 'x' })],
  ];

  const TAKEN = COPIES.flatMap(([how, copy]) => REMOVALS.map(([verb, take]) => [how, verb, copy, take] as const));
  it.each(TAKEN.filter(([how, verb]) => how !== 'promoted' || verb === 'reject'))(
    'takes a %s copy on %s, and what the global sleep merged from it',
    async (_how, _verb, copy, take) => {
      const root = makeRoot('forget-shared');
      const ctx = apiCtx(root);
      const mine = add(root, A);
      const others = [B, C].map((text) => add(home, text));
      const copyId = await copy(ctx, mine.id);
      writeEntry(home, { ...readEntry(home, copyId)!, scope: null });
      const same = add(home, A);
      const merge = add(home, mergedText(mergedHeader(3), [A, B, C]), {
        source: 'consolidation',
        layer: Layer.Semantic,
        parents: [copyId, ...others.map((entry) => entry.id)],
        originProject: readEntry(home, copyId)!.originProject,
      });

      const { alsoRemoved } = await take(ctx, mine.id);

      expect(alsoRemoved).toEqual([
        { id: copyId, kind: 'copy' },
        { id: merge.id, kind: 'copy' },
      ]);
      const left = loadAllEntries(home, 'default').filter((entry) => entry.content.includes(A));
      // A row a person wrote there names no source, so it stays.
      expect(left.map((entry) => entry.id)).toEqual([same.id]);
    },
  );

  it.each(TAKEN)('finds a %s copy that has a lead-in on %s', async (how, verb, copy, take) => {
    const ctx = apiCtx(makeRoot('forget-lead-in'));
    const mine = add(ctx.hippoRoot, A, { leadIn: 'the release calendar' });
    const copyId = await copy(ctx, mine.id);
    const stays = how === 'promoted' && verb === 'forget';

    const done = await take(ctx, mine.id);

    expect(done).toMatchObject(
      stays ? { keptCopies: [{ id: copyId }] } : { alsoRemoved: [{ id: copyId, kind: 'copy' }] },
    );
    expect(readEntry(home, copyId) !== null).toBe(stays);
  });

  /** Each verb that keeps a promoted copy but takes one that hippo shared; `next` is the new text. */
  const next = 'billing deploys moved to thursday';
  const REPLACED: ReadonlyArray<readonly [string, (ctx: FullContext, mine: MemoryEntry) => Promise<object | void>]> = [
    ['supersede', (ctx, mine) => supersede(ctx, mine.id, next)],
    ['a conflict resolve with forget', PATHS.find(([name]) => name === 'conflict forget')![2]],
  ];
  const HELD = COPIES.flatMap(([how, copy]) => REPLACED.map(([verb, take]) => [how, verb, copy, take] as const));
  it.each(HELD)('settles a %s copy of the old text on %s', async (how, _verb, copy, take) => {
    const ctx = apiCtx(makeRoot('replace-shared'));
    const mine = add(ctx.hippoRoot, A);
    const copyId = await copy(ctx, mine.id);
    const same = add(home, A);
    const stays = how === 'promoted';

    const done = await take(ctx, mine);

    expect(done).toMatchObject(
      stays ? { keptCopies: [{ id: copyId }] } : { alsoRemoved: [{ id: copyId, kind: 'copy' }] },
    );
    expect(readEntry(home, copyId) !== null).toBe(stays);
    expect(readEntry(home, same.id)).not.toBeNull();
  });

  it('shares only the new text at the next sleep after a supersede', async () => {
    const ctx = apiCtx(makeRoot('replace-share-again'));
    const mine = add(ctx.hippoRoot, A);
    await supersede(ctx, mine.id, next);

    const copies = await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });

    expect(copies.map((copy) => copy.content)).toEqual([next]);
  });

  it('says nothing more on a supersede of a merged memory with no copy', async () => {
    const { root, merge } = await merged();

    const done = await supersede(apiCtx(root), merge.id, next);

    expect(done).toEqual({ ok: true, oldId: merge.id, newId: done.newId });
  });

  it.each([
    ['forget', note, (ctx: FullContext, id: string) => forget(ctx, id)],
    ['archive', raw, (ctx: FullContext, id: string) => rawArchive(ctx, id, 'x')],
  ] as const)('keeps a promoted copy on %s, and names it', async (verb, fields, take) => {
    const root = makeRoot('forget-promoted');
    const ctx = apiCtx(root);
    const mine = add(root, A, fields(0));
    const { globalId } = await promote(ctx, mine.id);

    const done = await take(ctx, mine.id);

    expect(done.keptCopies).toEqual([verb === 'archive' ? { id: globalId, raw: true } : { id: globalId }]);
    expect(done.alsoRemoved).toBeUndefined();
    expect(readEntry(root, mine.id)).toBeNull();
    expect(readEntry(home, globalId)!.content).toBe(A);
  });

  it('says so when the copy could not be removed, and still forgets the memory', async () => {
    const root = makeRoot('forget-shared-fails');
    const mine = add(root, A);
    const copyId = await COPIES[1]![1](apiCtx(root), mine.id);
    const ctx = apiCtx(root);
    vi.spyOn(ctx.reach!.globalTarget!.store.entryWrites, 'remove').mockRejectedValue(new Error('database is locked'));

    const done = await forget(ctx, mine.id);

    expect(done).toEqual({
      ok: true,
      id: mine.id,
      marked: true,
      sharedCopyError: `${copyId}: database is locked`,
    });
    expect(readEntry(root, mine.id)).toBeNull();
  });

  it('makes no global store to look in', async () => {
    const none = join(makeRoot('forget-no-global'), 'none');
    mkdirSync(none);
    vi.stubEnv('HIPPO_HOME', none);
    const root = makeRoot('forget-no-global-local');

    await forget(apiCtx(root), add(root, A).id);

    expect(readdirSync(none)).toEqual([]);
  });
});

const row = (content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry => ({
  ...createMemory(content),
  originProject: 'app',
  ...fields,
});
const mergeOf = (texts: readonly string[], of: readonly MemoryEntry[], fields: Partial<MemoryEntry> = {}) =>
  row(mergedText(mergedHeader(texts.length), texts), {
    source: 'consolidation',
    parents: of.map((source) => source.id),
    ...fields,
  });
const byId = (rows: readonly MemoryEntry[]) => new Map(rows.map((entry) => [entry.id, entry]));

/** What the rule answers when `gone` go: `live` holds the rows left in memories, merged ones too. */
function undo(gone: MemoryEntry[], live: MemoryEntry[], more: Partial<SourceRemoval> = {}) {
  const above = live.filter((entry) => entry.source === 'consolidation');
  return undoMerges({ gone, merged: above, live: byId(live), dormant: new Map(), ...more });
}

describe('undoMerges', () => {
  const [a, b, c] = [row(A), row(B), row(C)];

  it('leaves a merge alone while each of its texts has a source', () => {
    const twin = row(A);
    const whole = mergeOf([A, B], [a, twin, b]);
    const other = mergeOf([B, C], [b, c]);

    expect(undo([a], [twin, b, c, whole, other])).toEqual([]);
  });

  it.each([
    ['its own project', 'app', 1],
    ['another project', 'site', 0],
  ])('finds an equal of a source in %s that the merge does not name', (_where, originProject, count) => {
    const whole = mergeOf([A, B], [row(A), b]);

    expect(undo([row(A, { originProject })], [b, whole])).toHaveLength(count);
  });

  it('gives a live source back, and carries only the text of a missing one', () => {
    const whole = mergeOf([A, B, C], [a, b, c]);

    const [undone] = undo([a], [b, whole]);

    expect(undone!.freedIds).toEqual([b.id]);
    expect(undone!.successor).toMatchObject({ content: mergedText(mergedHeader(1), [C]), parents: [c.id] });
  });

  it('keeps a pinned merge pinned, with every text that is left', () => {
    const whole = mergeOf([A, B, C], [a, b, c], { pinned: true });

    const [undone] = undo([a], [b, c, whole]);

    expect(undone!.freedIds).toEqual([]);
    expect(undone!.successor).toMatchObject({
      content: mergedText(mergedHeader(2), [B, C]),
      parents: [b.id, c.id],
      pinned: true,
    });
  });

  it('drops a row that names the source but does not quote it', () => {
    const whole = mergeOf([], [a, b], { content: 'billing goes out on tuesday, signed' });

    expect(undo([a], [b, whole])).toEqual([{ row: whole, successor: null, freedIds: [b.id] }]);
  });

  it("keeps the whole text of the other source in an older release's two-row form", () => {
    const old = mergeOf([], [a, b], { content: `[Consolidated from 2 related memories]\n\n${B}` });

    expect(undo([a], [b, old])).toEqual([]);
    expect(undo([a], [old])).toEqual([]);
    expect(undo([b], [a, old])).toEqual([{ row: old, successor: null, freedIds: [a.id] }]);
  });

  it('reaches a merge of a merge, and keeps the text a reviewer gave it', () => {
    const first = mergeOf([A, B], [a, b], { scope: 'quarantine:private:unscoped' });
    const second = mergeOf([A, 'deploys need a signed tag'], [first]);

    const undone = undo([a], [b, first, second]);

    expect(undone.map((one) => [one.row.id, one.successor?.content ?? null])).toEqual([
      [first.id, null],
      [second.id, mergedText(mergedHeader(1), ['deploys need a signed tag'])],
    ]);
  });

  it('drops a merge of a merge that rewords the source', () => {
    const first = mergeOf([A, B], [a, b], { supersededBy: 'sem_x' });
    const second = mergeOf(['billing ships tuesday', B], [first]);

    expect(undo([a], [b, first, second]).map((one) => [one.row.id, one.successor])).toEqual([
      [first.id, null],
      [second.id, null],
    ]);
  });

  it('does not loop on merges that name each other', () => {
    const first = mergeOf([A, B], [a]);
    const second = mergeOf([A, C], [first]);
    first.parents.push(second.id);

    expect(() => undo([a], [first, second])).not.toThrow();
  });

  it('drops a tag only the removed source had, and keeps the tag that frames connector text', () => {
    const tagged = row(A, { tags: ['salary', 'team', 'untrusted-origin'] });
    const other = row(B, { tags: ['team'] });
    const whole = mergeOf([A, B, C], [tagged, other, c], { tags: ['salary', 'team', 'untrusted-origin'] });

    expect(undo([tagged], [other, whole])[0]!.successor!.tags).toEqual(['team', 'untrusted-origin']);
  });

  it('keeps the error tag while a source it cannot read may have set it', () => {
    const tagged = row(A, { tags: ['error', 'salary'] });
    const fields = { tags: ['error', 'salary'] };

    expect(undo([tagged], [mergeOf([A, B], [tagged, b], fields)])[0]!.successor!.tags).toEqual(['error']);
    expect(undo([tagged], [mergeOf([A, B], [tagged, b], fields)], { dormant: byId([b]) })[0]!.successor!.tags).toEqual(
      [],
    );
  });

  it('does not reach a merge when a merged row itself is forgotten', () => {
    const first = mergeOf([A, B], [a, b]);
    const second = mergeOf(['billing ships tuesday'], [first]);

    expect(undo([first], [a, b, second])).toEqual([]);
  });
});
