import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectNotesRemove } from '../../src/api/objects/project-removal.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { adminActor } from '../../src/api/index.js';
import { runCli } from '../../src/cli.js';
import type { CreateMemoryOptions, MemoryEntry } from '../../src/base/memory/entry.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { insertDormantRow } from '../../src/store/sqlite/dormant/dormant-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { initTestStore } from '../_helpers/store-template.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry, readEntry } = sessionPerTest();

const savedCwd = process.cwd();
let cwd: string;
let local: string;
let shared: string;

beforeEach(() => {
  cwd = makeRoot('put-back', { init: false });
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

const snapshot = () =>
  [local, shared].map((root) => {
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.md'))
      .sort();
    const tables = onHandle(root, (db) => ({
      live: db.prepare('SELECT * FROM memories ORDER BY id').all(),
      faded: db.prepare('SELECT * FROM dormant_memories ORDER BY id').all(),
      words: db.prepare('SELECT * FROM memories_fts ORDER BY id').all(),
      parts: db.prepare('SELECT * FROM memories_trigram ORDER BY content, tags_json').all(),
      rejected: db.prepare('SELECT * FROM rejected_values ORDER BY digest').all(),
    }));
    return { tables, files: files.map((f) => [f, readFileSync(join(root, f), 'utf8')]) };
  });

function seed() {
  const pinned = note(local, 'the build needs a signed tag', { pinned: true, strength: 0.75, halfLifeDays: 43 });
  const tagged = note(local, 'the printer needs a badge', { tags: ['desk', 'setup'], confidence: 'verified' });
  const newer = note(local, 'the queue uses port 7002');
  const old = note(local, 'the queue used port 7001', { supersededBy: newer.id, conflictsWith: [tagged.id] });
  faded(local, 'an old faded line');
  const raw = note(local, 'a raw line about billing', { kind: 'raw' });
  note(local, 'billing has an owner', { extractedFrom: raw.id, parents: [raw.id], dagParentId: pinned.id });
  const lesson = note(local, 'always run checks before release', { source: 'git-learn' });
  note(shared, tagged.content, { created: tagged.created, source: 'shared:alder' });
  onHandle(local, (db) => db.exec("UPDATE memories SET updated_at = '2025-06-01 00:00:00'"));
  return { pinned, tagged, newer, old, lesson };
}

async function backup(): Promise<string> {
  const done = await remove('--apply', '--json');
  expect([done.status, done.stderr]).toEqual([0, '']);
  const { backup, command } = JSON.parse(done.stdout);
  expect(command).toBe(`hippo import --file "${backup}"`);
  // The temp folder of macOS is a link, and the command names the real folder.
  expect(realpathSync(dirname(backup))).toBe(realpathSync(join(shared, 'removed')));
  return backup;
}

const put = (file: string, ...args: string[]) => hippo('import', '--file', file, ...args);

it('puts back every column, both search indexes and exact mirrors in both stores', async () => {
  seed();
  const before = snapshot();
  const file = await backup();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  expect(saved).toMatchObject({ hippo: 'removed-project', version: 1, tenant: 'default', project: 'alder' });
  expect(saved.notes.filter((row: { faded?: boolean }) => row.faded)).toHaveLength(1);
  expect(saved.copies).toHaveLength(1);
  if (process.platform !== 'win32') {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  }
  const removed = snapshot();
  expect(removed[0]?.tables.rejected).toHaveLength(1);
  const count = '8 notes of alder and 1 copy in the global store.';
  expect((await put(file, '--dry-run')).stdout).toContain('Would put back ' + count);
  expect(snapshot()).toEqual(removed);
  const result = await put(file);
  expect([result.status, result.stdout.trim()]).toEqual([0, 'Put back ' + count]);
  expect(snapshot()).toEqual(before);
  expect((await put(file)).stdout).toContain('9 notes were here already.');
  expect(snapshot()).toEqual(before);
});

it('honours later forget and rejection on repeat import, leaving every other row alone', async () => {
  const { pinned, lesson } = seed();
  const file = await backup();
  expect((await put(file)).status).toBe(0);
  expect((await hippo('forget', pinned.id)).status).toBe(0);
  expect((await hippo('reject', '--value', lesson.content, '--reason', 'wrong')).status).toBe(0);
  const before = snapshot();
  const again = await put(file);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain('Left out 2 notes that were forgotten or rejected since.');
  expect(again.stdout).toContain('7 notes were here already.');
  expect(snapshot()).toEqual(before);
});

it('keeps a newer rejection of the same lesson and clears a missing replacement', async () => {
  const { lesson, newer, old } = seed();
  const file = await backup();
  expect((await hippo('reject', '--value', lesson.content, '--reason', 'wrong')).status).toBe(0);
  writeEntry(local, newer);
  expect((await hippo('forget', newer.id)).status).toBe(0);
  expect((await put(file)).stdout).toContain('Left out 2 notes');
  expect(readEntry(local, lesson.id)).toBeNull();
  expect(readEntry(local, old.id)?.supersededBy).toBeNull();
});

it('clears a link to a note of another project that was forgotten since', async () => {
  const newer = note(local, 'the queue uses port 7002', { originProject: 'birch' });
  const old = note(local, 'the queue used port 7001', { supersededBy: newer.id });
  const file = await backup();
  expect((await hippo('forget', newer.id)).status).toBe(0);
  expect((await put(file)).status).toBe(0);
  expect(readEntry(local, old.id)?.supersededBy).toBeNull();
});

it.each(['notes', 'copies', 'store', '--no-pins', '--tag'])('checks %s before either store changes', async (which) => {
  seed();
  const file = await backup();
  const args = which === '--tag' ? ['--tag', 'extra'] : which === '--no-pins' ? [which] : [];
  if (which === 'store') {
    local = join(cwd, 'other', '.hippo');
    initTestStore(local);
    process.chdir(join(cwd, 'other'));
  } else if (!args.length) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved[which][0].content += 'x';
    writeFileSync(file, JSON.stringify(saved));
  }
  const before = snapshot();
  const result = await put(file, ...args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    args[0] ?? 'This store has no record of that removal, or the file was changed since. Nothing was changed.',
  );
  expect(snapshot()).toEqual(before);
});

it('refuses a private note owned by someone else', async () => {
  note(local, 'private reminder', { scope: 'personal:private:user:sam', owner: 'user:sam' });
  const ctx = apiCtx(local, 'default', { ...adminActor('cli'), owner: 'user:sam' });
  const result = await projectNotesRemove(ctx, { project: 'alder', dryRun: false });
  if (result.state !== 'takes' || !result.backup) throw new Error('missing backup');
  // The next command writes the note files that this in-process removal left due.
  await hippo('projects', 'list');
  const before = snapshot();
  expect((await put(result.backup)).status).toBe(1);
  expect(snapshot()).toEqual(before);
});

it('allows an unrelated shared note to be superseded and preserves earlier files', async () => {
  seed();
  const other = note(local, 'the birch printer is on floor three', { originProject: 'birch' });
  note(shared, other.content, { created: other.created, source: 'shared:birch', originProject: 'birch' });
  const file = await backup();
  const first = readFileSync(file, 'utf8');
  expect((await hippo('supersede', other.id, 'the birch printer is on floor four')).status).toBe(0);
  note(local, 'the new alder line');
  expect(await backup()).not.toBe(file);
  expect(readFileSync(file, 'utf8')).toBe(first);
  expect((await put(file)).stdout).toContain('Put back 8 notes of alder and 1 copy');
});

it('skips automatic removals by target and by removedIds, even at the same timestamp', async () => {
  const targets = ['forget', 'archive_raw', 'quarantine_reject', 'conflict_resolve', 'reject_value'] as const;
  const rows = targets.map((op) => note(local, `note later taken by ${op}`));
  const kept = note(local, 'this one comes back');
  const file = await backup();
  onHandle(local, (db) => {
    appendAuditEvents(
      db,
      targets.map((op, i) => ({
        op,
        tenantId: 'default',
        actor: 'cli',
        targetId: i < 2 ? rows[i]!.id : undefined,
        metadata: { unasked: true, reason: 'automatic', removedIds: i < 2 ? [] : [rows[i]!.id] },
      })),
    );
    db.exec("UPDATE audit_log SET ts='2026-01-01T00:00:00.000Z'");
  });
  const result = await put(file);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Left out 5 notes that were forgotten or rejected since.');
  expect(readEntry(local, kept.id)?.content).toBe(kept.content);
  for (const row of rows) expect(readEntry(local, row.id)).toBeNull();
});

it('leaves edited and faded versions of the same IDs in place', async () => {
  const first = note(local, 'a note that will change');
  const second = note(local, 'a note that will fade');
  const file = await backup();
  note(local, 'edited text', { id: first.id });
  faded(local, 'new faded text', { id: second.id });
  const before = snapshot();
  expect((await put(file)).stdout).toContain('2 notes were here already.');
  expect(snapshot()).toEqual(before);
});

it('uses distinct safe names when two removals start together', async () => {
  const project = 'github.com/acme:alder';
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
  try {
    for (const line of ['first note', 'second note']) {
      note(local, line, { originProject: project });
      const done = await hippo('projects', 'remove', project, '--apply', '--json');
      expect(done.status).toBe(0);
      expect(basename(JSON.parse(done.stdout).backup)).toMatch(/^github\.com-acme-alder-/);
    }
    expect(readdirSync(join(shared, 'removed'))).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('applies the import read-only guard to a global backup', async () => {
  note(shared, 'a global note');
  const { backup: file } = JSON.parse((await remove('--global', '--apply', '--json')).stdout);
  const before = snapshot();
  vi.stubEnv('HIPPO_READ_ONLY', '1');
  expect((await put(file, '--global')).status).toBe(1);
  expect(snapshot()).toEqual(before);
});

const EIGHT = 'the alder build keeps its cache on disk eight';
const DISKS = ['the alder build keeps its cache on disk seven', EIGHT, 'the alder build keeps its cache on disk nine'];
const FACT = 'the cache disk is number eight';
const REASON = ' --reason "rejected before"';

/** What sleep writes when it joins `rows`. */
const joined = (rows: readonly MemoryEntry[]) =>
  [
    mergedText(
      mergedHeader(rows.length),
      rows.map((row) => row.content),
    ),
    { source: 'consolidation', parents: rows.map((row) => row.id), created: '2099-01-01T00:00:00.000Z' },
  ] as const;
const disks = () => DISKS.map((text) => note(local, text));
const shareCopy = ({ content, created, leadIn }: MemoryEntry) =>
  note(shared, content, { created, leadIn, source: 'shared:alder' });
/** The ids of both stores, live and faded, but for the notes of one text. */
const idsWithout = (text: string) =>
  [local, shared].map((root) =>
    onHandle(root, (db) =>
      db
        .prepare(`SELECT id FROM memories WHERE content <> ? UNION ALL SELECT id FROM dormant_memories
          WHERE json_extract(entry_json, '$.content') <> ? ORDER BY id`)
        .all(text, text),
    ),
  );
const holdsText = (text: string) => JSON.stringify(snapshot().map(({ tables }) => tables)).includes(text);
const reject = (text: string, ...flags: string[]) => hippo('reject', '--value', text, '--reason', 'wrong', ...flags);

/** The commands of an answer, as a shell splits them. */
const commandsOf = (answer: string): string[][] =>
  [...answer.matchAll(/^ {2}hippo (.+)$/gm)].map(([, line]) =>
    line!.match(/"[^"]*"|\S+/g)!.map((word) => word.replaceAll('"', '')),
  );

/** Each way a store still holds a rejected text after the import, and the commands that must take it out. */
const HOLDERS = {
  'a joined note': () => [`reject ${note(local, ...joined(disks())).id}${REASON}`],
  'a joined note over faded sources': () => {
    const sources = DISKS.map((text) => faded(local, text));
    return [`reject ${note(local, ...joined(sources)).id}${REASON}`];
  },
  'a joined note without its sources': () => {
    const [text, made] = joined(DISKS.map((one) => createMemory(one)));
    return [`reject ${note(local, text, made).id}${REASON}`];
  },
  'a joined note in the words of a model': () => {
    const [, made] = joined(disks());
    return [`reject ${note(local, 'the alder cache moves between three numbered disks', made).id}${REASON}`];
  },
  'a faded joined note': () => {
    const [text, made] = joined(disks());
    return [`dormant forget ${faded(local, text, made).id}`];
  },
  'a fact, and the summaries over it': () => {
    const profile = note(local, 'alder: disk eight', {
      tags: ['dag-entity-profile'],
      dagLevel: 3,
      confidence: 'observed',
    });
    const topic = note(local, 'the cache: disk eight', {
      tags: ['dag-summary'],
      dagLevel: 2,
      dagParentId: profile.id,
      confidence: 'observed',
    });
    const raw = note(local, EIGHT, { kind: 'raw' });
    const fact = note(local, FACT, { extractedFrom: raw.id, dagParentId: topic.id, dagLevel: 1 });
    note(local, 'the cache is cleared at night', { dagParentId: topic.id, dagLevel: 1 });
    return [profile, topic, fact].map(({ id }) => `reject ${id}${REASON}`);
  },
  'what the global store made from copies': () => {
    const copies = disks().map(shareCopy);
    const fact = note(shared, FACT, { extractedFrom: copies[1]!.id, dagLevel: 1 });
    return [fact, note(shared, ...joined(copies))].map(({ id }) => `reject ${id}${REASON} --global`);
  },
  'the same joined note in both stores, over faded sources': () => {
    const sources = DISKS.map((text) => faded(local, text));
    const copies = sources.map(({ content, created }) => faded(shared, content, { created, source: 'shared:alder' }));
    const [there, here] = [note(shared, ...joined(copies)), note(local, ...joined(sources))];
    return [`reject ${there.id}${REASON} --global`, `reject ${here.id}${REASON}`];
  },
  "a person's edit of a fact": () => {
    const raw = note(local, EIGHT, { kind: 'raw' });
    const edit = note(local, 'the cache disk is number eight, on the left');
    const fact = note(local, FACT, { extractedFrom: raw.id, dagLevel: 1, supersededBy: edit.id });
    return [fact, edit].map(({ id }) => `reject ${id}${REASON}`);
  },
  "a person's edit of a fact with the note's own words": () => {
    const raw = note(local, EIGHT, { kind: 'raw' });
    const edit = note(local, 'the cache disk is number eight, on the left', { id: 'mem_000000000000' });
    note(local, EIGHT, { extractedFrom: raw.id, dagLevel: 1, supersededBy: edit.id });
    return [`reject ${edit.id}${REASON}`];
  },
  'a faded joined note of the global store': () => {
    const [text, made] = joined(disks().map(shareCopy));
    return [`dormant forget ${faded(shared, text, made).id} --global`];
  },
};

it.each(Object.entries(HOLDERS))('names %s with the rejected text, never the text', async (_name, seedHolders) => {
  const commands = seedHolders();
  const before = idsWithout(EIGHT);
  const file = await backup();
  await reject(EIGHT);
  const { status, stdout } = await put(file);
  expect(status).toBe(0);
  expect(stdout).not.toMatch(/disk|number/);
  expect([...stdout.matchAll(/^ {2}hippo (.+)$/gm)].map(([, line]) => line)).toEqual(commands);
  expect(idsWithout(EIGHT)).toEqual(before);

  const after = snapshot();
  const again = await put(file);
  expect(commandsOf(again.stdout)).toEqual(commandsOf(stdout));
  expect(snapshot()).toEqual(after);
  for (const command of commandsOf(stdout)) expect([command, (await hippo(...command)).status]).toEqual([command, 0]);
  for (const text of ['disk eight', FACT]) expect(holdsText(text)).toBe(false);
});

/** The shared copies that `hippo reject` takes with their note, so they stay out like the note. */
it.each<[string, () => MemoryEntry]>([
  ['a note', () => note(local, EIGHT)],
  ['a note with a lead-in', () => note(local, EIGHT, { leadIn: 'where is the cache?' })],
  ['a joined note', () => note(local, ...joined(disks()))],
])('leaves the shared copy of %s out of the global store', async (_name, seedNote) => {
  const copy = shareCopy(seedNote());
  const file = await backup();
  await reject(EIGHT);
  const { stdout } = await put(file);
  expect(stdout).toContain('Left out 2 notes that were forgotten or rejected since.');
  expect(readEntry(shared, copy.id)).toBeNull();
  expect(stdout).not.toContain('--global');
});

it('keeps the shared copy of a faded joined note out after the printed command too', async () => {
  const [text, made] = joined(DISKS.map((one) => createMemory(one)));
  const copy = shareCopy(faded(local, text, made));
  const file = await backup();
  await reject(EIGHT);
  const [command] = commandsOf((await put(file)).stdout);
  expect((await hippo(...command!)).status).toBe(0);
  await put(file);
  expect(readEntry(shared, copy.id)).toBeNull();
  expect(holdsText('disk eight')).toBe(false);
});

it('leaves out only the copy that was rejected in the global store', async () => {
  const mine = note(local, EIGHT);
  const copy = shareCopy(mine);
  const file = await backup();
  await reject(EIGHT, '--global');
  expect((await put(file)).stdout).toBe(
    'Put back 1 note of alder.\nLeft out 1 note that was forgotten or rejected since.\n',
  );
  expect([readEntry(local, mine.id)?.content, readEntry(shared, copy.id)]).toEqual([EIGHT, null]);
});

it('names no global note that the import never took, under the id of its pulled copy', async () => {
  writeEntry(local, note(shared, EIGHT));
  shareCopy(note(local, 'the printer needs a badge'));
  const file = await backup();
  await reject(EIGHT);
  const { status, stdout } = await put(file);
  expect(status).toBe(0);
  expect(stdout).not.toContain('--global');
});

it.each<[string, () => MemoryEntry]>([
  ['a joined note', () => shareCopy(note(local, ...joined(disks())))],
  [
    'a fact',
    () => {
      const made = { extractedFrom: note(local, EIGHT, { kind: 'raw' }).id, dagLevel: 1 } as const;
      const { created } = note(local, FACT, made);
      return note(shared, FACT, { ...made, created, source: 'shared:alder' });
    },
  ],
])('names the shared copy of %s when the global store rejected the text', async (_name, seedCopy) => {
  const { id } = seedCopy();
  const file = await backup();
  await reject(EIGHT, '--global');
  const [command, ...more] = commandsOf((await put(file)).stdout);
  expect([command, more]).toEqual([['reject', id, '--reason', 'rejected before', '--global'], []]);
  expect((await hippo(...command!)).status).toBe(0);
  expect(readEntry(shared, id)).toBeNull();
});

it('names a joined note of a project that was removed with --global', async () => {
  const rows = DISKS.map((text) => note(shared, text));
  const [pair] = joined(rows.slice(0, 2));
  const ids = [note(shared, ...joined(rows)), note(shared, pair, { source: 'shared:alder' })].map(({ id }) => id);
  const { backup: file } = JSON.parse((await remove('--global', '--apply', '--json')).stdout);
  await reject(EIGHT, '--global');
  const commands = commandsOf((await put(file, '--global')).stdout);
  expect(commands).toEqual(ids.map((id) => ['reject', id, '--reason', 'rejected before', '--global']));
  for (const command of commands) expect((await hippo(...command)).status).toBe(0);
  expect(holdsText('disk eight')).toBe(false);
});

it.each(['before the import', 'after an import'])('puts all back once the rejection is lifted %s', async (when) => {
  const rows = disks();
  const copies = rows.map(shareCopy);
  note(local, ...joined(rows));
  note(shared, ...joined(copies.slice(1)));
  const before = idsWithout('');
  const file = await backup();
  const digest = /Rejected \[(\w+)/.exec((await reject(EIGHT)).stdout)![1]!;
  if (when === 'after an import') expect(commandsOf((await put(file)).stdout)).toHaveLength(2);
  expect((await hippo('unreject', digest)).status).toBe(0);
  const { stdout } = await put(file);
  expect(stdout).toMatch(/^Put back \d notes? of alder and \d cop(y|ies) in the global store\.\n/);
  expect(commandsOf(stdout)).toEqual([]);
  expect(idsWithout('')).toEqual(before);
});

it('takes no mark of another removal for a rejection by a person', async () => {
  const lesson = 'always run the alder checks before a release';
  const rows = [lesson, DISKS[0]!].map((text) => note(shared, text, { source: 'git-learn' }));
  const { id } = note(shared, ...joined(rows));
  const { backup: file } = JSON.parse((await remove('--global', '--apply', '--json')).stdout);
  onHandle(shared, (db) => db.exec('DELETE FROM rejected_values'));
  note(shared, lesson, { source: 'git-learn', originProject: 'birch' });
  expect((await hippo('projects', 'remove', 'birch', '--global', '--apply')).status).toBe(0);
  const { stdout } = await put(file, '--global');
  expect(stdout).toContain('Left out 1 note');
  expect(commandsOf(stdout)).toEqual([]);
  expect(readEntry(shared, id)?.id).toBe(id);
});

it.each([
  ['quarantine_reject', 'digest'],
  ['conflict_resolve', 'rejectedDigest'],
])('reads the rejection in a log row of %s too', async (op, key) => {
  const { id } = note(local, ...joined(disks()));
  const file = await backup();
  await reject(EIGHT);
  onHandle(local, (db) =>
    db
      .prepare(`UPDATE audit_log SET op=?, metadata_json=json_object(?, json_extract(metadata_json, '$.digest'))
        WHERE op='reject_value'`)
      .run(op, key),
  );
  expect(commandsOf((await put(file)).stdout)).toEqual([['reject', id, '--reason', 'rejected before']]);
});

it("names no newer note that a person wrote in the rejected note's place", async () => {
  const newer = note(local, 'the alder build keeps its cache in memory', { id: 'mem_ffffffffffff' });
  note(local, EIGHT, { supersededBy: newer.id });
  const file = await backup();
  await reject(EIGHT);
  expect((await put(file)).stdout).toBe(
    'Put back 1 note of alder.\nLeft out 1 note that was forgotten or rejected since.\n',
  );
});

it('names no joined note whose text a person has replaced', async () => {
  const [text, made] = joined(disks());
  const { id } = note(local, text, made);
  const file = await backup();
  await reject(EIGHT);
  note(local, 'the alder cache sits on two disks', { id });
  expect(commandsOf((await put(file)).stdout)).toEqual([]);
});

it('counts what would hold a rejected text in a dry run, and writes nothing', async () => {
  note(local, ...joined(disks()));
  const file = await backup();
  await reject(EIGHT);
  const before = snapshot();
  const { stdout } = await put(file, '--dry-run');
  expect(stdout).toContain('1 note would hold a text that was rejected since, or was made from one.\n');
  expect(commandsOf(stdout)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

it('keeps every text of a removal, a rejection and an import out of the log', async () => {
  note(local, ...joined(disks().map(shareCopy)));
  const file = await backup();
  await reject(EIGHT);
  await put(file);
  for (const root of [local, shared]) {
    const rows = onHandle(root, (db) => db.prepare("SELECT metadata_json FROM audit_log WHERE op <> 'recall'").all());
    expect(JSON.stringify(rows)).not.toContain('the alder build');
  }
});
