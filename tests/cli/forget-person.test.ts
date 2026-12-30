// `hippo forget --person` and `--undo` over a home store and two projects, with a made-up person at the terminal.
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { getMeta, META_KEY, setMeta } from '../../src/db/meta.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { amendUndoFile, readUndoFile, undoFolder, writeUndoFile } from '../../src/host/undo-file.js';
import { takeFileLock } from '../../src/host/file-lock.js';
import { takeRulePageLock, writeRulePage } from '../../src/infra/rule-page-file.js';
import { handleForget } from '../../src/surface/cli/curate.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { plantRow } from '../_helpers/person-plants.js';
import { NAME, NAMED, personWorld, type Flags } from '../_helpers/person-world.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { onHandle } from '../_helpers/test-session.js';

const { world, writeEntry, add, texts, allTexts, hippoForget, forget, undo, undoFiles } = personWorld();

/** Makes the delete throw in one store with an error that is not "busy", as a stop does. */
const breakStore = (root: string): void =>
  onHandle(root, (db) =>
    db.exec(`CREATE TRIGGER stop_here BEFORE DELETE ON memories BEGIN SELECT RAISE(ABORT, 'stop'); END`),
  );
/** The home folder's rule page with one rule. */
const rulePage = (note: { rule?: string; project?: string }): void =>
  writeRulePage(world.home, {
    version: 1,
    readTo: null,
    nextId: 2,
    notes: [{ id: 1, rule: 'ship small', applies: 'always', at: '2026-01-02', project: null, quote: 'so', ...note }],
    page: null,
    dropped: [],
  });
const damage = (root: string): void => writeFileSync(join(root, 'hippo.db'), 'this is no database '.repeat(400));
const mendStore = (root: string): void => onHandle(root, (db) => db.exec('DROP TRIGGER stop_here'));

describe('the look and the question', () => {
  it('the look lists what goes and what stays, and a name that is typed deletes it in each folder', async () => {
    add(world.shop, NAMED);
    add(world.desk, `ask ${NAME} about the refund`);
    add(world.home, `${NAME} runs the billing desk`);
    onHandle(world.shop, (db) => plantRow(db, 'customer_notes', { tenant_id: 'default', customer: NAME }));

    const { status, stdout, asked } = await forget();

    expect(status).toBe(0);
    expect(asked).toHaveLength(1);
    expect(stdout).toContain('This name is in 4 places. Nothing is changed.');
    expect(stdout).toContain('… 1 more note (--all shows them)');
    expect(stdout).toContain('Stays, without the name\n  1 customer note');
    expect(stdout).toContain('✓ 3 notes deleted, here and in the global store');
    expect(stdout).toContain('✓ The name is out of 1 record');
    expect(stdout).toContain('✓ Hippo searched again: 0 places left to clean');
    expect(allTexts()).toEqual([[], [], []]);
  });

  it('--all lists each note', async () => {
    const rows = [1, 2, 3].map((n) => add(world.shop, `${NAMED} ${n}`));

    const { stdout } = await forget({ all: true }, '');

    expect(rows.filter((row) => stdout.includes(row.id))).toHaveLength(3);
    expect(stdout).not.toContain('--all shows them');
  });

  it.each([
    ['a wrong name', 'Anouk Peeters'],
    ['no answer', ''],
  ])('%s typed at the question changes nothing', async (_, answer) => {
    add(world.shop, NAMED);

    const { status, stdout } = await forget({}, answer);

    expect(status).toBe(1);
    expect(stdout).toContain('Nothing is changed.');
    expect(texts(world.shop)).toEqual([NAMED]);
    expect(undoFiles()).toEqual([]);
  });

  it.each([
    ['HIPPO_SESSION_ID', 'ses_1'],
    ['CLAUDE_CODE_SESSION_ID', 'cc_1'],
  ])('an agent session can look but not delete, and not undo; the refusal names %s', async (variable, value) => {
    add(world.shop, NAMED);
    await forget();
    add(world.shop, NAMED + ' again');
    vi.stubEnv(variable, value);
    // The real terminal check, so the variable decides.
    const command = (flags: Flags) =>
      runInProcess(() => handleForget({ hippoRoot: world.shop, tenantId: 'default', args: [], flags }));

    const [look, back] = [await command({ person: NAME }), await command({ undo: true })];

    expect([look.status, back.status]).toEqual([1, 1]);
    expect(look.stdout).toContain('This name is in 1 place.');
    expect(look.stdout).toContain(`! Only a person can delete. Open a terminal and type:\n  hippo forget --person`);
    for (const { stdout } of [look, back]) expect(stdout).toContain(`${variable} is set here`);
    expect(texts(world.shop)).toEqual([`${NAMED} again`]);
  });

  it('a name that is nowhere: no question, no undo folder, exit 0', async () => {
    add(world.shop, 'the staging box restarts at night');

    const { status, stdout, asked } = await forget();

    expect([status, asked, undoFiles()]).toEqual([0, [], []]);
    expect(stdout).toContain('This name is in 0 places.');
  });

  it('a known project whose folder is gone: the look makes no folder and no store, and names it', async () => {
    rmSync(world.desk, { recursive: true });

    const { stdout } = await forget();

    expect(stdout).toContain(`${dirname(world.desk)}: hippo has no store there now, so it was not searched`);
    expect(existsSync(world.desk)).toBe(false);
  });

  it.each<[string, Flags, string[]]>([
    ['--person with an id', { person: NAME }, ['mem_1']],
    ['--person with --archive', { person: NAME, archive: true }, []],
    ['--person with --undo', { person: NAME, undo: true }, []],
    ['--undo with --also', { undo: true, also: ['Anouk'] }, []],
    ['--person with no name', { person: '' }, []],
    ['--keep with no value', { person: NAME, keep: true }, []],
    ['--also with a blank value', { person: NAME, also: [' '] }, []],
    ['--keep with an id that no store holds', { person: NAME, keep: ['mem_none'] }, []],
  ])('%s is refused and changes nothing', async (_, flags, args) => {
    add(world.shop, NAMED);

    const { status, asked } = await hippoForget(flags, NAME, args);

    expect([status, asked]).toEqual([1, []]);
    expect(texts(world.shop)).toEqual([NAMED]);
  });
});

