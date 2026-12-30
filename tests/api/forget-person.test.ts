// One store forgets a person and takes it back, read off the rows of a real hippo.db.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { remember, retrieve, sleepWholeStore } from '../../src/api/index.js';
import { findPerson, forgetPerson, undoForget } from '../../src/api/memories/forget-person.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { PersonQuery } from '../../src/base/ports/store/person.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { listTableNames, tableColumns } from '../../src/db/tables.js';
import { upsertVectors } from '../../src/db/vector-store.js';
import { DECISION } from '../../src/domain/objects/decisions.js';
import { closeObject } from '../../src/domain/objects/lifecycle.js';
import { saveDecision } from '../../src/entry/testing.js';
import { readUndoFile } from '../../src/host/undo-file.js';
import { insertEntityRow, insertRelationRow } from '../../src/store/sqlite/graph/graph-writes.js';
import { createApiKey, validateApiKey } from '../../src/store/sqlite/keys/auth.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { plantInEveryColumn, plantRow } from '../_helpers/person-plants.js';
import { beforeLock, dump, secondConnection, writeEntryElsewhere } from '../_helpers/person-store.js';
import { batchWriteAndDeleteInFolder } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';
import { waitFor } from '../_helpers/wait-for.js';

const { apiCtx, writeEntry, readEntry, objectsAt } = sessionPerTest();

const NAME = 'Anouk Verhaeghe';
const NAMED = `${NAME} likes the Cedar plan`;
const CLEAN = 'billing deploys run on tuesday';
const OTHER = 'the staging box restarts at night';

type Fields = Partial<MemoryEntry>;
type Asked = Partial<PersonQuery> & { readonly tenant?: string };

