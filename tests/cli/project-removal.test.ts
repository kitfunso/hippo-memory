/** `hippo projects remove` through the CLI entry: which notes go, which stay and why. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminActor, sleepWholeStore } from '../../src/api/index.js';
import { initMemoryStore } from '../../src/api/store-init.js';
import { projectNotesRemove } from '../../src/api/objects/project-removal.js';
import { runCli } from '../../src/cli.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import type { CreateMemoryOptions, MemoryEntry } from '../../src/base/memory/entry.js';
import { upsertVectors } from '../../src/db/vector-store.js';
import { insertDormantRow } from '../../src/store/sqlite/dormant/dormant-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { noteFiles, storeContents, storeTables } from '../_helpers/store-contents.js';
import { initTestStore } from '../_helpers/store-template.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry, readEntry } = sessionPerTest();

const savedCwd = process.cwd();
let cwd: string;
let local: string;
let shared: string;

beforeEach(() => {
  cwd = makeRoot('project-removal', { init: false });
  local = join(cwd, '.hippo');
  shared = join(cwd, 'global-hippo');
  initTestStore(local);
  initTestStore(shared);
  vi.stubEnv('HIPPO_HOME', shared);
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(cwd);
});
afterEach(() => {
  process.chdir(savedCwd);
});

const hippo = (...args: string[]) => runInProcess(() => runCli(['node', 'hippo', ...args]));
const remove = (...flags: string[]) => hippo('projects', 'remove', 'alder', ...flags);

type NoteOptions = Partial<CreateMemoryOptions & MemoryEntry>;

function note(root: string, text: string, options: NoteOptions = {}): MemoryEntry {
  const entry = { ...createMemory(text, options), originProject: 'alder', ...options };
  writeEntry(root, entry);
  return entry;
}

function faded(root: string, text: string, options: NoteOptions = {}): MemoryEntry {
  const entry = { ...createMemory(text), originProject: 'alder', ...options };
  const dormantAt = '2026-05-01T00:00:00.000Z';
  onHandle(root, (db) => insertDormantRow(db, { entry, reason: 'decay', strength: 0.01, dormantAt }));
  return entry;
}

const state = () => [local, shared].map(storeContents);
const holds = (word: string) => JSON.stringify(state()).includes(word);

const audit = (root: string, op: string) =>
  onHandle(root, (db) =>
    (db.prepare('SELECT metadata_json AS m FROM audit_log WHERE op = ? ORDER BY id').all(op) as { m: string }[]).map(
      (row) => JSON.parse(row.m),
    ),
  );

/** A copy that hippo shared or a person promoted, as the global store holds it. */
const copyOf = (row: MemoryEntry, source: string): NoteOptions => ({
  created: row.created,
  source,
  originProject: 'alder',
});

