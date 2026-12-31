import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { memoryPin, storeRefinement, undoReplacement } from '../../src/api/index.js';
import { MERGE_SOURCE_HALF_LIFE_FACTOR } from '../../src/base/memory/merged-row.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeStore } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const QUEUE = [
  'the queue check for line one runs every monday morning',
  'the queue check for line one runs each monday morning',
  'the queue check for line one runs every monday at nine in the morning',
];
/** As the end of a chat saves a line. */
const CHAT = { source: 'capture', confidence: 'observed' } as const;
const LAMP = ['the birch lamp turns off at ten in the evening', 'the birch lamp turns off each evening at ten'];

let base: string;
let root: string;
beforeEach(() => {
  ({ base, root } = makeStore('undo-merge'));
});

const cli = (args: readonly string[]) =>
  runCliAs(args, { cwd: base, env: { ...process.env, HIPPO_HOME: join(base, 'no-global') } });
const undo = (id: string) => cli(['supersede', '--undo', id]);
const sleep = async () => void (await cli(['sleep', '--no-learn', '--no-share']));

function add(content: string, fields: Partial<MemoryEntry> = {}): string {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row.id;
}

const merged = () => loadAllEntries(root, 'default').filter((row) => row.source === 'consolidation');

/** Each note's own columns; strength is a figure of the last sleep, and an undo writes the stamp. */
const state = (except = '') =>
  onHandle(root, (db) =>
    db
      .prepare(
        `SELECT id, content, half_life_days, retrieval_count, last_retrieved, superseded_by, tags_json, confidence
         FROM memories WHERE id <> ? ORDER BY id`,
      )
      .all(except),
  );
const halfLives = (ids: readonly string[]) => ids.map((id) => readEntry(root, id)?.halfLifeDays);

it.each([false, true])(
  'restores mixed half-lives with review enabled = %s, leaving rehearsal alone',
  async (enabled) => {
    ({ base, root } = makeStore('undo-mixed', { config: { review: { enabled } } }));
    const ids = [add(QUEUE[0]!, { halfLifeDays: 90 }), add(QUEUE[1]!, { halfLifeDays: 7 })];
    const other = add('the cedar key hangs by the door');
    await sleep();
    const [joined] = merged();
    if (enabled) {
      const before = onHandle(root, (db) => auditRowsOn(db)).length;
      expect((await cli(['quarantine', 'approve', joined!.id])).status).toBe(0);
      const rows = onHandle(root, (db) => auditRowsOn(db)).slice(before);
      for (const id of ids) expect(rows).toContainEqual(expect.objectContaining({ op: 'remember', targetId: id }));
    }
    const rehearsed = halfLives([other]);
    const expected = halfLives(ids).map((days) =>
      Math.max(joined!.halfLifeDays, Math.ceil((days! + 1) / MERGE_SOURCE_HALF_LIFE_FACTOR)),
    );
    const done = await undo(joined!.id);
    expect(done).toMatchObject({ status: 0, stderr: '' });
    expect(done.stdout).toContain(`Took back the merge ${joined!.id}.`);
    expect(halfLives(ids)).toEqual(expected);
    expect(expected[0]).toBeGreaterThanOrEqual(90);
    expect(expected[1]).toBeGreaterThanOrEqual(7);
    expect(halfLives([other])).toEqual(rehearsed);
    expect(readEntry(root, joined!.id)).toBeNull();
    const log = onHandle(root, (db) => auditRowsOn(db));
    expect(log).toContainEqual(
      expect.objectContaining({
        op: 'forget',
        targetId: joined!.id,
        metadata: { reason: `undo: merged ${joined!.parents.join()}` },
      }),
    );
    expect(JSON.stringify(log)).not.toMatch(/queue|cedar/);
    expect((await undo(joined!.id)).stderr).toContain('Memory not found');
  },
);