describe('--also and --keep', () => {
  it.each(['also', 'keep', 'all'])('--%s without --person is refused, so the note stays', async (flag) => {
    const { id } = add(world.shop, NAMED);
    const command = { hippoRoot: world.shop, tenantId: 'default', args: [id], flags: { [flag]: true } };

    const { status, stderr } = await runInProcess(() => handleForget(command));

    expect([status, stderr]).toEqual([1, expect.stringContaining(`--${flag} goes only with --person`)]);
    expect(texts(world.shop)).toEqual([NAMED]);
  });

  it('each --also name and each --keep id counts, not only the last one', async () => {
    const kept = [add(world.shop, NAMED), add(world.shop, `${NAMED} too`)];
    add(world.shop, 'anouk.verhaeghe@example.com wrote');
    add(world.shop, 'the badge of A. Vhg is lost');

    await forget({ also: ['A. Vhg', 'nobody at all'], keep: kept.map((row) => row.id) });

    expect(texts(world.shop)).toEqual(kept.map((row) => row.content));
  });

  it('--keep, and the same command again: nothing to delete, no question', async () => {
    const kept = add(world.shop, NAMED);
    add(world.shop, `${NAMED} too`);
    await forget({ keep: [kept.id] });

    const again = await forget({ keep: [kept.id] });

    expect([again.status, again.asked]).toEqual([0, []]);
    expect(again.stdout).toContain('1 note that you kept with --keep');
  });

  it('team notes of a given id stay without it, its personal note is counted, and the reply says whose it is', async () => {
    add(world.shop, 'deploys run on tuesday', { owner: 'user:anouk' });
    add(world.shop, 'my own plan', { owner: 'user:anouk', scope: 'personal:private:user:anouk' });
    add(world.shop, `${NAME} is my friend`, { owner: 'user:birch', scope: 'personal:private:user:birch' });

    const { stdout } = await forget({ also: ['user:anouk'] });

    expect(stdout).toContain('✓ The id is out of 1 team note');
    expect(stdout).toContain('Saved by user:anouk\n  1 team note: stay, without the id');
    expect(stdout).toContain('1 personal note: stay. Only user:anouk can\n    delete them.');
    expect(stdout).toContain('  1 personal note of other people');
    expect(texts(world.shop)).toHaveLength(3);
    expect(loadAllEntries(world.shop, 'default').find((row) => row.content.startsWith('deploys'))!.owner).toBeNull();
    expect((await undo()).stdout).toContain('✓ The id is back on 1 team note.');
  });
});