function add(root: string, content: string, fields: Fields = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

function joined(root: string, sources: readonly MemoryEntry[], fields: Fields = {}): MemoryEntry {
  const texts = sources.map((row) => row.content);
  const parents = sources.map((row) => row.id);
  const text = mergedText(mergedHeader(texts.length), texts);
  return add(root, text, { source: 'consolidation', confidence: 'observed', parents, ...fields });
}

function fade(root: string, entry: MemoryEntry): void {
  const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
}

const summary = (root: string, content: string, fields: Fields = {}) =>
  add(root, content, { tags: ['dag-summary'], dagLevel: 2, confidence: 'inferred', ...fields });

/** A decision with its note, and a graph node that carries its text. */
async function decision(root: string, text: string) {
  const made = await saveDecision(objectsAt(root), DEFAULT_HALF_LIFE_DAYS, 'default', { decisionText: text });
  const noteId = parseMemoryId(made.memoryId!);
  const node = (name: string) =>
    onHandle(root, (db) =>
      insertEntityRow(db, 'default', {
        entityType: 'decision',
        name,
        memoryId: noteId,
        sourceObject: { type: 'decision', id: made.id },
      }),
    );
  return { id: made.id, noteId, node };
}

const ctxOf = (root: string, tenant = 'default') => apiCtx(root, tenant);

const undoPathOf = (root: string, n = 1) => join(root, 'undo', 'run', `${n}.json`);

async function forget(root: string, { tenant, ...asked }: Asked = {}, n = 1) {
  const importSpool = () => Promise.resolve(0);
  const query = { names: [NAME], ids: [], ...asked };
  return forgetPerson(ctxOf(root, tenant), query, { undoPath: undoPathOf(root, n), importSpool });
}

const undo = (root: string, n = 1) => undoForget(apiCtx(root), readUndoFile(undoPathOf(root, n)));

const run = (root: string, sql: string, ...values: (string | number | null)[]) =>
  onHandle(root, (db) => db.prepare(sql).run(...values));
// SAFETY: every caller names TEXT or INTEGER columns.
const all = (root: string, sql: string, ...values: (string | number)[]) =>
  onHandle(root, (db) => db.prepare(sql).all(...values)) as Record<string, string | number | null>[];
const plant = (root: string, table: string, cells: Parameters<typeof plantRow>[2]) =>
  onHandle(root, (db) => plantRow(db, table, cells));
const ids = (root: string, table = 'memories') => all(root, `SELECT id FROM ${table}`).map((row) => String(row.id));

async function found(root: string, query: string): Promise<string[]> {
  return (await retrieve(apiCtx(root), { query })).results.map((row) => row.id);
}

describe('remove', () => {
  it('after the delete the name stands only in the columns that the reply names', async () => {
    const root = makeRoot('forget-person-everywhere');
    onHandle(root, (db) => plantInEveryColumn(db, NAME));

    const { left } = await forget(root);

    expect(left!.goes).toEqual([]);
    expect(left!.hits.filter((hit) => hit.action !== 'stays')).toEqual([]);
    const reported = new Set(left!.hits.map((hit) => hit.table));
    const still = Object.entries(dump(root, /^(?!memories_(fts|trigram)_)/)).filter(([, rows]) =>
      rows.some((row) => /anouk|verhaeghe/i.test(row)),
    );
    expect(still.map(([table]) => table).filter((table) => !reported.has(table))).toEqual([]);
  });

  it('the ids that the look lists are the ids that the delete removes', async () => {
    const root = makeRoot('forget-person-ids');
    const top = summary(root, 'deploys, all of them', { dagLevel: 3 });
    const topic = summary(root, 'deploys, in short', { dagParentId: top.id });
    const named = add(root, NAMED, { source: 'import:vault', confidence: 'observed', dagParentId: topic.id });
    add(root, 'the earlier form of that note', {
      source: 'import:vault',
      confidence: 'observed',
      supersededBy: named.id,
    });
    add(root, 'the cedar plan is liked', { extractedFrom: named.id });
    joined(root, [named, add(root, CLEAN)]);
    const asleep = add(root, `ask ${NAME} about the invoice`);
    fade(root, asleep);
    add(root, OTHER);
    const look = await findPerson(apiCtx(root), { names: [NAME], ids: [] });
    const before = [...ids(root), ...ids(root, 'dormant_memories')];

    const { removedIds } = await forget(root);

    expect(look.goes).toHaveLength(7);
    expect([...removedIds].sort()).toEqual([...look.goes].sort());
    const now = new Set([...ids(root), ...ids(root, 'dormant_memories')]);
    expect(before.filter((id) => !now.has(id)).sort()).toEqual([...look.goes].sort());
  });

  it('a decision, a policy and a customer note stay, and recall still finds the decision', async () => {
    const root = makeRoot('forget-person-records');
    const { noteId } = await decision(root, `${NAME} signs off each cedar release`);
    plant(root, 'policies', { policy_name: `Mail to ${NAME}` });
    plant(root, 'customer_notes', { customer: NAME, note: 'prefers mail' });

    const { changed } = await forget(root);

    expect(changed).toMatchObject({ decisions: 1, policies: 1, customer_notes: 1 });
    expect(all(root, 'SELECT decision_text AS t FROM decisions')).toEqual([
      { t: '[removed] signs off each cedar release' },
    ]);
    expect(all(root, 'SELECT customer AS c, note AS n FROM customer_notes')).toEqual([
      { c: '[removed]', n: 'prefers mail' },
    ]);
    expect(await found(root, 'signs off cedar release')).toContain(noteId);
  });

  it('the note of a decision, a fact that backs a decision and their links stay', async () => {
    const root = makeRoot('forget-person-links');
    const own = await decision(root, `${NAME} signs off each release`);
    const other = await decision(root, 'two people approve each release');
    const named = add(root, NAMED);
    const fact = add(root, 'a release needs a sign off', { extractedFrom: named.id });
    run(root, 'UPDATE decisions SET memory_id = ? WHERE id = ?', fact.id, other.id);
    const links = () => all(root, 'SELECT id, memory_id FROM decisions ORDER BY id');
    const before = links();

    await forget(root);

    expect(links()).toEqual(before);
    expect(ids(root)).toEqual(expect.arrayContaining([own.noteId, fact.id]));
    expect(ids(root)).not.toContain(named.id);
    expect(readEntry(root, own.noteId)!.content).not.toMatch(/anouk/i);
  });

  it('a note that loses the name in its lead-in alone loses the hash of its old text', async () => {
    const root = makeRoot('forget-person-hash');
    const { noteId } = await decision(root, 'two people approve each release');
    run(root, "UPDATE memories SET lead_in = ?, duplicate_hash = 'old' WHERE id = ?", `Who asked? ${NAME}`, noteId);

    await forget(root);

    const [row] = all(root, 'SELECT lead_in, duplicate_hash FROM memories');
    expect(row).toEqual({ lead_in: 'Who asked? [removed]', duplicate_hash: null });
  });

  it('a store with a decision that lost its note earlier: the delete runs', async () => {
    const root = makeRoot('forget-person-lost-note');
    const { id } = await decision(root, 'two people approve each release');
    run(root, 'UPDATE decisions SET memory_id = NULL WHERE id = ?', id);
    const named = add(root, NAMED);

    expect((await forget(root)).removedIds).toEqual([named.id]);
  });

  it.each([true, false])(
    'a joined note with one text about the person keeps its other texts (sources there: %s)',
    async (there) => {
      const root = makeRoot('forget-person-joined');
      const make = (text: string) => (there ? add(root, text) : createMemory(text));
      joined(root, [make(NAMED), make(CLEAN), make(OTHER)]);

      await forget(root);

      const texts = all(root, 'SELECT content FROM memories').map((row) => String(row.content));
      expect(texts.join()).not.toMatch(/anouk/i);
      expect(texts.join()).toContain(CLEAN);
      expect(texts.join()).toContain(OTHER);
    },
  );

  it('a joined note after `hippo refine` that names the person goes whole; one with the name only in a tag loses the tag', async () => {
    const root = makeRoot('forget-person-refined');
    const refined = add(root, `${NAME} runs billing deploys`, { source: 'consolidation' });
    const tagged = joined(root, [createMemory(CLEAN), createMemory(OTHER)], { tags: [NAME, 'ops'] });

    expect((await forget(root)).removedIds).toEqual([refined.id]);
    expect(readEntry(root, tagged.id)!.tags).toEqual(['[removed]', 'ops']);
    expect(readEntry(root, tagged.id)!.content).toBe(tagged.content);
  });

  it('a split-off note has no tag and no reference with the name', async () => {
    const root = makeRoot('forget-person-split');
    const fields = { pinned: true, tags: [NAME, 'ops'], artifactRef: `mail://${NAME}/1` };
    joined(root, [createMemory(NAMED), createMemory(CLEAN), createMemory(OTHER)], fields);

    await forget(root);

    const rows = all(root, 'SELECT content, tags_json, artifact_ref FROM memories');
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).toContain(CLEAN);
    expect(JSON.stringify(rows)).not.toMatch(/anouk/i);
  });

  it.each<[string, Fields]>([
    ['a tag', { tags: ['anouk-verhaeghe'] }],
    ['a reference', { artifactRef: 'mail://anouk.verhaeghe@example.com/1' }],
  ])('a note that only %s names goes, and its text can be saved again', async (_, fields) => {
    const root = makeRoot('forget-person-label');
    const note = add(root, CLEAN, fields);

    expect((await forget(root)).removedIds).toEqual([note.id]);
    await remember(apiCtx(root), { content: CLEAN });
    expect(ids(root)).toHaveLength(1);
  });

  it.each<[string, Fields, boolean]>([
    ['a note', {}, false],
    ['a Slack message', { kind: 'raw', source: 'slack:C1/1.2' }, false],
    ['a faded note', {}, true],
  ])('a text with the name is refused again under any lead-in: %s', async (_, fields, faded) => {
    const root = makeRoot('forget-person-refused');
    const note = add(root, NAMED, fields);
    if (faded) fade(root, note);

    await forget(root);

    await expect(remember(apiCtx(root), { content: NAMED })).rejects.toThrow(/reject/i);
    expect(() => add(root, NAMED, { leadIn: 'What does Cedar need?' })).toThrow(/reject/i);
  });

  it('the whole text of a joined note is refused again', async () => {
    const root = makeRoot('forget-person-joined-text');
    const note = joined(root, [add(root, NAMED), add(root, CLEAN)]);

    await forget(root);

    await expect(remember(apiCtx(root), { content: note.content })).rejects.toThrow(/reject/i);
  });

  it('"Yes." to a question about the person goes; a later "Yes." to another question is saved', async () => {
    const root = makeRoot('forget-person-yes');
    const yes = add(root, 'Yes.', { leadIn: `Does ${NAME} run the billing desk?` });

    expect((await forget(root)).removedIds).toEqual([yes.id]);
    expect(() => add(root, 'Yes.', { leadIn: `Does ${NAME} run the billing desk?` })).toThrow(/reject/i);
    const later = add(root, 'Yes.', { leadIn: 'Is the staging box up?' });
    expect(ids(root)).toEqual([later.id]);
  });

  it('a generated summary above a removed note goes in the same step; a pinned summary without the name stays', async () => {
    const root = makeRoot('forget-person-summaries');
    const generated = summary(root, 'deploys, in short');
    const pinned = summary(root, 'desks, in short', { pinned: true });
    add(root, NAMED, { dagParentId: generated.id });
    add(root, `${NAMED} too`, { dagParentId: pinned.id });
    const free = add(root, CLEAN, { dagParentId: generated.id });
    const named = summary(root, `${NAME} and the deploys`);
    for (const up of [generated, named]) fade(root, add(root, `${OTHER} ${up.id}`, { dagParentId: up.id }));

    await forget(root);

    expect(ids(root).sort()).toEqual([pinned.id, free.id].sort());
    expect(readEntry(root, free.id)!.dagParentId).toBeNull();
    const links = "SELECT json_extract(entry_json, '$.dag_parent_id') AS up FROM dormant_memories";
    expect(all(root, links)).toEqual([{ up: null }, { up: null }]);
    expect(readUndoFile(undoPathOf(root)).changes).toContainEqual(
      expect.objectContaining({ gone: expect.objectContaining({ id: generated.id }) }),
    );
  });

  it('--keep keeps a note that sleep joined with a right hit: the joined note goes, the kept one is live again', async () => {
    const root = makeRoot('forget-person-keep');
    const kept = add(root, `${NAME} the painter`);
    const merge = joined(root, [kept, add(root, NAMED)]);
    run(root, 'UPDATE memories SET superseded_by = ? WHERE id = ?', merge.id, kept.id);

    await forget(root, { keep: [kept.id] });

    expect(ids(root)).toEqual([kept.id]);
    expect(readEntry(root, kept.id)).toMatchObject({ content: kept.content, supersededBy: null });
    await sleepWholeStore(apiCtx(root), { noShare: true });
    expect(ids(root)).toEqual([kept.id]);
  });

  it('a kept note that has the same text as a row that goes stops the command, names both ids and changes nothing', async () => {
    const root = makeRoot('forget-person-same-text');
    const gone = add(root, NAMED);
    const kept = add(root, NAMED);
    const before = dump(root, /./);

    await expect(forget(root, { keep: [kept.id] })).rejects.toThrow(`Keep ${gone.id} too, or keep neither.`);
    expect(dump(root, /./)).toEqual(before);
    expect(existsSync(undoPathOf(root))).toBe(false);
  });

  it.each([1, 99])(
    'a note that a second connection writes between the search and the lock goes too, at the latest at the fourth lock (%i writes)',
    async (writes) => {
      const root = makeRoot('forget-person-between');
      add(root, NAMED);
      const late: string[] = [];
      const write = () => {
        // Locks after the delete are no part of it.
        if (existsSync(undoPathOf(root)) || late.length === writes) return;
        const row = createMemory(`${NAMED} ${late.length}`);
        late.push(row.id);
        writeEntryElsewhere(root, row);
      };
      beforeLock(root, write, writes);

      const { removedIds } = await forget(root);

      expect(late).toHaveLength(Math.min(writes, 4));
      expect(removedIds).toEqual(expect.arrayContaining(late));
      expect(ids(root)).toEqual([]);
    },
  );

  it('a joined note whose texts all name the person goes, and its kept source has its life back', async () => {
    const root = makeRoot('forget-person-all-named');
    const kept = add(root, `${NAME} the painter`, { dagParentId: null });
    const merge = joined(root, [kept, createMemory(NAMED)]);
    run(root, 'UPDATE memories SET superseded_by = ? WHERE id = ?', merge.id, kept.id);

    expect((await forget(root, { keep: [kept.id] })).removedIds).toEqual([merge.id]);
    expect(readEntry(root, kept.id)!.supersededBy).toBeNull();
  });

  it('the JSON of each changed column still parses; a masked GitHub payload has no signature', async () => {
    const root = makeRoot('forget-person-json');
    const quoted = JSON.stringify({ [NAME]: `"${NAME}"\\ said\nyes`, n: 12345678901234567890n.toString() });
    plant(root, 'github_dlq', { raw_payload: quoted, error: 'bad', signature: 'sha256=1' });
    plant(root, 'github_dlq', { raw_payload: '{"sender":"bram"}', error: 'bad', signature: 'sha256=1' });
    plant(root, 'slack_dlq', { tenant_id: '__unroutable__', raw_payload: quoted, signature: 'v0=1' });
    plant(root, 'session_events', { metadata_json: quoted });

    await forget(root);

    const masked = { '[removed]': '"[removed]"\\ said\nyes', n: '12345678901234567890' };
    const rows = all(root, 'SELECT raw_payload AS p, signature AS s, error AS e FROM github_dlq ORDER BY id');
    expect(JSON.parse(String(rows[0]!.p))).toEqual(masked);
    expect(rows[0]).toMatchObject({ s: null, e: expect.stringContaining('replay needs --force') });
    expect(rows[1]).toEqual({ p: '{"sender":"bram"}', s: 'sha256=1', e: 'bad' });
    const [slack] = all(root, 'SELECT raw_payload AS p, signature AS s FROM slack_dlq');
    expect([JSON.parse(String(slack!.p)), slack!.s]).toEqual([masked, null]);
    const [event] = all(root, 'SELECT metadata_json AS m FROM session_events');
    expect(JSON.parse(String(event!.m))).toEqual(masked);
  });

  it('a personal note of another person and its record are counted and stay; no scope in any table changes', async () => {
    const root = makeRoot('forget-person-personal');
    const theirs = 'personal:private:bram';
    const note = add(root, `${NAME} told me in private`, { scope: theirs });
    plant(root, 'decisions', { memory_id: note.id, decision_text: `ask ${NAME}` });
    const own = await decision(root, `${NAME} signs off`);
    run(root, "UPDATE memories SET scope = 'team:cedar' WHERE id = ?", own.noteId);
    const faded = add(root, CLEAN, { scope: `team:${NAME}`, owner: 'user:anouk' });
    fade(root, faded);
    for (const table of ['cards', 'working_memory', 'session_events', 'memory_quarantine']) {
      plant(root, table, { [table === 'memory_quarantine' ? 'original_scope' : 'scope']: `team:${NAME}` });
    }
    const scopes = () => [
      ...all(root, "SELECT id, json_extract(entry_json, '$.scope') AS scope FROM dormant_memories"),
      ...onHandle(root, (db) =>
        listTableNames(db).flatMap((table) =>
          [...tableColumns(db, table)]
            .filter((column) => column.endsWith('scope'))
            .map((column) => [table, column, db.prepare(`SELECT ${column} FROM "${table}"`).all()]),
        ),
      ),
    ];
    const before = scopes();

    const { left } = await forget(root, { ids: ['user:anouk'] });

    expect(left!.personal).toBe(1);
    expect(readEntry(root, note.id)!.content).toBe(note.content);
    expect(all(root, 'SELECT decision_text AS t FROM decisions ORDER BY id')).toEqual([
      { t: `ask ${NAME}` },
      { t: '[removed] signs off' },
    ]);
    expect(scopes()).toEqual(before);
    expect(all(root, "SELECT json_extract(entry_json, '$.owner') AS o FROM dormant_memories")).toEqual([{ o: null }]);
  });

  it('team notes of a given id stay without the id, its key is refused, its sessions stay closed and a comment gets `removed`', async () => {
    const root = makeRoot('forget-person-ids');
    const team = add(root, CLEAN, { owner: 'user:anouk', source: 'user:anouk' });
    const bare = add(root, OTHER, { owner: 'anouk' });
    const key = onHandle(root, (db) => createApiKey(db, { tenantId: 'default', ownerSubject: 'user:anouk' }));
    plant(root, 'session_owners', { owner_subject: 'user:anouk' });
    plant(root, 'cards', { id: 'c1' });
    plant(root, 'card_comments', { card_id: 'c1', author: 'anouk' });
    const ask = { kind: 'text', status: 'answered', answer: 'yes', answered_by: 'user:anouk' };
    plant(root, 'agent_asks', { ...ask, answered_at: 't' });

    const { keys } = await forget(root, { ids: ['user:anouk'] });

    expect(keys).toBe(1);
    expect(readEntry(root, team.id)).toMatchObject({ content: CLEAN, owner: null, source: 'removed' });
    expect(readEntry(root, bare.id)!.owner).toBeNull();
    expect(onHandle(root, (db) => validateApiKey(db, key.plaintext)).valid).toBe(false);
    expect(all(root, 'SELECT owner_subject AS o FROM session_owners')).toEqual([{ o: 'removed' }]);
    expect(all(root, 'SELECT author AS a FROM card_comments')).toEqual([{ a: 'removed' }]);
    expect(all(root, 'SELECT answered_by AS a FROM agent_asks')).toEqual([{ a: 'removed' }]);
  });

  it('a text whose first line is a given id loses only the name, and its mirror is due', async () => {
    const root = makeRoot('forget-person-first-line');
    const text = 'anouk\nThe long reasoning about the cedar plan stays';
    await decision(root, text);
    plant(root, 'customer_notes', { tenant_id: 'default', customer: 'anouk\nprefers mail' });

    await forget(root, { names: [NAME, 'anouk'], ids: ['user:anouk'] });

    const cut = text.replace('anouk', '[removed]');
    expect(all(root, 'SELECT decision_text AS t FROM decisions')).toEqual([{ t: cut }]);
    expect(all(root, 'SELECT content AS t FROM memories')).toEqual([{ t: cut }]);
    expect(all(root, 'SELECT customer AS t FROM customer_notes')).toEqual([{ t: '[removed]\nprefers mail' }]);
    // A stop before the text files leaves the mirror to a later command.
    expect(all(root, "SELECT key FROM meta WHERE key LIKE 'mirror_due:%'")).toHaveLength(1);
  });

  it('a name in the folder of a note: the note stays with its folder tag, live and faded, and gives no hint', async () => {
    const root = makeRoot('forget-person-folder-tag');
    const tags = ['path:anouk-verhaeghe', 'path:shop'];
    add(root, CLEAN, { tags });
    const lone = add(root, OTHER, { tags: ['path:anouk'] });
    fade(root, add(root, 'the badge is lost', { tags, owner: 'user:anouk' }));
    fade(root, add(root, 'the gate is shut', { tags: ['path:anouk'] }));
    const own = await decision(root, `${NAME} signs off`);
    run(root, 'UPDATE memories SET tags_json = ? WHERE id = ?', JSON.stringify([...tags, NAME]), own.noteId);

    const look = await findPerson(ctxOf(root), { names: [NAME], ids: [] });
    expect([look.goes, look.oneWord]).toEqual([[], 0]);
    await forget(root, { ids: ['user:anouk'] });

    expect(readEntry(root, lone.id)!.tags).toEqual(['path:anouk']);
    expect(readEntry(root, own.noteId)!.tags).toEqual([...tags, '[removed]']);
    expect(ids(root)).toHaveLength(3);
    const faded = "SELECT json_extract(entry_json, '$.tags') AS t FROM dormant_memories WHERE content LIKE '%badge%'";
    expect(all(root, faded)).toEqual([{ t: JSON.stringify(tags) }]);
  });

  it('a note that lost only its owner keeps its vector, and the undo file does not hold its text', async () => {
    const root = makeRoot('forget-person-owner-only');
    const note = add(root, CLEAN, { owner: 'user:anouk' });
    onHandle(root, (db) => upsertVectors(db, [[note.id, [1, 2, 3]]], 'made-up-model'));

    await forget(root, { ids: ['user:anouk'] });

    expect(all(root, 'SELECT memory_id AS id FROM memory_vectors')).toEqual([{ id: note.id }]);
    expect(readFileSync(undoPathOf(root), 'utf8')).not.toContain(CLEAN);
  });

  it('two delivery_events whose artifact_ref would become equal: both stay', async () => {
    const root = makeRoot('forget-person-deliveries');
    const event = (n: number, ref: string) =>
      plant(root, 'delivery_events', { session_id: 's', turn_seq: n, artifact_ref: ref });
    event(1, NAME);
    event(2, 'anouk-verhaeghe');

    await forget(root);

    const refs = all(root, 'SELECT artifact_ref AS r FROM delivery_events').map((row) => String(row.r));
    expect(refs).toHaveLength(2);
    expect(new Set(refs).size).toBe(2);
    expect(refs.join()).not.toMatch(/anouk/i);
  });

  it('the audit log has one new row of the command with counts; no new row holds the name; its old rows are the same', async () => {
    const root = makeRoot('forget-person-log');
    await decision(root, `${NAME} signs off`);
    const raw = add(root, NAMED, { kind: 'raw' });
    plant(root, 'audit_log', { actor: NAME });
    const log = () => all(root, 'SELECT * FROM audit_log ORDER BY id');
    const before = log();

    await forget(root);

    const after = log();
    expect(after.slice(0, before.length)).toEqual(before);
    const added = after.slice(before.length);
    expect(JSON.stringify(added)).not.toMatch(/anouk/i);
    const own = added.filter((row) => row.op === 'forget_person');
    expect(own).toHaveLength(1);
    expect(JSON.parse(String(own[0]!.metadata_json))).toEqual({ notes: 1, records: 1, keys: 0, removedIds: [raw.id] });
  });

  it('the undo file cannot be written: nothing is deleted', async () => {
    const root = makeRoot('forget-person-no-undo');
    add(root, NAMED);
    await decision(root, `${NAME} signs off`);
    await forget(root, { names: ['Alder Birch'] });
    const before = dump(root, /./);
    // The path is taken, and an undo file is never written over.
    add(root, 'Cedar Alder is new here');
    await forget(root, { names: ['Cedar Alder'] });

    await expect(forget(root)).rejects.toThrow('never written over');

    expect(dump(root)).toEqual(expect.objectContaining({ decisions: before.decisions }));
    expect(ids(root)).toHaveLength(2);
  });

  it('a graph node of a decision keeps its id and its relations and loses the name, also when the decision is closed', async () => {
    const root = makeRoot('forget-person-graph');
    const { id, noteId, node } = await decision(root, 'two people approve each release');
    const from = node(`${NAME} approves`).id;
    const to = node('release owners').id;
    onHandle(root, (db) =>
      insertRelationRow(db, 'default', { fromEntityId: from, toEntityId: to, relType: 'references', memoryId: noteId }),
    );
    // An older hippo closed a decision and left its nodes.
    run(root, "UPDATE decisions SET status = 'closed' WHERE id = ?", id);
    const relations = dump(root).relations;

    await forget(root);

    expect(all(root, 'SELECT id, name FROM entities ORDER BY id')).toEqual([
      { id: from, name: '[removed] approves' },
      { id: to, name: 'release owners' },
    ]);
    expect(dump(root).relations).toEqual(relations);
  });

  it('a store with nothing to change gets no undo file, no log row and no other write', async () => {
    const root = makeRoot('forget-person-nothing');
    add(root, CLEAN);
    add(root, `${NAME} the painter`, { scope: 'personal:private:bram' });
    const before = dump(root, /./);

    const { removedIds, changed, rewritten } = await forget(root);

    expect([removedIds, changed, rewritten]).toEqual([[], {}, true]);
    expect(dump(root, /./)).toEqual(before);
    expect(existsSync(join(root, 'undo'))).toBe(false);
  });

  it('the database file and its WAL hold no byte of the name after the clean rewrite', async () => {
    const root = makeRoot('forget-person-bytes');
    for (let n = 0; n < 40; n += 1) add(root, `${NAMED} ${n} ${'long '.repeat(200)}`);
    fade(root, add(root, `ask ${NAME} about the invoice`));
    plant(root, 'customer_notes', { tenant_id: 'default', customer: NAME });
    const held = () =>
      ['hippo.db', 'hippo.db-wal']
        .map((name) => join(root, name))
        .filter((file) => existsSync(file) && /anouk|verhaeghe/i.test(readFileSync(file, 'latin1')));
    expect(held()).not.toEqual([]);

    expect((await forget(root)).rewritten).toBe(true);

    expect(held()).toEqual([]);
  });

  it('a store that turns busy after the commit gives a result and no error', async () => {
    const root = makeRoot('forget-person-busy-after');
    const note = add(root, NAMED);
    const holder = secondConnection(root);
    onHandle(root, (db) => {
      const exec = db.exec.bind(db);
      db.exec('PRAGMA busy_timeout = 50');
      db.exec = (sql) => {
        const result = exec(sql);
        if (sql === 'COMMIT') holder.exec('BEGIN IMMEDIATE');
        return result;
      };
    });
    try {
      const { removedIds, rewritten } = await forget(root);
      expect([removedIds, rewritten]).toEqual([[note.id], false]);
    } finally {
      holder.close();
    }
  }, 20_000);

  it('a second company on the same store: nothing of it is changed', async () => {
    const root = makeRoot('forget-person-tenants');
    add(root, NAMED);
    add(root, `${NAMED} too`, { tenantId: 'acme', owner: 'user:anouk' });
    plant(root, 'customer_notes', { tenant_id: 'acme', customer: NAME });
    const theirs = () => [
      all(root, "SELECT * FROM memories WHERE tenant_id = 'acme'"),
      all(root, "SELECT * FROM customer_notes WHERE tenant_id = 'acme'"),
    ];
    const before = theirs();

    expect((await forget(root, { ids: ['user:anouk'] })).removedIds).toHaveLength(1);
    expect(theirs()).toEqual(before);
  });
});