it('takes one of two merges back and leaves the other', async () => {
  const queue = QUEUE.map((text) => add(text));
  const lamp = LAMP.map((text) => add(text));
  const before = halfLives(queue);
  await sleep();
  const after = halfLives(lamp);
  const joined = merged().find((row) => row.parents.includes(queue[0]!))!;
  expect((await undo(joined.id)).status).toBe(0);
  for (const [i, days] of halfLives(queue).entries()) expect(days).toBeGreaterThanOrEqual(before[i]!);
  expect(halfLives(lamp)).toEqual(after);
  expect(merged()).toHaveLength(1);
});

it('keeps what a later recall gave a source', async () => {
  const [first] = QUEUE.map((text) => add(text));
  const [before] = halfLives([first!]);
  await sleep();
  onHandle(root, (db) =>
    db
      .prepare(
        'UPDATE memories SET half_life_days = half_life_days + 2, retrieval_count = retrieval_count + 1 WHERE id = ?',
      )
      .run(first!),
  );
  const count = readEntry(root, first!)!.retrievalCount;
  expect((await undo(merged()[0]!.id)).status).toBe(0);
  expect(readEntry(root, first!)?.halfLifeDays).toBeGreaterThanOrEqual(before! + 2);
  expect(readEntry(root, first!)?.retrievalCount).toBe(count);
});

it('takes the replacement back when a later sleep only rehearsed the new note', async () => {
  const old = add('the cedar key hangs by the door');
  const { stdout } = await cli(['supersede', old, 'the cedar key hangs in the hall']);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  for (const text of QUEUE) add(text);
  await sleep();
  expect((await undo(newId)).stdout).toContain(`Took back the replacement of ${old} by ${newId}.`);
  expect(merged()).toHaveLength(1);
});

it('keeps a merge it restored, and the chat notes that sleep made it from', async () => {
  const sources = QUEUE.map((text) => add(text, CHAT));
  await sleep();
  const { id } = merged()[0]!;
  await cli(['supersede', id, QUEUE[0]!]);

  const done = await undo(id);

  expect(done.stdout).toContain(`Took back the replacement of ${id}`);
  expect(done.stdout).not.toMatch(new RegExp(sources.join('|')));
  expect(readEntry(root, id)?.supersededBy).toBeNull();
  expect(halfLives(sources)).not.toContain(undefined);
});

it('brings a merge of chat notes back over two undos, the last text being one of them', async () => {
  const sources = QUEUE.map((text) => add(text, CHAT));
  await sleep();
  const { id } = merged()[0]!;
  const next = /→ (\S+)/.exec((await cli(['supersede', id, 'the queue check is on mondays'])).stdout)![1]!;
  await cli(['supersede', next, QUEUE[0]!]);

  expect((await undo(next)).status).toBe(0);
  expect((await undo(id)).status).toBe(0);

  expect(readEntry(root, id)?.supersededBy).toBeNull();
  expect(halfLives(sources)).not.toContain(undefined);
});

it('leaves a chat note with the words of a merge it takes back', async () => {
  QUEUE.forEach((text) => add(text));
  await sleep();
  const joined = merged()[0]!;
  const said = add(joined.content, CHAT);
  expect((await undo(joined.id)).status).toBe(0);
  expect(readEntry(root, said)).not.toBeNull();
});

it('names the merge that stands in the way of a replacement', async () => {
  const old = add('the queue check is on fridays');
  const { stdout } = await cli(['supersede', old, QUEUE[0]!]);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  for (const text of QUEUE.slice(1)) add(text);
  await sleep();
  const [joined] = merged();
  const before = state();
  const refused = await undo(old);
  expect([refused.status, refused.stderr]).toEqual([
    1,
    expect.stringContaining(`run \`hippo supersede --undo ${joined!.id}\` first`),
  ]);
  expect(state()).toEqual(before);
  expect((await undo(joined!.id)).status).toBe(0);
  expect((await undo(newId)).status).toBe(0);
  expect(readEntry(root, old)?.supersededBy).toBeNull();
});