describe('all folders', () => {
  /** A named note with a fact, both shared: the copy of the fact holds no name. */
  function sharedPair() {
    const note = add(world.shop, NAMED, { created: '2026-01-02T00:00:00.000Z' });
    const fact = add(world.shop, 'the cedar plan is liked', { extractedFrom: note.id, created: note.created });
    const copy = (row: MemoryEntry, source = 'shared:shop:2026-02-02T00:00:00.000Z') =>
      add(world.home, row.content, { source, created: row.created });
    return { note, fact, copy };
  }

  it('a copy in the global store goes too: one that holds the name, and the copy of a fact that does not hold it; the look lists both', async () => {
    const { note, fact, copy } = sharedPair();
    const copies = [copy(note), copy(fact)];

    const { stdout } = await forget({ all: true });
    for (const { id } of copies) expect(stdout).toContain(id);
    expect(allTexts()).toEqual([[], [], []]);
  });

  it('a joined note that names no source loses the text of each one that goes, also when many go', async () => {
    const tagged = Array.from({ length: 51 }, (_, n) =>
      createMemory(`the lamp ${n} is red`, { tags: ['anouk-verhaeghe'] }),
    );
    batchWriteAndDeleteInFolder(world.shop, tagged, []);
    const parts = [tagged[7]!.content, 'the staging box restarts at night', 'billing runs on tuesday'];
    add(world.shop, mergedText(mergedHeader(3), parts), { source: 'consolidation', confidence: 'observed' });

    await forget();

    expect(texts(world.shop).join()).toContain('the staging box restarts at night');
    expect(texts(world.shop).join()).not.toContain('lamp');
  });

  it('a joined note that a project pulled loses only the text with the name, in both stores, also when the run goes on', async () => {
    const lines = [NAMED, 'the cedar deploy needs two approvals'];
    const both = { ...createMemory(mergedText(mergedHeader(2), lines)), source: 'consolidation' };
    for (const root of [world.home, world.shop, world.desk]) writeEntry(root, both);
    breakStore(world.shop);
    expect((await forget()).status).toBe(1);
    mendStore(world.shop);

    expect((await forget()).status).toBe(0);

    for (const [text, ...more] of allTexts()) {
      expect(more).toEqual([]);
      expect(text).toContain(lines[1]);
      expect(text).not.toContain(NAME);
    }
  });

  it('a note that goes in the global store goes in a project that pulled it, also with no name in its text', async () => {
    const note = add(world.home, NAMED);
    const fact = add(world.home, 'the cedar plan is liked', { extractedFrom: note.id });
    writeEntry(world.desk, { ...fact, extractedFrom: null });

    await forget();

    expect(allTexts()).toEqual([[], [], []]);
  });

  it('a promoted copy with no name in it stays and the reply names it', async () => {
    const { fact, copy } = sharedPair();
    const promoted = copy(fact, 'promoted:/work/shop');

    const { stdout } = await forget();

    expect(stdout).toContain(`Stays: ${promoted.id} in the global store, a copy that you promoted.`);
    expect(texts(world.home)).toEqual([fact.content]);
  });

  it('--keep of a shared copy: it stays in the global store and in a project that pulled it', async () => {
    const { note, copy } = sharedPair();
    const kept = copy(note);
    writeEntry(world.desk, kept);

    await forget({ keep: [kept.id] });

    expect(allTexts()).toEqual([[NAMED], [], [NAMED]]);
  });

  it('a stop after the global store and before the projects: the second run ends the work, and one `--undo` brings all back', async () => {
    const { note, fact, copy } = sharedPair();
    copy(note);
    copy(fact);
    add(world.desk, `ask ${NAME} about the refund`);
    const before = allTexts();
    breakStore(world.shop);
    const first = await forget();
    expect(first.status).toBe(1);
    expect(first.stdout).toContain('! Not finished. Done in 2 of 3 folders.');
    expect(first.stdout).toContain(`  ${dirname(world.shop)}: nothing is changed there. The error: stop`);
    expect(first.stdout).toContain('  undo files: ');
    expect(allTexts()).toEqual([[], before[1], []]);
    mendStore(world.shop);
    const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000);
    utimesSync(join(world.home, 'undo', undoFiles()[0]!), sixDaysAgo, sixDaysAgo);

    const second = await forget();
    expect(second.status).toBe(0);
    expect(allTexts()).toEqual([[], [], []]);
    expect(new Set(undoFiles().map(dirname)).size).toBe(1);
    const tomorrow = new Date(Date.now() + 86_400_000);
    const day = tomorrow.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
    expect(second.stdout).toContain(`Undo until ${day}:  hippo forget --undo`);

    expect((await undo()).status).toBe(0);
    expect(allTexts()).toEqual(before);
    expect(undoFiles()).toEqual([]);
  });

  it('a run that goes on does not take a note that the first part only changed', async () => {
    const above = add(world.home, 'deploys, in short', { tags: ['dag-summary'], dagLevel: 2, confidence: 'inferred' });
    add(world.home, NAMED, { dagParentId: above.id });
    const child = add(world.home, 'billing deploys run on tuesday', { dagParentId: above.id });
    add(world.shop, NAMED);
    breakStore(world.shop);
    expect((await forget()).status).toBe(1);
    mendStore(world.shop);

    await forget();

    expect(allTexts()).toEqual([[child.content], [], []]);
  });

  it('a stop before the text files: the second run cleans the files', async () => {
    const mirror = join(world.shop, 'episodic', `${add(world.shop, NAMED).id}.md`);
    await forget();
    mkdirSync(dirname(mirror), { recursive: true });
    writeFileSync(mirror, NAMED);
    const [file] = undoFiles();
    const at = join(world.home, 'undo', file);
    const { filesGone: _gone, ...stopped } = { ...readUndoFile(at), ended: false };
    rmSync(at);
    writeUndoFile(at, stopped);

    const second = await forget();

    expect(second.stdout).toContain('0 places left to clean');
    expect(existsSync(mirror)).toBe(false);
    expect(readUndoFile(at).ended).toBe(true);
  });

  it('a stop while the store file is written anew: the second run ends it', async () => {
    add(world.shop, NAMED);
    await forget();
    const [file] = undoFiles();
    amendUndoFile(join(world.home, 'undo', file!), { ended: false, filesGone: [] });
    const mark = () => onHandle(world.shop, (db) => getMeta(db, META_KEY.fileRewrite));
    onHandle(world.shop, (db) => setMeta(db, META_KEY.fileRewrite, 'started'));

    expect((await forget()).status).toBe(0);
    expect(mark()).toBe('done');
  });

  it('a look by an agent and a look with --keep leave a run open', async () => {
    const kept = add(world.shop, 'the badge is lost');
    add(world.shop, NAMED);
    await forget();
    const at = join(world.home, 'undo', undoFiles()[0]!);
    amendUndoFile(at, { ended: false, filesGone: [] });

    await forget({}, null);
    await forget({ keep: [kept.id] });

    expect(readUndoFile(at).ended).toBe(false);
  });

  it('the text file of a note that hippo made goes with it, also with no name in it', async () => {
    const above = add(world.shop, 'plans, in short', { tags: ['dag-summary'], dagLevel: 2, confidence: 'inferred' });
    add(world.shop, NAMED, { dagParentId: above.id });
    const files = () =>
      readdirSync(world.shop, { recursive: true, encoding: 'utf8' }).filter((file) => file.includes(above.id));
    expect(files()).toHaveLength(1);

    await forget();

    expect(files()).toEqual([]);
  });

  it('a note file with the name and no row goes', async () => {
    const orphan = join(world.shop, 'semantic', 'mem_gone.md');
    mkdirSync(dirname(orphan), { recursive: true });
    writeFileSync(orphan, NAMED);

    expect((await forget()).status).toBe(0);
    expect(existsSync(orphan)).toBe(false);
  });
});