/** What each case seeds, the words that must be gone after the removal, and words the answer must hold. */
const CASES: ReadonlyArray<readonly [string, () => void | Promise<void>, readonly string[]]> = [
  [
    'live, pinned and replaced notes, with their vectors',
    () => {
      const by = note(local, 'GONE the queue moved to port 7002', { pinned: true });
      const old = note(local, 'GONE the queue runs on port 7001', { supersededBy: by.id });
      const vectors = [by, old].map(({ id }, i) => [id, [i, 1]] as const);
      expect(onHandle(local, (db) => upsertVectors(db, vectors, 'made-up'))).toBe(2);
    },
    ['2 notes of alder'],
  ],
  ['a faded note', () => void faded(local, 'GONE an old faded line'), ['1 note of alder', '1 faded']],
  ['a raw note', () => note(local, 'GONE a raw line', { kind: 'raw' }) && undefined, ['1 note of alder', '1 raw']],
  [
    'a joined note and its sources',
    async () => {
      for (const end of ['on tuesday', 'and need a signed tag', 'and need two approvals']) {
        note(local, `GONE billing deploys run ${end}`);
      }
      await sleepWholeStore(apiCtx(local), { noShare: true });
      expect(storeTables(local).memories?.some((row) => row.includes('Consolidated'))).toBe(true);
    },
    ['4 notes of alder', '1 that hippo made'],
  ],
  [
    'the words of a faded note in a note that joins two projects',
    () => {
      const gone = faded(local, 'deploys run on GONE');
      const others = ['deploys run by hand', 'deploys run on friday'].map((text) =>
        note(local, text, { originProject: 'birch' }),
      );
      const lines = [gone, ...others].map(({ content }) => `- ${content}`).join('\n');
      // One row out and one in keeps the counts of the search table level, so no repair hides a stale row.
      note(local, `[Consolidated pattern from 3 related memories, newest first]\n\n${lines}`, {
        source: 'consolidation',
        parents: [gone, ...others].map(({ id }) => id),
        originProject: null,
      });
    },
    ['2 notes of alder', '1 that hippo made'],
  ],
  [
    'a faded summary with no project name over its notes',
    () => {
      const summary = faded(local, 'GONE summary of the port rules', {
        tags: ['dag-summary'],
        dagLevel: 2,
        confidence: 'inferred',
        originProject: null,
      });
      note(local, 'GONE port rule', { dagParentId: summary.id });
    },
    ['2 notes of alder', '1 that hippo made'],
  ],
  [
    'a fact with no project name, read out of a note',
    () => {
      const source = note(local, 'GONE the billing owner is on call');
      note(local, 'GONE billing has an owner', { extractedFrom: source.id, originProject: null });
    },
    ['2 notes of alder', '1 that hippo made'],
  ],
  [
    'a generated summary over notes of two projects',
    () => {
      const summary = note(local, 'GONE summary of the port rules', {
        tags: ['dag-summary'],
        dagLevel: 2,
        confidence: 'inferred',
        originProject: null,
      });
      note(local, 'GONE port rule', { dagParentId: summary.id });
      note(local, 'STAYS birch port rule', { dagParentId: summary.id, originProject: 'birch' });
    },
    ['2 notes of alder', '1 that hippo made'],
  ],
  [
    'the copies that hippo shared to the global store, live and faded',
    () => {
      const mine = note(local, 'GONE the printer needs a badge');
      note(shared, mine.content, copyOf(mine, 'shared:alder'));
      const old = note(local, 'GONE the scanner needs a badge');
      faded(shared, old.content, copyOf(old, 'shared:alder'));
      const other = note(local, 'GONE the vendor needs a form');
      note(shared, 'STAYS a form of the same minute', { source: 'manual', created: other.created });
    },
    ['3 notes of alder', '2 copies in the global store'],
  ],
];

/** What stays of the project, and the line that says so. */
const STAYING: ReadonlyArray<readonly [string, () => void | Promise<void>, string]> = [
  [
    'a note behind a decision',
    async () => {
      await hippo('decide', 'KEPT the queue is redis');
      onHandle(local, (db) => db.exec(`UPDATE memories SET origin_project = 'alder'`));
    },
    'Stays: 1 note behind a decision or another record.',
  ],
  [
    "a note in another person's personal scope",
    () => void note(local, 'KEPT my dentist', { scope: 'personal:private:user:sam', owner: 'user:sam' }),
    'Stays: 1 note in a personal or restricted scope, not yours to remove.',
  ],
  [
    'a copy in the global store that a person promoted',
    () => {
      const mine = note(local, 'the badge office closes at four');
      note(shared, mine.content, { ...copyOf(mine, 'promoted:alder'), tags: ['KEPT'] });
    },
    'Stays: 1 note of alder in the global store. Recall here still reads it,',
  ],
  [
    'the shared copy of the project that a note was imported from',
    () => {
      const mine = note(local, 'the printer needs a badge');
      note(shared, mine.content, { ...copyOf(mine, 'shared:birch'), originProject: 'birch', tags: ['KEPT'] });
    },
    'Stays: 1 copy in the global store with the name of another project.',
  ],
  [
    'a note that faded here and is live in birch',
    () => {
      const theirs = note(local, 'KEPT the badge office closes at four', { originProject: 'birch' });
      faded(local, theirs.content, { id: theirs.id });
    },
    '',
  ],
  [
    'the same project name at a second tenant',
    () => void note(local, 'KEPT a note of the second tenant', { tenantId: 'cedar' }),
    '',
  ],
];