it('brings the sources that are left back when the same sleep dropped a duplicate', async () => {
  const old = add('the queue check is on fridays');
  const { stdout } = await cli(['supersede', old, QUEUE[0]!]);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  const twins = [add(QUEUE[1]!), add(QUEUE[1]!)];
  const before = halfLives([newId, ...twins]);
  await cli(['sleep', '--no-learn', '--no-share']);
  const joined = merged()[0]!;
  const dropped = twins.find((id) => readEntry(root, id) === null)!;
  const kept = twins.find((id) => id !== dropped)!;
  expect(joined.parents).toEqual(expect.arrayContaining([newId, dropped]));

  expect((await undo(old)).stderr).toContain(`run \`hippo supersede --undo ${joined.id}\` first`);
  const done = await undo(joined.id);
  expect(done.status).toBe(0);
  expect(readEntry(root, dropped)).toBeNull();
  for (const id of [newId, kept]) expect(readEntry(root, id)?.halfLifeDays).toBeGreaterThanOrEqual(before[0]!);
  expect((await undo(old)).status).toBe(0);
  expect(readEntry(root, old)?.supersededBy).toBeNull();
});

it('takes back a merge that a model reworded, since no person wrote those words', async () => {
  const sources = QUEUE.map((text) => add(text));
  await sleep();
  const joined = merged()[0]!;
  await storeRefinement(apiCtx(root), joined, 'line one has its queue check on monday mornings');
  expect((await undo(joined.id)).status).toBe(0);
  expect(halfLives(sources)).not.toContain(undefined);
});

it('has nothing to undo after forget removes the merge', async () => {
  QUEUE.forEach((text) => add(text));
  await sleep();
  const joined = merged()[0]!.id;
  expect((await cli(['forget', joined])).status).toBe(0);
  const before = state();
  expect((await undo(joined)).stderr).toContain(`Memory not found: ${joined}`);
  expect(state()).toEqual(before);
});

it.each(['pinned', 'unpinned', 'edited', 'merged', 'invalidated', 'replaced by a decision'])(
  'refuses a merge that was %s',
  async (action) => {
    QUEUE.forEach((text) => add(text));
    await sleep();
    const joined = merged()[0]!;
    let reason = 'pinned or edited';
    if (action === 'merged') {
      const next = add(joined.content, { source: 'consolidation', parents: [joined.id], confidence: 'inferred' });
      reason = `hippo supersede --undo ${next}`;
    } else if (action === 'edited') {
      writeEntry(root, { ...joined, content: 'a new summary', confidence: 'verified' });
    } else if (action === 'invalidated') {
      await cli(['invalidate', '--id', joined.id]);
    } else if (action === 'replaced by a decision') {
      await cli(['decide', 'the queue check runs on tuesday', '--supersedes', joined.id]);
    } else {
      await memoryPin(apiCtx(root), joined.id, true);
      if (action === 'unpinned') await memoryPin(apiCtx(root), joined.id, false);
    }
    const before = state();
    const refused = await undo(joined.id);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(reason);
    expect(state()).toEqual(before);
    if (action === 'merged') return;
    expect(refused.stderr).toContain(`run \`hippo forget ${joined.id}\``);
    expect((await cli(['forget', joined.id])).status).toBe(0);
    expect(halfLives(joined.parents)).not.toContain(undefined);
  },
);

it.each(['source', 'merge', 'later merge'])('hides another member’s %s and writes nothing', async (part) => {
  const [source] = QUEUE.map((text) => add(text));
  await sleep();
  const joined = merged()[0]!;
  const id =
    part === 'source'
      ? source!
      : part === 'merge'
        ? joined.id
        : add(joined.content, { source: 'consolidation', parents: [joined.id], confidence: 'inferred' });
  writeEntry(root, { ...readEntry(root, id)!, owner: 'birch' });
  const member = apiCtx(root, 'default', { subject: 'api_key:m1', role: 'member', localKey: true });
  const before = onHandle(root, (db) => auditRowsOn(db));
  await expect(undoReplacement(member, joined.id)).rejects.toMatchObject({
    status: 404,
    message: `memory not found: ${joined.id}`,
  });
  expect(onHandle(root, (db) => auditRowsOn(db))).toEqual(before);
});

const REVIEW = { config: { review: { enabled: true } } };