describe('a store that cannot be used, or is not there', () => {
  it('a global store that refuses the delete: no project is changed, and the reply says so', async () => {
    add(world.home, NAMED);
    add(world.shop, NAMED);
    breakStore(world.home);

    const { status, stdout } = await forget();

    expect(status).toBe(1);
    expect(stdout).toContain('nothing is changed there, and no project is changed. The error: stop');
    expect(allTexts()).toEqual([[NAMED], [NAMED], []]);
  });

  it('a known project whose database is damaged: it is named before the question, and the other stores are cleaned', async () => {
    add(world.shop, NAMED);
    damage(world.desk);

    const { status, stdout } = await forget();

    expect(status).toBe(1);
    expect(stdout.split('✓')[0]).toContain(`! ${dirname(world.desk)} could not be searched: file is not a database`);
    expect(stdout).toContain('! Not finished. Done in 2 of 3 folders.');
    expect(texts(world.shop)).toEqual([]);
  });

  it('an undo that one store refuses: the others are back, its undo file stays, and the reply names it', async () => {
    add(world.shop, NAMED);
    add(world.desk, `${NAMED} too`);
    await forget();
    damage(world.desk);

    const { status, stdout } = await undo();

    expect(status).toBe(1);
    expect(stdout).toContain(`  ${dirname(world.desk)}: nothing is changed there. The error: `);
    expect([texts(world.shop), undoFiles().length]).toEqual([[NAMED], 1]);
  });

  it('a store file that another program keeps open: the reply says that it holds old bytes, and claims no clean search', async () => {
    add(world.shop, NAMED);
    const reader = new DatabaseSync(join(world.shop, 'hippo.db'));
    reader.exec('BEGIN; SELECT count(*) FROM memories');
    try {
      const { stdout } = await forget();
      expect(stdout).toContain(
        `! The store file still holds old bytes. The next sleep cleans it. (${dirname(world.shop)})`,
      );
      expect(stdout).not.toContain('places left to clean');
    } finally {
      reader.close();
    }
  }, 20_000);

  it('a home folder with no database: its log and its rule page are cleaned, and no store is made there', async () => {
    add(world.shop, NAMED);
    for (const name of readdirSync(world.home).filter((file) => file.startsWith('hippo.db'))) {
      rmSync(join(world.home, name));
    }
    const log = join(world.home, 'logs', 'last-sleep.log');
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, NAMED);
    rulePage({ rule: NAMED });
    const only = join(world.home, 'episodic', 'mem_file.md');
    mkdirSync(dirname(only), { recursive: true });
    writeFileSync(only, NAMED);

    const { status, stdout } = await forget();

    expect(status).toBe(0);
    expect(stdout).toContain('This name is in 3 places.');
    expect(stdout).toContain('Stays, without the name\n  1 rule page');
    expect(stdout).toContain('✓ The name is out of the rule page');
    expect(stdout).toContain('✓ Hippo searched again: 0 places left to clean');
    expect(stdout).toContain('the home folder: the file episodic/mem_file.md');
    expect([existsSync(log), existsSync(join(world.home, 'hippo.db'))]).toEqual([false, false]);
    expect(readFileSync(join(world.home, 'rule-page.json'), 'utf8')).not.toContain('Anouk');
    expect((await undo()).stdout).toContain('Not back: the name in the rule page.');
  });
});