const kept = (stores: ReturnType<typeof state>) =>
  stores.map(({ tables }) => tables.memories?.filter((row) => row.includes('KEPT')));

const SAME = 'Nothing was changed.';
/** The name that hippo gives the notes of this folder. */
const ownName = (): string =>
  onHandle(local, (db) => String(db.prepare('SELECT origin_project AS name FROM memories').get()?.name));

/** A note here and the copy of it that hippo shared to the global store. */
function sharedNote(text: string): MemoryEntry {
  const mine = note(local, text);
  note(shared, mine.content, copyOf(mine, 'shared:alder'));
  return mine;
}

async function nothingChanges(args: readonly string[], says: string, status = 1): Promise<void> {
  const before = state();
  const done = await hippo('projects', 'remove', ...args);
  expect([done.status, done.stdout, done.stderr]).toEqual([status, '', expect.stringContaining(says)]);
  expect(state()).toEqual(before);
}

async function works(...flags: string[]): Promise<string> {
  const done = await remove(...flags);
  expect([done.status, done.stderr]).toEqual([0, '']);
  return done.stdout;
}

describe('hippo projects remove', () => {
  it.each(CASES)('looks at and takes out %s', async (_name, seed, said) => {
    await seed();
    note(local, 'STAYS a birch note', { originProject: 'birch' });
    note(local, 'STAYS a note of no project', { originProject: '' });
    const before = state();
    const stays = storeTables(local).memories?.filter((row) => row.includes('STAYS a '));

    const look = await works();
    expect(look).toContain(
      'With --apply hippo first writes the notes to a file, from which one command puts them back.',
    );
    for (const words of [...said, SAME]) expect(look).toContain(words);
    expect(state()).toEqual(before);
    expect(existsSync(join(shared, 'removed'))).toBe(false);

    const done = await works('--apply');
    for (const words of said) expect(done).toContain(words);
    expect(holds('GONE')).toBe(false);
    expect(storeTables(local).memories).toEqual(expect.arrayContaining(stays ?? []));
  });

  it.each(STAYING)('leaves %s and says so', async (_name, seed, line) => {
    await seed();
    note(local, 'GONE a plain note');
    const before = state();
    expect(await works()).toContain(line);
    expect(await works('--apply')).toContain(line);
    expect(holds('GONE')).toBe(false);
    expect(kept(state())).toEqual(kept(before));
  });

  it('refuses when every note stays, and says why', async () => {
    note(local, 'KEPT my dentist is on tuesday', { scope: 'personal:private:user:sam', owner: 'user:sam' });
    await nothingChanges(['alder', '--apply'], 'No note of alder can be removed. Nothing was changed.\nStays: 1 note');
  });

  it('works on the global store alone with --global, promoted notes too', async () => {
    note(shared, 'GONE a global line');
    note(shared, 'GONE a promoted line', { source: 'promoted:alder' });
    note(local, 'KEPT a project line');
    expect(await works('--global')).toContain('2 notes of alder');
    const { backup, command } = JSON.parse(await works('--global', '--apply', '--json'));
    expect(command).toBe(`hippo import --file "${backup}" --global`);
    expect([holds('GONE'), holds('KEPT')]).toEqual([false, true]);
    expect((await hippo('import', '--file', backup, '--global')).stdout).toContain('Put back 2 notes of alder.');
    expect(holds('GONE')).toBe(true);
  });

  it.each([
    ['no name', [], 1, 'Usage: hippo projects remove <name>'],
    ['a blank name', [' '], 1, 'Usage: hippo projects remove <name>'],
    ['two names', ['alder', 'birch'], 2, 'Unexpected word "birch" for hippo projects'],
  ])('refuses %s, for a look and --apply', async (_name, names, status, says) => {
    note(local, 'an alder note');
    note(local, 'a note of no project', { originProject: '' });
    for (const flags of [[], ['--apply']]) {
      await nothingChanges([...names, ...flags], says, status);
    }
  });

  it('still refuses --project on dedup', async () => {
    note(local, 'the port is 7001');
    note(local, 'the port is 7001', { originProject: 'birch' });
    const before = state();
    const done = await hippo('dedup', '--project', 'alder');
    expect(done.status).toBe(2);
    expect(done.stderr).toContain('Unknown flag --project for hippo dedup.');
    expect(state()).toEqual(before);
  });

  it('tells of the other notes in the global store beside a replaced copy', async () => {
    const row = note(local, 'the port is 7001');
    const other = note(shared, 'the printer needs a badge');
    note(shared, row.content, { ...copyOf(row, 'shared:alder'), supersededBy: other.id });
    const says = 'Stays: 1 note of alder in the global store.';
    expect(await works()).toContain(says);
    expect(await works('--apply')).toContain(says);
  });

  it('says that a store written before this command cannot run it', async () => {
    const ctx = cliApiContext(local, 'default');
    const { removeNotes: _, ...projectTags } = ctx.store.projectTags;
    const store = { ...ctx.store, projectTags };
    await expect(projectNotesRemove({ ...ctx, store }, { project: 'alder', dryRun: true })).rejects.toThrow(
      'projectTags.removeNotes',
    );
  });

  it('names an unknown project', async () => {
    note(local, 'an alder note');
    for (const flags of [[], ['--apply']]) {
      await nothingChanges(['cedar', ...flags], 'No notes of cedar here. Nothing was changed.');
    }
  });

  it('counts a note that is both live and faded as live', async () => {
    const both = note(local, 'the port is 7001');
    faded(local, both.content, { id: both.id });
    expect(await works('--apply')).toContain('Removed 1 note of alder.');
    expect(storeTables(local).dormant_memories).toEqual([]);
  });

  it('leaves no search words of a joined note whose other source stays', async () => {
    await hippo('decide', 'deploys run on friday');
    onHandle(local, (db) => db.exec(`UPDATE memories SET origin_project = 'alder'`));
    const stays = onHandle(local, (db) => String(db.prepare('SELECT id FROM memories').get()?.id));
    const goes = note(local, 'deploys run by hand');
    note(
      local,
      '[Consolidated pattern from 2 related memories, newest first]\n\n- deploys run by hand\n- deploys run on friday',
      {
        source: 'consolidation',
        parents: [goes.id, stays],
        pinned: true,
      },
    );
    expect(await works('--apply')).toContain('Stays: 1 note behind a decision');
    const words = onHandle(local, (db) => db.prepare('SELECT id FROM memories_fts').all());
    expect(words).toEqual([{ id: stays }]);
  });

  it('removes nothing when the search words cannot go', async () => {
    note(local, 'an alder note');
    // An index with no text table can be searched but not deleted from; the newest Node refuses a trigger there.
    onHandle(local, (db) =>
      db.exec(`DROP TABLE memories_fts;
        CREATE VIRTUAL TABLE memories_fts USING fts5(id UNINDEXED, content, tags, content='lost')`),
    );
    const notes = () => [onHandle(local, (db) => db.prepare('SELECT * FROM memories').all()), noteFiles(local)];
    const before = notes();
    const done = await hippo('projects', 'remove', 'alder', '--apply');
    expect([done.status, done.stdout, done.stderr]).toEqual([
      1,
      '',
      expect.stringContaining('no such table: main.lost'),
    ]);
    expect(notes()).toEqual(before);
    expect(existsSync(join(shared, 'removed'))).toBe(false);
  });

  it('removes nothing when the backup file cannot be written', async () => {
    sharedNote('GONE the printer needs a badge');
    writeFileSync(join(shared, 'removed'), 'a file where the folder goes');
    await nothingChanges(['alder', '--apply'], 'Nothing was removed.');
  });

  it('puts the copies back when the notes cannot go', async () => {
    const row = note(local, 'the printer needs a badge');
    note(shared, row.content, copyOf(row, 'shared:alder'));
    onHandle(local, (db) =>
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON audit_log WHEN NEW.op = 'project_remove'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`),
    );
    await nothingChanges(['alder', '--apply'], 'disk full\n');
    onHandle(shared, (db) =>
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON audit_log WHEN NEW.op = 'remember'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`),
    );
    const stuck = await remove('--apply');
    expect([stuck.status, stuck.stderr]).toEqual([
      1,
      'disk full. Could not put the copies back: disk full. The copies in the global store are gone, the notes are still here. ' +
        'Run the same command again to finish.\n',
    ]);
    for (const root of [local, shared]) onHandle(root, (db) => db.exec('DROP TRIGGER full'));
    const { backup } = JSON.parse((await remove('--apply', '--json')).stdout);
    expect((await hippo('import', '--file', backup)).stdout).toBe(
      'Put back 1 note of alder and 1 copy in the global store.\n',
    );
  });

  it.each(['kept', 'deleted'])('starts a new file after a pruned log, with the first file %s', async (first) => {
    const row = note(local, 'the printer needs a badge');
    note(shared, row.content, copyOf(row, 'shared:alder'));
    const one = JSON.parse((await remove('--apply', '--json')).stdout).backup;
    const text = readFileSync(one, 'utf8');
    if (first === 'deleted') unlinkSync(one);
    onHandle(local, (db) => db.exec('DELETE FROM audit_log'));
    note(local, 'a later alder note');
    const two = await remove('--apply', '--json');
    expect([two.status, two.stderr]).toEqual([0, '']);
    expect(JSON.parse(two.stdout).backup).not.toBe(one);
    if (first === 'kept') expect(readFileSync(one, 'utf8')).toBe(text);
  });

  it('never writes over a finished backup file, after one of its notes was forgotten', async () => {
    const row = note(local, 'the printer needs a badge');
    note(local, 'the queue uses port 7002');
    const copy = note(shared, row.content, copyOf(row, 'shared:alder'));
    const one = JSON.parse((await remove('--apply', '--json')).stdout).backup;
    expect((await hippo('import', '--file', one)).status).toBe(0);
    const text = readFileSync(one, 'utf8');
    expect((await hippo('forget', row.id)).status).toBe(0);
    await hippo('forget', copy.id, '--global');
    expect(readEntry(shared, copy.id)).toBeNull();
    onHandle(local, (db) => db.exec('DELETE FROM audit_log'));
    const two = await remove('--apply', '--json');
    expect([two.status, two.stderr]).toEqual([0, '']);
    expect(JSON.parse(two.stdout).backup).not.toBe(one);
    expect(readFileSync(one, 'utf8')).toBe(text);
  });

  it('leaves a faded copy that another project shared of the same text', async () => {
    const mine = note(local, 'the printer needs a badge');
    const source = 'shared:birch:2026-05-01T00:00:00.000Z';
    faded(shared, mine.content, { created: mine.created, source, originProject: 'birch' });
    expect((await remove('--apply')).status).toBe(0);
    expect(storeTables(shared).dormant_memories).toHaveLength(1);
  });

  it('names what it does not take, with counts', async () => {
    note(local, 'an alder note', { sourceSessionId: 'session-one' });
    onHandle(local, (db) => {
      const event = db.prepare(`INSERT INTO session_events
        (session_id, event_type, source, content, metadata_json, created_at) VALUES (?, 'note', 'cli', 'said', '{}', '')`);
      for (const id of ['session-one', 'session-two']) event.run(id);
      db.exec(`INSERT INTO failure_log (ts, outcome, origin_project) VALUES ('', 'saved', 'alder')`);
    });
    expect(await works()).toContain(
      'Hippo does not take: session logs of 1 session, handoffs, decisions and other records, 1 failure record.',
    );
  });

  it("counts the records of a project's own store, as the commands write them", async () => {
    await hippo('remember', 'the queue is redis');
    await hippo('handoff', 'create', '--session', 's1', '--summary', 'half done', '--next-step', 'go on');
    await hippo('snapshot', 'save', '--task', 'a task', '--summary', 'half done', '--next-step', 'go on');
    await hippo('session', 'log', '--id', 's1', '--type', 'note', '--content', 'said');
    const says =
      'Hippo does not take: session logs of 1 session, 1 handoff, decisions and other records, 1 task snapshot.';
    expect((await hippo('projects', 'remove', ownName())).stdout).toContain(says);
    note(local, 'an alder note');
    expect(await works()).toContain('Hippo does not take: session logs, handoffs, decisions and other records.');
  });

  it.each([
    ['the project', () => local],
    ['the global', () => shared],
  ])('says that the texts of finished compaction records of %s store go', async (_name, root) => {
    sharedNote('an alder note');
    onHandle(root(), (db) =>
      db.exec(`INSERT INTO compactions (id, session_id, started_at, summary, items_json, status, origin_project)
        VALUES ('c1', 's', 't', 'GONE all of it', '[]', 'done', 'birch')`),
    );
    const says = 'the text of 1 compaction record, of all projects, as hippo forget does.';
    expect(await works()).toContain(`Would remove ${says}`);
    expect(await works('--apply')).toContain(`Removed ${says}`);
    expect(holds('GONE')).toBe(false);
  });

  it('keeps the compaction texts gone when the notes come back', async () => {
    note(local, 'an alder note');
    onHandle(local, (db) =>
      db.exec(`INSERT INTO compactions (id, session_id, started_at, summary, items_json, status, origin_project)
        VALUES ('c1', 's', 't', 'an alder note', '["an alder note"]', 'done', 'alder')`),
    );
    const { backup } = JSON.parse((await remove('--apply', '--json')).stdout);
    const text = () => onHandle(local, (db) => db.prepare('SELECT summary, items_json FROM compactions').get());
    const emptied = text();
    expect(JSON.stringify(emptied)).not.toContain('alder note');
    expect((await hippo('import', '--file', backup)).stdout).toContain('Put back 1 note of alder.');
    expect(text()).toEqual(emptied);
  });

  it('is not undone by an old file of a removed note', async () => {
    const { id } = note(local, 'GONE an alder note');
    const name = `episodic/${id}.md`;
    const text = readFileSync(join(local, name), 'utf8');
    await works('--apply');
    writeFileSync(join(local, name), text);
    await initMemoryStore(apiCtx(local), [name]);
    expect(readEntry(local, id)).toBeNull();
  });

  it('takes the notes in the personal scope of the caller', async () => {
    const mine = { scope: 'personal:private:user:sam', owner: 'user:sam' };
    note(local, 'GONE my own reminder', mine);
    const actor = { ...adminActor('cli'), owner: 'user:sam' };
    const ctx = apiCtx(local, 'default', actor);
    const done = await projectNotesRemove(ctx, { project: 'alder', dryRun: false });
    expect(done).toMatchObject({ state: 'takes', notes: 1 });
    expect(storeTables(local).memories).toEqual([]);
  });

  it('counts a record that loses its link to a joined note', async () => {
    const source = note(local, 'GONE the billing owner is on call');
    const fact = note(local, 'GONE billing has an owner', { extractedFrom: source.id });
    await hippo('decide', 'billing has an owner');
    onHandle(local, (db) => db.prepare('UPDATE decisions SET memory_id = ?').run(fact.id));
    expect(await works('--apply')).toContain(
      'Stays: 1 decision or other record that lost its link to a note hippo made.',
    );
    expect(holds('GONE')).toBe(false);
  });

  it('keeps every text out of the log and out of --json', async () => {
    sharedNote('GONE the printer needs a badge');
    note(local, 'GONE a raw line', { kind: 'raw' });
    const look = JSON.parse(await works('--json'));
    expect(look).toMatchObject({
      project: 'alder',
      state: 'takes',
      notes: 2,
      raw: 1,
      copies: { notes: 1, left: 0 },
    });
    const said = await works('--apply', '--json');
    expect(said).not.toContain('GONE');
    const { backup } = JSON.parse(said);
    const file = JSON.parse(readFileSync(backup, 'utf8'));
    for (const root of [local, shared]) {
      const [row] = audit(root, 'project_remove');
      const part = root === local ? file.notes : file.copies;
      const sha256 = createHash('sha256').update(JSON.stringify(part)).digest('hex');
      expect(row).toMatchObject({
        project: 'alder',
        notes: root === local ? 2 : 1,
        run: file.run,
        backup: basename(backup),
        sha256,
      });
      expect(row.removedIds).toHaveLength(row.notes);
      const log = onHandle(root, (db) => JSON.stringify(db.prepare('SELECT * FROM audit_log').all()));
      expect(log).not.toContain('GONE');
    }
  });
});