it.each([
  ['waits for review', (id: string) => `run \`hippo quarantine reject ${id}\``],
  ['was rejected in review', () => 'You need no undo'],
])('changes nothing for a merge that %s', async (why, next) => {
  ({ base, root } = makeStore('undo-held', REVIEW));
  QUEUE.forEach((text) => add(text));
  await sleep();
  const { id } = merged()[0]!;
  if (why.includes('rejected')) expect((await cli(['quarantine', 'reject', id])).status).toBe(0);
  const before = state();
  const refused = await undo(id);
  expect(refused).toMatchObject({ status: 1, stdout: '' });
  expect(refused.stderr).toContain(`${id} ${why}`);
  expect(refused.stderr).toContain(next(id));
  expect(state()).toEqual(before);
});

it('leaves the words of a reviewer who reworded a held merge', async () => {
  ({ base, root } = makeStore('undo-reworded', REVIEW));
  const old = add('the queue check is on fridays');
  const { stdout } = await cli(['supersede', old, QUEUE[0]!]);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  QUEUE.slice(1).forEach((text) => add(text));
  await sleep();
  const { id } = merged()[0]!;
  expect((await cli(['quarantine', 'edit', id, 'line one is checked on mondays'])).status).toBe(0);
  const before = state();
  const refused = await undo(newId);
  expect(refused.stderr).toContain(`${id}, and a reviewer put other words in its place.`);
  expect(refused.stderr).not.toContain('hippo');
  expect(state()).toEqual(before);
});

it.each(['held', 'rejected'])('takes a replacement back past a %s merge, which goes too', async (review) => {
  ({ base, root } = makeStore('undo-past-held', REVIEW));
  const old = add('the queue check is on fridays');
  const { stdout } = await cli(['supersede', old, QUEUE[0]!]);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  const others = QUEUE.slice(1).map((text) => add(text));
  await sleep();
  if (review === 'rejected') await cli(['quarantine', 'reject', merged()[0]!.id]);
  const before = halfLives(others);
  expect(merged()[0]!.parents).toContain(newId);
  expect(await undo(newId)).toMatchObject({ status: 0, stderr: '' });
  expect([readEntry(root, old)?.supersededBy, readEntry(root, newId), merged()]).toEqual([null, null, []]);
  expect(halfLives(others)).toEqual(before);
});

const fade = (id: string) =>
  batchWriteAndDeleteInFolder(root, [], [], {
    dormant: [
      {
        entry: readEntry(root, id)!,
        strength: 0.01,
        reason: 'decay' as const,
        dormantAt: FIXED_NOW.toISOString(),
      },
    ],
  });

it('asks to restore a dormant source first', async () => {
  const [source] = QUEUE.map((text) => add(text));
  await sleep();
  const joined = merged()[0]!.id;
  fade(source!);
  const before = state();
  expect((await undo(joined)).stderr).toContain(`hippo dormant restore ${source}`);
  expect(state()).toEqual(before);
});

/** What the clean-up leaves of a source that faded 180 days ago: no row at all. */
const purge = (ids: readonly string[]) =>
  onHandle(root, (db) => ids.forEach((id) => db.prepare('DELETE FROM memories WHERE id = ?').run(id)));

it.each([3, 1])('keeps a merge when %s of its sources are gone for good', async (gone) => {
  const ids = QUEUE.map((text) => add(text));
  await sleep();
  const { id } = merged()[0]!;
  purge(ids.slice(0, gone));
  const before = state();
  const refused = await undo(id);
  expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining('may be the only copy')]);
  expect(state()).toEqual(before);
});

it('takes a replacement back after an approved merge of the new note was undone', async () => {
  ({ base, root } = makeStore('undo-approved', REVIEW));
  const old = add('the queue check is on fridays');
  const { stdout } = await cli(['supersede', old, QUEUE[0]!]);
  const newId = /→ (\S+)/.exec(stdout)![1]!;
  QUEUE.slice(1).forEach((text) => add(text));
  await sleep();
  const { id } = merged()[0]!;
  expect((await cli(['quarantine', 'approve', id])).status).toBe(0);
  expect((await undo(id)).status).toBe(0);
  expect(await undo(newId)).toMatchObject({ status: 0, stderr: '' });
});