it('only a host admin can look, delete or undo', async () => {
  const root = makeRoot('forget-person-admin');
  const ctx = apiCtx(root, 'default', { subject: 'api_key:birch', role: 'admin' });
  const query = { names: [NAME], ids: [] };
  const options = { undoPath: undoPathOf(root), importSpool: () => Promise.resolve(0) };

  for (const call of [
    () => findPerson(ctx, query),
    () => forgetPerson(ctx, query, options),
    () => undoForget(ctx, { tenant: 'default', changes: [] }),
  ]) {
    await expect(call()).rejects.toThrow('requires a host admin');
  }
});

describe('undo', () => {
  it('a note that a sleep put under another summary since is back, and is not called missing', async () => {
    const root = makeRoot('forget-person-undo-parent');
    const [top, next] = [summary(root, 'deploys, in short'), summary(root, 'deploys, again')];
    add(root, NAMED, { dagParentId: top.id });
    const child = add(root, OTHER, { dagParentId: top.id });
    await forget(root);
    run(root, `UPDATE memories SET dag_parent_id = '${next.id}' WHERE id = '${child.id}'`);

    expect((await undo(root)).missed).toEqual({});
    expect(all(root, `SELECT dag_parent_id AS up FROM memories WHERE id = '${child.id}'`)).toEqual([{ up: next.id }]);
  });

  it('undo after the delete, with a raw note, a fact and a joined note: every table but the audit log, every link, the search and the mirrors are as before', async () => {
    const root = makeRoot('forget-person-undo');
    const top = summary(root, 'deploys, in short');
    const raw = add(root, `${NAMED} a lot`, { kind: 'raw', dagParentId: top.id });
    add(root, 'the cedar plan is liked', { extractedFrom: raw.id });
    joined(root, [add(root, NAMED), add(root, CLEAN), createMemory(OTHER)], { pinned: true, tags: [NAME] });
    const own = await decision(root, `${NAME} signs off each release`);
    own.node(`${NAME} signs off`);
    fade(root, add(root, `ask ${NAME} about the invoice`));
    onHandle(root, (db) => {
      createApiKey(db, { tenantId: 'default', ownerSubject: 'user:anouk', label: NAME });
      upsertVectors(
        db,
        [
          [own.noteId, [0.25, -1, 3]],
          [raw.id, [1, 2, 3]],
        ],
        'made-up-model',
      );
    });
    plant(root, 'slack_dlq', { tenant_id: '__unroutable__', raw_payload: `{"text":"${NAME}"}` });
    run(root, "UPDATE meta SET value = 'done' WHERE key = 'file_rewrite'");
    const files = () =>
      ['episodic', 'semantic', 'buffer']
        .flatMap((dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []))
        .sort();
    // A recall stamps the notes that it returns, so it runs ahead of the look at the rows.
    const hits = await found(root, 'signs off each release');
    const index = () => all(root, 'SELECT id, content, tags FROM memories_fts ORDER BY id');
    const [before, mirrors, words] = [dump(root), files(), index()];

    const { removedIds } = await forget(root, { ids: ['user:anouk'] });
    expect(dump(root)).not.toEqual(before);
    const result = await undo(root);

    expect(result).toMatchObject({ missed: {}, notes: removedIds.length, records: 4 });
    expect(dump(root)).toEqual(before);
    expect(index()).toEqual(words);
    expect(await found(root, 'signs off each release')).toEqual(hits);
    await waitFor(() => isDeepStrictEqual(files(), mirrors), { what: 'the mirrors are back' });
    expect(await found(root, 'Anouk Verhaeghe Cedar plan a lot')).toContain(raw.id);
    const [stats] = all(root, "SELECT value AS v FROM meta WHERE key = 'total_forgotten'");
    expect(Number(stats?.v ?? 0)).toBe(0);
  });

  it.each([
    ['a normal sleep', (root: string) => sleepWholeStore(apiCtx(root), { noShare: true })],
    ['recalls', (root: string) => found(root, 'billing deploys tuesday')],
  ])(
    'undo after %s of the split-off notes: each made row goes, each old row is back, no text stands two times',
    async (_, use) => {
      const root = makeRoot('forget-person-undo-later', { config: { replay: { count: 0 } } });
      joined(root, [createMemory(NAMED), createMemory(CLEAN), createMemory(OTHER)], { pinned: true });
      const old = ids(root);
      await forget(root);
      const made = ids(root).filter((id) => !old.includes(id));
      expect(made.length).toBeGreaterThan(0);
      await use(root);

      await undo(root);

      expect(ids(root)).toEqual(expect.arrayContaining(old));
      expect(ids(root).filter((id) => made.includes(id))).toEqual([]);
      const texts = all(root, 'SELECT content FROM memories').map((row) => row.content);
      expect(new Set(texts).size).toBe(texts.length);
    },
  );

  it('a decision closed after the delete: its graph node stays out, all other rows come back', async () => {
    const root = makeRoot('forget-person-undo-closed');
    const { id, noteId, node } = await decision(root, 'two people approve each release');
    const named = add(root, NAMED);
    node('release approvals');
    // The node stands on the note that goes, so the delete takes the node too.
    run(root, 'UPDATE entities SET memory_id = ?', named.id);
    await forget(root);
    await closeObject(objectsAt(root), DECISION, { tenantId: 'default', id, actor: 'cli', now: FIXED_NOW });

    const result = await undo(root);

    expect(ids(root).sort()).toEqual([noteId, named.id].sort());
    expect(result.missed).toEqual({ entities: 1 });
  });

  it('a graph that a sleep read from the text without the name has the name again after the undo and a sleep', async () => {
    const root = makeRoot('forget-person-undo-graph');
    await decision(root, `Send price changes to ${NAME} first`);
    const names = () => all(root, 'SELECT name FROM entities').map((row) => String(row.name));
    await forget(root);
    await sleepWholeStore(apiCtx(root), { noShare: true });
    expect(names().join()).toContain('[removed]');

    await undo(root);
    await sleepWholeStore(apiCtx(root), { noShare: true });

    expect(names().join()).toContain(NAME);
    expect(names().join()).not.toContain('[removed]');
  });

  it('undo leaves a decision that someone edited after the delete, and says so', async () => {
    const root = makeRoot('forget-person-undo-edited');
    const { id } = await decision(root, `${NAME} signs off`);
    await forget(root);
    run(root, "UPDATE decisions SET decision_text = 'Birch signs off' WHERE id = ?", id);

    const result = await undo(root);

    expect(result.missed).toEqual({ decisions: 1 });
    expect(all(root, 'SELECT decision_text AS t FROM decisions')).toEqual([{ t: 'Birch signs off' }]);
  });

  it('undo gives a note that someone edited after the delete no vector of its old text', async () => {
    const root = makeRoot('forget-person-undo-vector');
    const { noteId } = await decision(root, `${NAME} signs off`);
    onHandle(root, (db) => upsertVectors(db, [[noteId, [0.25, -1, 3]]], 'made-up-model'));
    await forget(root);
    expect(all(root, 'SELECT memory_id FROM memory_vectors')).toEqual([]);
    run(root, "UPDATE memories SET content = 'Birch signs off' WHERE id = ?", noteId);

    await undo(root);

    expect(all(root, 'SELECT memory_id FROM memory_vectors')).toEqual([]);
  });

  it('an undo file of another company is refused and changes nothing', async () => {
    const root = makeRoot('forget-person-undo-other');
    add(root, NAMED, { tenantId: 'acme' });
    await forget(root, { tenant: 'acme' });

    await expect(undo(root)).rejects.toThrow('another tenant');
    expect(ids(root)).toEqual([]);
  });

  it('a conflict of a named company loses the name and gets it back', async () => {
    const root = makeRoot('forget-person-undo-conflict');
    const a = add(root, NAMED, { tenantId: 'acme' });
    const b = add(root, CLEAN, { tenantId: 'acme' });
    plant(root, 'memory_conflicts', {
      memory_a_id: a.id,
      memory_b_id: b.id,
      reason: `${NAME} said both`,
      status: 'open',
    });
    const before = dump(root).memory_conflicts;

    await forget(root, { tenant: 'acme' });
    expect(JSON.stringify(dump(root))).not.toMatch(/anouk/i);
    const result = await undoForget(ctxOf(root, 'acme'), readUndoFile(undoPathOf(root)));

    expect(result.missed).toEqual({});
    expect(dump(root).memory_conflicts).toEqual(before);
  });
});