describe('a delete that cannot do all of its work', () => {
  const stillOpen = ({ status, stdout }: { status: number; stdout: string }): void => {
    expect(stdout).toContain('1 place could not be cleaned yet.');
    expect(stdout).toContain('Not finished');
    expect(stdout).not.toContain('Hippo searched again');
    expect(status).toBe(1);
    const files = undoFiles().map((file) => readUndoFile(join(world.home, 'undo', file)));
    expect(files.map((file) => file.ended)).toEqual([false]);
  };
  const waiting = (): string => {
    const file = join(world.shop, 'compactions-spool', '1767225600000-0a1b2c3d.json');
    mkdirSync(dirname(file), { recursive: true });
    const text = { summary: `Memories for hippo\n- ${NAMED}`, items: [NAMED] };
    writeFileSync(
      file,
      JSON.stringify({ tenantId: 'default', sessionId: 's1', at: '2026-01-02T00:00:00.000Z', ...text }),
    );
    return file;
  };

  it('a chat summary that waits is saved first, so its note goes too and an undo brings it back', async () => {
    const file = waiting();

    const { status, stdout } = await forget();

    expect(stdout).toContain('1 chat summary that waits to be saved');
    expect([status, existsSync(file), texts(world.shop)]).toEqual([0, false, []]);
    await undo();
    expect(texts(world.shop).join()).toContain(NAME);
  });

  it('a chat summary that another program holds: the run is not finished', async () => {
    add(world.shop, NAMED);
    const file = waiting();
    const held = takeFileLock(join(dirname(file), 'replay.lock.db'));
    try {
      stillOpen(await forget());
    } finally {
      if (held.kind === 'taken') held.lock.release();
    }
    expect((await forget()).status).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('a rule page that another program holds: the run is not finished', async () => {
    add(world.shop, NAMED);
    rulePage({ rule: `ask ${NAME} first` });
    const held = takeRulePageLock(world.home).take;
    try {
      stillOpen(await forget());
    } finally {
      if (held.kind === 'taken') held.lock.release();
    }
    expect((await forget()).status).toBe(0);
    expect(readFileSync(join(world.home, 'rule-page.json'), 'utf8')).not.toContain(NAME);
  });

  it('a run whose end cannot be written still says what is deleted and where the undo files are', async () => {
    add(world.shop, NAMED);
    vi.spyOn(fs, 'utimesSync').mockImplementation(() => {
      throw new Error(`no space left for ${NAME}`);
    });
    syncBuiltinESMExports();
    try {
      const { status, stdout } = await forget();
      expect(stdout).toContain('✓ 1 note deleted');
      expect(stdout).toContain('  undo files: ');
      expect(stdout).toContain('The error: no space left for [removed]');
      expect(status).toBe(1);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    await undo();
    expect(texts(world.shop)).toEqual([NAMED]);
  });

  it('a stop at the second undo file: that store is unchanged, and `--undo` brings the first one back', async () => {
    add(world.home, NAMED);
    add(world.shop, `${NAMED} too`);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('2.json')) throw new Error('disk full');
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      expect((await forget()).status).toBe(1);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(allTexts()).toEqual([[], [`${NAMED} too`], []]);
    await undo();
    expect(allTexts()).toEqual([[NAMED], [`${NAMED} too`], []]);
  });
});

describe('what may stay is no work', () => {
  it('a name that stands only in a file that hippo writes again: the file is written again', async () => {
    const trail = join(world.shop, 'buffer', 'recent-session.md');
    mkdirSync(dirname(trail), { recursive: true });
    writeFileSync(trail, NAMED);

    const { status, stdout } = await forget();

    expect(stdout).toContain('1 text file that hippo writes again');
    expect(stdout).toContain('0 places left to clean');
    expect(status).toBe(0);
    expect(existsSync(trail) && readFileSync(trail, 'utf8').includes(NAME)).toBe(false);
  });

  it('a rule page with the name only in a folder path: named, and the same command again asks nothing', async () => {
    add(world.shop, NAMED);
    rulePage({ project: '/work/Anouk Verhaeghe' });

    const first = await forget();
    expect(first.stdout).toContain('✓ Hippo searched again: 0 places left to clean');
    expect(first.stdout).toContain('the global store: the file rule-page.json');
    const again = await forget();
    expect([again.status, again.asked]).toEqual([0, []]);
  });

  it('the file of a personal note of another person is counted with its row, and the reply never shows its id', async () => {
    add(world.shop, NAMED);
    const own = { owner: 'user:birch', scope: 'personal:private:user:birch' };
    const secret = add(world.shop, `${NAME} is my friend`, own);
    const mirror = join(world.shop, 'episodic', `${secret.id}.md`);
    mkdirSync(dirname(mirror), { recursive: true });
    writeFileSync(mirror, secret.content);

    const replies = [await forget(), await forget()].map(({ stdout }) => stdout);

    expect(replies.map((text) => text.includes('1 personal note of other people'))).toEqual([true, true]);
    expect(replies.filter((text) => text.includes(secret.id))).toEqual([]);
    expect(existsSync(mirror)).toBe(true);
  });
});

describe('--undo', () => {
  it('shows the name and the date and asks for the name; a wrong answer changes nothing', async () => {
    add(world.shop, NAMED);
    await forget();

    const wrong = await undo('Anouk');

    expect(wrong.stdout).toMatch(/This brings back what you deleted on \d+ \w+: Anouk Verhaeghe\./);
    expect(wrong.status).toBe(1);
    expect(texts(world.shop)).toEqual([]);
    const right = await undo();
    expect(right.stdout).toContain('✓ 1 note is back.');
    expect(texts(world.shop)).toEqual([NAMED]);
  });

  it('an undo file that cannot be read is named, and stands in front of no delete and no undo', async () => {
    add(world.shop, NAMED);
    await forget();
    const broken = join(world.home, 'undo', '2099-01-01T00-00-00.000', '1.json');
    mkdirSync(dirname(broken));
    writeFileSync(broken, `{"names":[${NAME}`);

    const { status, stdout, stderr } = await undo();

    expect(stdout).toContain(`! ${broken} cannot be read, so it is left out.`);
    expect(stderr).toContain(`${broken} cannot be read`);
    expect(stderr).not.toMatch(/anouk/i);
    expect([status, texts(world.shop)]).toEqual([0, [NAMED]]);
    const alone = await undo();
    expect([alone.status, alone.stdout]).toEqual([1, expect.stringContaining('No other delete to take back')]);
    expect((await forget()).status).toBe(0);
  });

  it('one damaged undo file of a run: the other stores are back, and the undo is not finished', async () => {
    add(world.shop, NAMED);
    add(world.desk, NAMED);
    await forget();
    const [broken] = undoFiles().sort();
    writeFileSync(join(world.home, 'undo', broken!), 'cut off');

    const { status, stdout } = await undo();

    expect([status, texts(world.shop).length + texts(world.desk).length]).toEqual([1, 1]);
    expect(stdout).toContain('Not finished. Done in 1 of 2 folders.');
    expect(undoFiles()).toEqual([broken]);
  });

  it('a note that each part of a run changed is back with its link: the last undo file is read first', async () => {
    const top = add(world.home, 'deploys, in short', { tags: ['dag-summary'], dagLevel: 2, confidence: 'inferred' });
    add(world.home, NAMED, { dagParentId: top.id });
    const child = add(world.home, 'billing deploys run on tuesday', { dagParentId: top.id });
    add(world.shop, NAMED);
    breakStore(world.shop);
    await forget();
    const sql = 'UPDATE memories SET content = ? WHERE id = ?';
    onHandle(world.home, (db) => db.prepare(sql).run(`${NAMED} on tuesday`, child.id));
    mendStore(world.shop);
    await forget();

    await undo();

    const rows = loadAllEntries(world.home, 'default');
    expect(rows.find((row) => row.id === child.id)?.dagParentId).toBe(top.id);
  });

  it('the end of a run gives its undo files no new age', async () => {
    add(world.shop, NAMED);
    await forget();
    const at = join(world.home, 'undo', undoFiles()[0]!);
    const old = new Date('2026-01-02T00:00:00.000Z');
    utimesSync(at, old, old);

    amendUndoFile(at, { ended: true, filesGone: [] });

    expect(statSync(at).mtime).toEqual(old);
  });

  it('a second `--undo` with no other undo folder does nothing and says so', async () => {
    add(world.shop, NAMED);
    await forget();
    await undo();

    const second = await undo();

    expect([second.status, second.asked]).toEqual([0, []]);
    expect(second.stdout).toContain('No delete to take back');
  });

  it('two ended deletes of the same person: the first `--undo` brings back only the last one, the second one brings back the older one', async () => {
    add(world.shop, NAMED);
    await forget();
    add(world.desk, `${NAMED} too`);
    await forget();
    expect(new Set(undoFiles().map(dirname)).size).toBe(2);

    await undo();
    expect(allTexts()).toEqual([[], [], [`${NAMED} too`]]);
    await undo();
    expect(allTexts()).toEqual([[], [NAMED], [`${NAMED} too`]]);
  });

  it('passes over the undo files of another command and of another company, and what is no folder', async () => {
    add(world.shop, NAMED);
    await forget();
    const later = (day: number) => join(undoFolder(world.home, new Date(Date.UTC(2100, 0, day))), '1.json');
    const file = { run: 'r', store: world.shop, tenant: 'default', names: ['Birch'], ended: false, changes: [] };
    writeUndoFile(later(1), { ...file, project: 'shop' });
    writeUndoFile(later(2), { ...file, tenant: 'acme' });
    symlinkSync(join(world.home, 'nowhere'), join(world.home, 'undo', '2200'), 'junction');

    const { stdout } = await undo();

    expect(stdout).not.toContain('Birch');
    expect(texts(world.shop)).toEqual([NAMED]);
    expect([later(1), later(2)].map((path) => existsSync(path))).toEqual([true, true]);
  });

  it('a store that is gone: it is named, nothing is made there, its undo file stays, and the other stores are back', async () => {
    add(world.shop, NAMED);
    add(world.desk, `${NAMED} too`);
    await forget();
    rmSync(world.desk, { recursive: true });

    const { status, stdout } = await undo();

    expect(status).toBe(1);
    expect(stdout).toContain(`${dirname(world.desk)} has no hippo store now.`);
    expect([texts(world.shop), existsSync(world.desk), undoFiles().length]).toEqual([[NAMED], false, 1]);
  });

  it('a half-done undo, then a run that goes on in that folder: the next `--undo` reads the files in the right order', async () => {
    add(world.home, NAMED);
    add(world.shop, `${NAMED} too`);
    add(world.desk, `${NAMED} at last`);
    const before = allTexts();
    breakStore(world.desk);
    expect((await forget()).status).toBe(1);
    mendStore(world.desk);
    // The store of the last file is away, so the undo ends in the home store alone.
    renameSync(world.shop, `${world.shop}.away`);
    expect((await undo()).status).toBe(1);
    renameSync(`${world.shop}.away`, world.shop);
    expect(allTexts()).toEqual([[NAMED], [], before[2]]);

    await forget();
    expect(new Set(undoFiles().map(dirname)).size).toBe(1);
    expect(undoFiles()).toHaveLength(3);
    await undo();

    expect(allTexts()).toEqual(before);
  });

  it('says which older copy and which rule page text did not come back', async () => {
    add(world.shop, NAMED);
    const copy = join(world.shop, 'backups', 'hippo-repair.db');
    mkdirSync(dirname(copy), { recursive: true });
    onHandle(world.shop, (db) => db.prepare('VACUUM INTO ?').run(copy));
    const db = new DatabaseSync(copy);
    db.exec('PRAGMA journal_mode = WAL');
    db.close();
    await forget({}, '');
    expect(readdirSync(dirname(copy))).toEqual(['hippo-repair.db']);

    const { stdout } = await forget();
    expect(stdout).toContain('✓ 1 older copy of the store deleted');
    expect(existsSync(copy)).toBe(false);

    expect((await undo()).stdout).toContain('Not back: 1 older copy of the store.');
  });
});

it('no error text, log line or audit row of a delete holds the name', async () => {
  add(world.shop, NAMED);
  breakStore(world.shop);
  const away = join(dirname(dirname(world.desk)), 'anouk-verhaeghe');
  mkdirSync(join(away, '.hippo'), { recursive: true, mode: 0o700 });
  writeFileSync(join(away, '.hippo', 'hippo.db'), 'no database', { mode: 0o600 });
  registerWorkspace(world.home, away);

  const first = await forget();
  expect(first.stdout.split('Not finished')[1]!.replaceAll(`${sep}anouk-verhaeghe`, '')).not.toMatch(/anouk/i);
  expect(first.stderr).toContain('could not search');
  expect(first.stderr).not.toMatch(/anouk/i);
  rmSync(away, { recursive: true });
  mendStore(world.shop);
  await forget();

  const rows = onHandle(world.shop, (db) => db.prepare('SELECT * FROM audit_log').all());
  expect(JSON.stringify(rows)).not.toContain('Anouk');
  expect(readFileSync(join(world.home, 'undo', undoFiles()[0]!), 'utf8')).toContain(NAME);
});
