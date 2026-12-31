// Which notes a delete of a person takes, read off the list the look shows.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { forget, reject, unreject } from '../../src/api/index.js';
import { undoForget } from '../../src/api/memories/forget-person.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { requireGroup } from '../../src/base/ports/store.js';
import type { PersonQuery } from '../../src/base/ports/store/person.js';
import { rejectionDigest } from '../../src/base/records/rejection-digest.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { saveDecision } from '../../src/entry/testing.js';
import { readUndoFile } from '../../src/host/undo-file.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { plantRow } from '../_helpers/person-plants.js';
import { dump } from '../_helpers/person-store.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { writeEntry, objectsAt, sqliteStore, apiCtx, readEntry } = sessionPerTest();

const NAME = 'Anouk Verhaeghe';
const NAMED = `${NAME} likes the Cedar plan`;
const CLEAN = 'billing deploys run on tuesday';
const OTHER = 'the staging box restarts at night';

type Fields = Partial<MemoryEntry>;

function add(root: string, content: string, fields: Fields = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

function joined(root: string, sources: readonly MemoryEntry[], fields: Fields = {}): MemoryEntry {
  const texts = sources.map((row) => row.content);
  return add(root, mergedText(mergedHeader(texts.length), texts), {
    source: 'consolidation',
    confidence: 'observed',
    parents: sources.map((row) => row.id),
    ...fields,
  });
}

function fade(root: string, entry: MemoryEntry): void {
  const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
}

function find(root: string, query: Partial<PersonQuery> = {}) {
  const person = requireGroup(sqliteStore(root), 'person');
  return person.find('default', { names: [NAME], ids: [], ...query });
}

const sorted = (ids: readonly string[]) => [...ids].sort();
const idsOf = (...rows: readonly MemoryEntry[]) => sorted(rows.map((row) => row.id));
const goes = async (root: string, query: Partial<PersonQuery> = {}) => sorted((await find(root, query)).goes);

/** A decision and the note hippo wrote for it. */
async function decision(root: string, text: string) {
  const made = await saveDecision(objectsAt(root), DEFAULT_HALF_LIFE_DAYS, 'default', { decisionText: text });
  return { id: made.id, noteId: parseMemoryId(made.memoryId!) };
}

const backWith = (root: string, decisionId: number, noteId: string) =>
  onHandle(root, (db) => db.prepare('UPDATE decisions SET memory_id = ? WHERE id = ?').run(noteId, decisionId));

describe('which notes go', () => {
  it('the ids that the look lists: facts, imported copies, joined notes, summaries', async () => {
    const root = makeRoot('person-rows');
    const top = add(root, 'deploys, all of them', { tags: ['dag-summary'], dagLevel: 3, confidence: 'inferred' });
    const topic = add(root, 'deploys, in short', {
      tags: ['dag-summary'],
      dagLevel: 2,
      confidence: 'inferred',
      dagParentId: top.id,
    });
    const named = add(root, NAMED, { source: 'import:vault', confidence: 'observed', dagParentId: topic.id });
    const old = add(root, 'the earlier form of that note', {
      source: 'import:vault',
      confidence: 'observed',
      supersededBy: named.id,
    });
    const fact = add(root, 'the cedar plan is liked', { extractedFrom: named.id });
    const merge = joined(root, [named, add(root, CLEAN)]);
    const asleep = add(root, `ask ${NAME} about the invoice`);
    const asleepFact = add(root, 'the invoice needs a question', { extractedFrom: asleep.id });
    fade(root, asleep);
    fade(root, asleepFact);
    add(root, OTHER);

    const found = await find(root);
    expect(sorted(found.goes)).toEqual(idsOf(top, topic, named, old, fact, merge, asleep, asleepFact));
    expect(found.mergedIds).toEqual([merge.id]);
    expect(found.recorded).toEqual([]);
  });

  it('leaves another company, a personal note of another person and a clean note off the list', async () => {
    const root = makeRoot('person-rows-stay');
    const mine = add(root, NAMED);
    add(root, `${NAMED} too`, { tenantId: 'other-co' });
    add(root, `${NAME} told me in private`, { scope: 'personal:private:bram' });
    add(root, CLEAN);

    expect(await goes(root)).toEqual(idsOf(mine));
  });

  it.each([
    ['one', [NAMED, CLEAN]],
    ['all', [NAMED, `call ${NAME} on friday`]],
  ])(
    'a joined note with %s of its texts about the person is listed, also when its sources are gone',
    async (_, texts) => {
      const root = makeRoot('person-rows-joined');
      const merge = joined(
        root,
        texts.map((text) => createMemory(text)),
      );

      const found = await find(root);
      expect(found.goes).toEqual([merge.id]);
      expect(found.mergedIds).toEqual([merge.id]);
    },
  );

  it('a joined note after `hippo refine` that names the person goes whole', async () => {
    const root = makeRoot('person-rows-refined');
    const refined = add(root, `${NAME} runs billing deploys on tuesday`, { source: 'consolidation' });

    const found = await find(root);
    expect(found.goes).toEqual([refined.id]);
    expect(found.mergedIds).toEqual([]);
  });

  it('a joined note with the name only in a tag stays', async () => {
    const root = makeRoot('person-rows-tagged');
    joined(root, [createMemory(CLEAN), createMemory(OTHER)], { tags: [NAME] });

    expect(await goes(root)).toEqual([]);
  });

  it.each<[string, Fields]>([
    ['a tag', { tags: ['anouk-verhaeghe'] }],
    ['a reference', { artifactRef: 'mail://anouk.verhaeghe@example.com/1' }],
    ['a lead-in', { leadIn: `Did you ask ${NAME}?` }],
  ])('a note that only %s names goes', async (_, fields) => {
    const root = makeRoot('person-rows-label');
    const note = add(root, CLEAN, fields);
    fade(root, add(root, OTHER, fields));

    expect((await find(root)).goes).toContain(note.id);
    expect((await find(root)).goes).toHaveLength(2);
  });

  it('lists a generated summary over a removed note, and a pinned or edited one only if it names the person', async () => {
    const root = makeRoot('person-rows-summary');
    const summary = (content: string, fields: Fields) =>
      add(root, content, { tags: ['dag-summary'], dagLevel: 2, confidence: 'inferred', ...fields });
    const generated = summary('a generated summary', {});
    const pinned = summary('a pinned summary', { pinned: true });
    const edited = summary('an edited summary', { confidence: 'verified' });
    const pinnedNamed = summary(`what ${NAME} wants`, { pinned: true });
    const notes = [generated, pinned, edited].map((over, n) => add(root, `${NAMED} ${n}`, { dagParentId: over.id }));

    expect(await goes(root)).toEqual(idsOf(...notes, generated, pinnedNamed));
  });

  it('the note of a decision, a fact that backs a decision and a joined note that does stay', async () => {
    const root = makeRoot('person-rows-record');
    const record = await decision(root, `${NAME} signs off each release`);
    const other = await decision(root, 'two people approve each release');
    const third = await decision(root, 'releases wait for a signed tag');
    const named = add(root, NAMED);
    const fact = add(root, 'a release needs a sign off', { extractedFrom: named.id });
    const merge = joined(root, [named, add(root, CLEAN)]);
    backWith(root, other.id, fact.id);
    backWith(root, third.id, merge.id);

    const found = await find(root);
    expect(found.goes).toEqual([named.id]);
    expect(found.mergedIds).toEqual([]);
    expect(sorted(found.recorded)).toEqual(sorted([record.noteId, fact.id, merge.id]));
  });

  it('what only a note of a record led to stays with it, as the delete searches', async () => {
    const root = makeRoot('person-rows-record-edit');
    const record = await decision(root, 'two people approve each release');
    const named = add(root, NAMED);
    const fact = add(root, 'a release needs a sign off', { extractedFrom: named.id });
    const edit = add(root, 'a release needs two sign offs', { kind: 'distilled', confidence: 'verified' });
    add(root, fact.content, { ...fact, supersededBy: edit.id });
    backWith(root, record.id, fact.id);

    expect(await goes(root)).toEqual([named.id]);
  });
});

describe('--keep', () => {
  it('keeps a note that sleep joined with a right hit: the joined note is listed, the kept one is not', async () => {
    const root = makeRoot('person-rows-keep');
    const kept = add(root, `${NAME} the painter`);
    const right = add(root, NAMED);
    const merge = joined(root, [kept, right]);
    add(root, 'the painter has a studio', { extractedFrom: kept.id });

    const found = await find(root, { keep: [kept.id] });
    expect(sorted(found.goes).filter((id) => [kept.id, right.id, merge.id].includes(id))).toEqual(idsOf(right, merge));
    expect(found.mergedIds).toEqual([merge.id]);
  });

  it('keeps a joined note itself, though one of its sources goes', async () => {
    const root = makeRoot('person-rows-keep-joined');
    const tagged = add(root, OTHER, { tags: [NAME] });
    const merge = joined(root, [tagged, add(root, CLEAN)]);

    expect(await goes(root)).toEqual(idsOf(tagged, merge));
    expect(await goes(root, { keep: [merge.id] })).toEqual([tagged.id]);
  });

  it.each<[string, (root: string) => MemoryEntry]>([
    ['a note', (root) => add(root, NAMED)],
    [
      'a faded note',
      (root) => {
        const row = add(root, NAMED);
        fade(root, row);
        return row;
      },
    ],
    ['a joined note', (root) => joined(root, [createMemory(NAMED), createMemory(CLEAN)])],
  ])('refuses when %s that is kept has the same text as a note that goes, and names both', async (_, keeper) => {
    const root = makeRoot('person-rows-same-text');
    const gone = add(root, NAMED);
    const kept = keeper(root);

    await expect(find(root, { keep: [kept.id] })).rejects.toThrow(
      `${kept.id} holds the same text as ${gone.id}. Keep ${gone.id} too, or keep neither.`,
    );
  });

  it.each<[string, Fields, Fields]>([
    ['only a tag names the person', { tags: [NAME] }, {}],
    ['the lead-in differs', { leadIn: `Did you ask ${NAME}?` }, { leadIn: 'Did you ask the bank?' }],
  ])('does not refuse the same text when %s', async (_, goneFields, keptFields) => {
    const root = makeRoot('person-rows-same-words');
    const gone = add(root, CLEAN, goneFields);
    const kept = add(root, CLEAN, keptFields);

    expect(await goes(root, { keep: [kept.id] })).toEqual([gone.id]);
  });
});

describe('a note that goes in any case', () => {
  it('goes with its facts though nothing names the person, and a kept or recorded one does not', async () => {
    const root = makeRoot('person-rows-also');
    const record = await decision(root, 'two people approve each release');
    const copy = add(root, CLEAN);
    const fact = add(root, 'deploys are weekly', { extractedFrom: copy.id });
    const kept = add(root, OTHER);

    const alsoGo = [copy.id, kept.id, record.noteId, 'mem_nowhere'];
    const found = await find(root, { alsoGo, keep: [kept.id] });
    expect(sorted(found.goes)).toEqual(idsOf(copy, fact));
    expect(found.recorded).toEqual([record.noteId]);
  });
});

async function deletePerson(root: string) {
  const ctx = apiCtx(root);
  const path = join(root, 'undo', 'run', '1.json');
  await ctx.store.person.remove('default', { names: [NAME], ids: [] }, path, 'cli');
  return () => undoForget(ctx, readUndoFile(path));
}

describe('undo and later deletes', () => {
  it('refuses the whole text of a joined note after the delete', async () => {
    const root = makeRoot('person-joined-text');
    const note = joined(root, [add(root, NAMED), add(root, CLEAN)]);
    await deletePerson(root);
    expect(() => add(root, note.content)).toThrow(/reject/i);
  });

  it('takes back its own marks and rejections and returns the note once', async () => {
    const root = makeRoot('person-marks');
    await reject(apiCtx(root), { value: OTHER, reason: 'old' });
    const note = add(root, NAMED);
    const marks = () => dump(root, /^(forgotten|rejected)_values$/);
    const before = marks();
    const undo = await deletePerson(root);
    const during = marks();
    for (const table of ['forgotten_values', 'rejected_values']) {
      expect(during[table]!.length).toBeGreaterThan(before[table]!.length);
    }

    await undo();
    expect(marks()).toEqual(before);
    expect(loadAllEntries(root, 'default').map((row) => row.id)).toEqual([note.id]);
  });

  it.each([
    ['live', 'forget'],
    ['live', 'reject'],
    ['faded', 'forget'],
    ['faded', 'reject'],
  ])('leaves a %s note out after a later %s by id', async (state, verb) => {
    const root = makeRoot('person-later');
    const ctx = apiCtx(root);
    const rule = `Always ask ${NAME} before a release`;
    const note = add(root, rule);
    if (state === 'faded') fade(root, note);
    const other = add(root, NAMED);
    const undo = await deletePerson(root);
    // The same text can be saved again only after lifting its exact rejection.
    await unreject(ctx, rejectionDigest(rule));
    const again = add(root, rule);
    if (verb === 'forget') await forget(ctx, again.id);
    else await reject(ctx, { memoryId: parseMemoryId(again.id), reason: 'wrong' });

    const result = await undo();
    expect(result.barred).toEqual([note.id]);
    expect(result.notes).toBe(1);
    expect(result.missed).not.toHaveProperty(state === 'faded' ? 'dormant_memories' : 'memories');
    expect(await goes(root)).toEqual([other.id]);
    const audit = onHandle(root, (db) => db.prepare("SELECT metadata_json FROM audit_log WHERE op = 'undo'").get());
    expect(JSON.parse(String(audit?.metadata_json))).toMatchObject({ barred: 1 });
  });
});

it.each([
  ['a pin', 'pinned = 1'],
  ['a tag', `tags_json = '["billing"]'`],
  ['a link', "artifact_ref = 'docs/deploy.md'"],
  ['a newer note in its place', "superseded_by = 'mem_newer'"],
  ['a bad mark', 'outcome_negative = 1'],
])('an undo keeps the note that the delete wrote after somebody gave it %s', async (_, set) => {
  const root = makeRoot('person-touched');
  const note = joined(
    root,
    [NAMED, CLEAN, OTHER].map((text) => createMemory(text)),
  );
  const undo = await deletePerson(root);
  const [made, ...more] = loadAllEntries(root, 'default');
  expect([made!.id === note.id, more]).toEqual([false, []]);
  onHandle(root, (db) => db.prepare(`UPDATE memories SET ${set} WHERE id = ?`).run(made!.id));

  const result = await undo();

  const ids = loadAllEntries(root, 'default').map((row) => row.id);
  expect(ids).toEqual(expect.arrayContaining([made!.id, note.id]));
  expect([result.stayed, result.missed]).toEqual([[made!.id], {}]);
});

describe('which texts an undo checks', () => {
  it('brings a tagged note back after its tag was rejected, as a reject leaves such a note', async () => {
    const root = makeRoot('person-tag');
    const note = add(root, NAMED, { tags: ['billing'] });
    const other = add(root, CLEAN, { tags: ['billing'] });
    const undo = await deletePerson(root);
    await reject(apiCtx(root), { value: 'billing', reason: 'wrong' });
    expect(readEntry(root, other.id)).not.toBeNull();

    expect((await undo()).barred).toEqual([]);
    expect(readEntry(root, note.id)?.content).toBe(NAMED);
  });

  it('brings a record back when its text was rejected before the delete', async () => {
    const root = makeRoot('person-old-reject');
    const note = add(root, CLEAN);
    await reject(apiCtx(root), { value: NAME, reason: 'old' });
    onHandle(root, (db) => plantRow(db, 'customer_notes', { customer: NAME, memory_id: note.id }));
    const undo = await deletePerson(root);

    expect((await undo()).barredRecords).toEqual({});
    const customer = onHandle(root, (db) => db.prepare('SELECT customer FROM customer_notes').get()?.customer);
    expect(customer).toBe(NAME);
  });

  it('restores the named process step when only the unchanged step was forgotten later', async () => {
    const root = makeRoot('person-steps');
    const steps = JSON.stringify([NAMED, CLEAN]);
    onHandle(root, (db) => plantRow(db, 'processes', { steps }));
    const read = () => onHandle(root, (db) => db.prepare('SELECT steps FROM processes').get()?.steps);
    const undo = await deletePerson(root);
    expect(read()).toContain('[removed]');
    await forget(apiCtx(root), add(root, CLEAN).id);
    await undo();
    expect(read()).toBe(steps);
  });

  it('keeps the customer and the backing note cut when the customer name was rejected later', async () => {
    const root = makeRoot('person-customer');
    const note = add(root, NAMED);
    onHandle(root, (db) => plantRow(db, 'customer_notes', { customer: NAME, memory_id: note.id }));
    const undo = await deletePerson(root);
    await reject(apiCtx(root), { value: NAME, reason: 'wrong' });
    const result = await undo();
    const customer = onHandle(root, (db) => db.prepare('SELECT customer FROM customer_notes').get()?.customer);
    expect([customer, readEntry(root, note.id)?.content]).toEqual(['[removed]', '[removed] likes the Cedar plan']);
    expect(result.barred).toEqual([note.id]);
    expect(result.barredRecords).toEqual({ customer_notes: 1 });
  });

  it('keeps the archive row when the raw note was refused later', async () => {
    const root = makeRoot('person-archive');
    const raw = add(root, NAMED, { kind: 'raw' });
    const undo = await deletePerson(root);
    const archive = () => dump(root, /^raw_archive$/).raw_archive;
    const before = archive();
    expect(before).toHaveLength(1);
    await forget(apiCtx(root), add(root, 'likes the Cedar plan').id);
    const result = await undo();
    expect(archive()).toEqual(before);
    expect(readEntry(root, raw.id)).toBeFalsy();
    expect(result.barred).toEqual([raw.id]);
    expect(result.missed).toEqual({});
  });

  it.each([
    ['content', NAMED],
    ['tag', CLEAN],
  ])('ignores a mark older than the delete when the name is in the %s', async (_, text) => {
    const root = makeRoot('person-earlier');
    await forget(apiCtx(root), add(root, text).id);
    const note = add(root, text, { tags: [NAME] });
    const undo = await deletePerson(root);
    expect((await undo()).barred).toEqual([]);
    expect(readEntry(root, note.id)?.content).toBe(text);
  });

  it('checks the digest of a faded reply with a lead-in even without word marks', async () => {
    const root = makeRoot('person-digest');
    const fields = { leadIn: 'Have we finished the release?' };
    const note = add(root, 'Yes.', { ...fields, tags: [NAME] });
    fade(root, note);
    const undo = await deletePerson(root);
    const again = add(root, 'Yes.', fields);
    await reject(apiCtx(root), { memoryId: parseMemoryId(again.id), reason: 'wrong' });
    // A store upgraded from before word marks can hold the rejection alone.
    onHandle(root, (db) => db.exec('DELETE FROM forgotten_values'));
    expect((await undo()).barred).toEqual([note.id]);
    expect(await goes(root)).toEqual([]);
  });

  it('leaves a name cut from a decision note when its words were forgotten later', async () => {
    const root = makeRoot('person-rewritten');
    const { noteId } = await decision(root, NAMED);
    const undo = await deletePerson(root);
    const cut = readEntry(root, noteId)?.content;
    expect(cut).toContain('[removed]');
    await forget(apiCtx(root), add(root, 'likes the Cedar plan').id);
    expect((await undo()).barred).toEqual([noteId]);
    expect(readEntry(root, noteId)?.content).toBe(cut);
  });

  it.each(['forget', 'reject'])('leaves the name out of a decision after a %s of its cut note', async (verb) => {
    const root = makeRoot('person-cut-note');
    const { noteId } = await decision(root, `Ask ${NAME} before each release`);
    const undo = await deletePerson(root);
    if (verb === 'forget') await forget(apiCtx(root), noteId);
    else await reject(apiCtx(root), { memoryId: noteId, reason: 'wrong' });

    expect((await undo()).barred).toEqual([noteId]);
    const text = onHandle(root, (db) => db.prepare('SELECT decision_text FROM decisions').get()?.decision_text);
    expect(text).toBe('Ask [removed] before each release');
  });
});

describe('the look', () => {
  it('the look changes nothing: every row is the same after it builds the list', async () => {
    const root = makeRoot('person-rows-look');
    const named = add(root, NAMED);
    add(root, 'the cedar plan is liked', { extractedFrom: named.id });
    joined(root, [named, add(root, CLEAN)]);
    const rows = () =>
      onHandle(root, (db) =>
        ['memories', 'memories_fts', 'dormant_memories', 'audit_log'].map((table) =>
          db.prepare(`SELECT * FROM ${table}`).all(),
        ),
      );
    const before = rows();

    expect((await find(root)).goes).toHaveLength(3);
    expect(rows()).toEqual(before);
  });
});