describe('hippo projects remove and hippo sync', () => {
  it.each(['shared:alder', 'capture', 'cli'])(
    'leaves the global row of a pulled %s note, and says so',
    async (source) => {
      const row = note(shared, 'the printer needs a badge', { source });
      await hippo('sync', '--cross-project');
      expect(readEntry(local, row.id)?.originProject).toBe('alder');
      const before = state();
      const says =
        'Stays: 1 note of alder in the global store. Recall here still reads it, and the next hippo sync can';
      expect(await works()).toContain(says);
      expect(await works('--apply')).toContain(says);
      expect(state()[1]).toEqual(before[1]);
      expect(readEntry(local, row.id)).toBeNull();
      await hippo('sync', '--cross-project');
      expect(readEntry(local, row.id)).not.toBeNull();
      expect(await works('--global')).toContain('run this command there too.');
    },
  );

  it('says that a promoted copy comes here again, as it does', async () => {
    const mine = note(local, 'the badge office closes at four');
    note(shared, mine.content, copyOf(mine, 'promoted:alder'));
    expect(await works('--apply')).toContain(
      'the next hippo sync can bring it here again; hippo projects remove alder --global takes it too.',
    );
    await hippo('sync', '--cross-project');
    expect(await works()).toContain('1 note of alder');
  });

  it('takes the copies of a folder that the global store knows by its own id', async () => {
    const home = makeRoot('project-removal-home');
    vi.stubEnv('HIPPO_HOME', home);
    await hippo('remember', 'the deploy failed on a stale lock file', '--error');
    await hippo('sleep');
    const copies = () => onHandle(home, (db) => db.prepare('SELECT origin_project AS name FROM memories').all());
    expect(copies()).toEqual([{ name: expect.stringMatching(/~[0-9a-f]{8}$/) }]);
    const name = ownName();
    expect((await hippo('projects', 'remove', name, '--apply')).stdout).toContain(
      'Removed 1 copy in the global store.',
    );
    expect(copies()).toEqual([]);
  });

  it('says that a sleep in the project shares its notes again, as it does', async () => {
    await hippo('remember', 'the deploy failed on a stale lock file', '--error');
    await hippo('sleep');
    const copies = () => storeTables(shared).memories?.length;
    expect(copies()).toBe(1);
    const says = "1 note came from a project's own store: the next hippo sleep there can share it again";
    const take = (...flags: string[]) => hippo('projects', 'remove', ownName(), '--global', ...flags);
    expect((await take()).stdout).toContain(says);
    expect((await take('--apply')).stdout).toContain(says);
    expect(copies()).toBe(0);
    await hippo('sleep');
    expect(copies()).toBe(1);
  });

  it('takes a pulled copy out of recall once --global removed its row', async () => {
    const row = note(shared, 'the printer needs a badge', { source: 'shared:alder' });
    await hippo('sync', '--cross-project');
    await works('--global', '--apply');
    await hippo('sync', '--cross-project');
    expect(readEntry(local, row.id)).toBeNull();
    expect(storeTables(local).dormant_memories).toHaveLength(1);
  });
});
