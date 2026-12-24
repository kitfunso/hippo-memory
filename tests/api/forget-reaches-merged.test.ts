// Sleep merges near-duplicates into one row: removing a source takes its text out of that row at once.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { forget, rawArchive, reject, sleepWholeStore } from '../../src/api/index.js';
import { conflictResolve } from '../../src/api/memories/conflicts.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { dormantForget } from '../../src/api/sleep/dormant.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { undoMerges, type SourceRemoval } from '../../src/base/records/merge-undo.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { handleCommentDeleted } from '../../src/surface/connectors/github/deletion.js';
import { handleMessageDeleted } from '../../src/surface/connectors/slack/deletion.js';
import { handleMessageChanged } from '../../src/surface/connectors/slack/edit.js';
import { messageRef } from '../../src/surface/connectors/slack/ref.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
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
  await conflictResolve(ctx, conflict!.id, { keepId: winner.id, ...choice });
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

  it('does not reach a merge when a merged row itself is forgotten', () => {
    const first = mergeOf([A, B], [a, b]);
    const second = mergeOf(['billing ships tuesday'], [first]);

    expect(undo([first], [a, b, second])).toEqual([]);
  });
});
