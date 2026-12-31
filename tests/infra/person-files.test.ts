import { copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeRuleBook, takeRulePageLock } from '../../src/infra/rule-page-file.js';
import { cleanPersonFiles, findPersonFiles } from '../../src/infra/files/person-files.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { handleForget } from '../../src/surface/cli/curate.js';
import { handleSleep } from '../../src/surface/cli/sleep.js';
import { personFileStore } from '../../src/surface/open-store.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { deleteEntry } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { onHandle } from '../_helpers/test-session.js';

const NAME = 'Anouk Verhaeghe';
const SAID = `ask ${NAME} about the invoices`;
const { writeEntry, sqliteStore } = sessionPerTest();

beforeEach(() => {
  vi.stubEnv('HIPPO_HOME', makeRoot('person-files-home', { init: false }));
});

const query = async (folder: string) => ({
  folder,
  tenantId: 'default',
  names: [NAME],
  store: await personFileStore(folder, 'default'),
});

const put = (root: string, file: string, text: string): string => {
  const full = join(root, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
};

const run = (root: string, sql: string, ...values: string[]): void => {
  onHandle(root, (db) => {
    db.prepare(sql).run(...values);
  });
};

const backupOf = (root: string): string => {
  const file = join(root, 'backups', 'hippo-repair.db');
  mkdirSync(dirname(file), { recursive: true });
  onHandle(root, (db) => db.prepare('VACUUM INTO ?').run(file));
  return file;
};

/** A note saved with the name, then changed in the database alone, as a delete leaves it. */
function staleNote(root: string): string {
  const note = createMemory(SAID);
  writeEntry(root, note);
  run(root, 'UPDATE memories SET content = ? WHERE id = ?', 'ask [removed] about the invoices', note.id);
  return `episodic/${note.id}.md`;
}

/** One project's page that names the person in a note, a line and a dropped line. */
const pageOf = (project: string, n: number): RulePage => ({
  version: 1,
  readTo: null,
  nextId: 2,
  notes: [{ id: 1, rule: SAID, applies: 'always', at: '2026-01-02', project, quote: SAID }],
  page: { builtAt: '2026-01-02', joinedTo: '', lines: [{ n, text: SAID, project, from: [1] }] },
  dropped: [{ text: SAID, at: '2026-01-02' }],
});

const rulePages = (root: string): string => {
  const pages = { shop: pageOf('shop', 1), desk: pageOf('desk', 2) };
  const droppedBefore = [{ text: SAID, at: '2026-01-02' }];
  writeRuleBook(root, { version: 2, pages, nextLine: 3, readTo: null, droppedBefore });
  return 'rule-page.json';
};

const snapshot = async (root: string): Promise<string> => {
  const task = { task: 'invoices', summary: SAID, nextStep: 'send them' };
  await sqliteStore(root).sessions.save('default', 'snapshot', task, null);
  run(root, 'UPDATE task_snapshots SET summary = ?', 'ask [removed]');
  return 'buffer/active-task.md';
};

const trail = async (root: string): Promise<string> => {
  const event = { sessionId: 'sess-1', eventType: 'note', content: SAID };
  await sqliteStore(root).sessions.save('default', 'event', event);
  run(root, 'UPDATE session_events SET content = ?', 'ask [removed]');
  return 'buffer/recent-session.md';
};

const backup = (root: string): string => {
  const note = createMemory(SAID);
  writeEntry(root, note);
  backupOf(root);
  deleteEntry(root, note.id);
  return 'backups/hippo-repair.db';
};

const plain =
  (file: string, text: string = SAID) =>
  (root: string): string => {
    put(root, file, text);
    return file;
  };

type Plant = (root: string) => string | Promise<string>;

it.each<[string, 'delete' | 'rewrite', Plant]>([
  ['a mirror', 'rewrite', staleNote],
  ['a conflict file', 'rewrite', plain('conflicts/conflict_9.md')],
  ['the active-task file', 'rewrite', snapshot],
  ['the recent-session file', 'rewrite', trail],
  ['the rule pages', 'rewrite', rulePages],
  ['the one rule page of an older hippo', 'rewrite', plain('rule-page.json', JSON.stringify(pageOf('shop', 1)))],
  ['the copy of an old rule page', 'delete', plain('backups/rule-page-1.json', JSON.stringify(pageOf('shop', 1)))],
  ['index.json', 'rewrite', plain('index.json', JSON.stringify({ entries: { a: { tags: [NAME] } } }))],
  ['a log', 'delete', plain('logs/last-sleep.log')],
  ['a set-aside spool file', 'delete', plain('compactions-spool/1.a3.bad')],
  ['a half-written spool file', 'delete', plain('compactions-spool/1.json.tmp')],
  ['an imported embeddings file', 'delete', plain('embeddings.json.imported-1')],
  ['a corrupt workspace list', 'delete', plain('workspaces.json.corrupt-1', `{"${NAME}`)],
  ['a JSON value with an escape', 'delete', plain('logs/a.log', '{"who":"Anouk\\u0020Verhaeghe"}')],
  ['a backup', 'delete', backup],
])('each file under Files is clean: %s', async (_kind, fate, plant) => {
  const root = makeRoot('person-files');
  const file = await plant(root);
  const bystander = put(root, 'logs/other.log', 'nothing about anyone');

  expect(findPersonFiles(await query(root))).toEqual([{ file, fate }]);
  expect(cleanPersonFiles(await query(root))).toEqual({ cleaned: [{ file, fate }], left: [] });

  const full = join(root, file);
  expect(existsSync(full)).toBe(fate === 'rewrite' && !file.startsWith('conflicts/'));
  expect(existsSync(full) ? readFileSync(full, 'utf8') : '').not.toContain('Anouk');
  expect(existsSync(bystander)).toBe(true);
});

it('the copy of an older rule page never holds the name, also from a line that the move takes off', async () => {
  const root = makeRoot('person-files');
  const at = '2026-01-02';
  const note = (id: number, project: string) => ({
    id,
    rule: 'ship it',
    applies: 'always',
    at,
    project,
    quote: 'ship',
  });
  // The line has notes of two projects, so the move takes it off, and no note names the person.
  const page = { builtAt: at, joinedTo: at, lines: [{ n: 1, text: SAID, project: 'shop', from: [1, 2] }] };
  const notes = [note(1, 'shop'), note(2, 'desk')];
  put(root, 'rule-page.json', JSON.stringify({ version: 1, readTo: at, nextId: 3, notes, page, dropped: [] }));

  expect(cleanPersonFiles(await query(root))).toEqual({
    cleaned: [{ file: 'rule-page.json', fate: 'rewrite' }],
    left: [],
  });

  for (const file of ['rule-page.json', 'backups/rule-page-1.json']) {
    expect(readFileSync(join(root, file), 'utf8'), file).not.toContain('Anouk');
  }
});

it('a copy of an older rule page that would hold the name in a project name is not kept', async () => {
  const root = makeRoot('person-files');
  put(root, 'rule-page.json', JSON.stringify(pageOf(`${NAME}/shop`, 1)));

  cleanPersonFiles(await query(root));

  expect(existsSync(join(root, 'backups/rule-page-1.json'))).toBe(false);
});

it('a backup that an older hippo made, with fewer columns and tables, goes too', async () => {
  const root = makeRoot('person-files');
  const file = backupOf(root);
  const old = new DatabaseSync(file);
  old.exec(`DROP TABLE dormant_memories; DROP TABLE memories;
    CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL)`);
  old.prepare('INSERT INTO memories (id, content) VALUES (?, ?)').run('mem_old', SAID);
  old.close();

  expect(cleanPersonFiles(await query(root)).left).toEqual([]);
  expect(existsSync(file)).toBe(false);
});

it('a note file with the name and no row goes', async () => {
  const root = makeRoot('person-files');
  const orphan = put(root, 'semantic/mem_gone.md', SAID);

  cleanPersonFiles(await query(root));

  expect(existsSync(orphan)).toBe(false);
});

it('a crash after the commit and before the text files: the second run cleans the files', async () => {
  const root = makeRoot('person-files');
  const mirror = join(root, staleNote(root));
  const log = put(root, 'logs/last-sleep.log', SAID);

  expect(cleanPersonFiles(await query(root)).left).toEqual([]);
  expect(cleanPersonFiles(await query(root))).toEqual({ cleaned: [], left: [] });

  expect(readFileSync(mirror, 'utf8')).toContain('[removed]');
  expect(existsSync(log)).toBe(false);
});

it('the look counts a spool file that holds the name and does not import it', async () => {
  const root = makeRoot('person-files');
  const body = JSON.stringify({ sessionId: 's', summary: SAID, at: '2026-01-02T00:00:00Z', items: [] });
  const file = put(root, 'compactions-spool/1767312000000-0a1b2c3d.json', body);

  const found = findPersonFiles(await query(root));

  expect(found).toEqual([{ file: 'compactions-spool/1767312000000-0a1b2c3d.json', fate: 'named' }]);
  expect(readFileSync(file, 'utf8')).toBe(body);
  expect(onHandle(root, (db) => db.prepare('SELECT count(*) AS n FROM compactions').get())).toEqual({ n: 0 });
});

it('a file under a lock does not stop the rest, and the result names it', async () => {
  const root = makeRoot('person-files');
  rulePages(root);
  const log = put(root, 'logs/last-sleep.log', SAID);
  const held = takeRulePageLock(root).take;
  if (held.kind !== 'taken') throw new Error('the lock was not free');

  const result = cleanPersonFiles(await query(root));
  held.lock.release();

  expect(result.left).toEqual([{ file: 'rule-page.json', fate: 'rewrite' }]);
  expect(existsSync(log)).toBe(false);
});

it('a second company on the same store: its backup and its files stay', async () => {
  const root = makeRoot('person-files');
  const theirs = createMemory(SAID, { tenantId: 'other' });
  writeEntry(root, theirs);
  const copy = backupOf(root);
  const session = put(root, 'buffer/active-task.other.md', SAID);

  const result = cleanPersonFiles(await query(root));

  expect(result).toEqual({ cleaned: [], left: [] });
  expect([copy, session, join(root, `episodic/${theirs.id}.md`)].filter(existsSync)).toHaveLength(3);
});

it('chat summaries of two companies: each keeps its own, and a cut-off one is only named', async () => {
  const root = makeRoot('person-files');
  writeEntry(root, createMemory('the other company', { tenantId: 'other' }));
  const text = (tenantId: string) => JSON.stringify({ tenantId, sessionId: 's', summary: SAID });
  for (const file of ['1.a3.bad', '1.json']) put(root, `compactions-spool/theirs-${file}`, text('other'));
  put(root, 'compactions-spool/ours-1.a3.bad', text('default'));
  put(root, 'compactions-spool/cut-1.json.tmp', text('other').slice(0, -2));

  expect(cleanPersonFiles(await query(root))).toEqual({
    cleaned: [{ file: 'compactions-spool/ours-1.a3.bad', fate: 'delete' }],
    left: [{ file: 'compactions-spool/cut-1.json.tmp', fate: 'named' }],
  });
});

it('a backup in a home folder with no database goes', async () => {
  const root = makeRoot('person-files');
  writeEntry(root, createMemory(SAID));
  const home = makeRoot('person-files-bare', { init: false });
  const copy = put(home, 'backups/hippo-repair.db', '');
  copyFileSync(backupOf(root), copy);

  expect(cleanPersonFiles(await query(home)).left).toEqual([]);
  expect(existsSync(copy)).toBe(false);
});

it('a backup of a store that holds two companies is only named', async () => {
  const root = makeRoot('person-files');
  writeEntry(root, createMemory(SAID));
  writeEntry(root, createMemory('the other company', { tenantId: 'other' }));
  const copy = backupOf(root);

  const { left } = cleanPersonFiles(await query(root));

  expect(left.map(({ fate }) => fate)).toContain('named');
  expect(existsSync(copy)).toBe(true);
});

it('the undo files and the live database are neither searched nor counted', async () => {
  const root = makeRoot('person-files');
  writeEntry(root, createMemory('nothing here'));
  put(root, 'undo/2026-01-01/1.json', SAID);

  expect(findPersonFiles(await query(root))).toEqual([]);
});

describe('an undo file older than 7 days goes', () => {
  const seed = () => {
    const { root } = makeStore('person-files-undo');
    const home = String(process.env.HIPPO_HOME);
    const old = put(home, 'undo/2026-01-01/1.json', '{}');
    const fresh = put(home, 'undo/2026-01-02/1.json', '{}');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    return { root, old, fresh };
  };
  const context = (hippoRoot: string, args: string[]) => ({ hippoRoot, tenantId: 'default', args, flags: {} });

  // The daily job runs `hippo sleep`, so the sleep case covers it.
  it.each<[string, (root: string) => Promise<void>]>([
    ['at a sleep that fails later', (root) => handleSleep(context(join(root, 'no-store'), []))],
    ['at a forget that fails later', (root) => handleForget(context(root, ['mem_absent']))],
  ])('%s', async (_when, command) => {
    const { root, old, fresh } = seed();

    const { status } = await runInProcess(() => command(root));

    expect(status).not.toBe(0);
    expect([existsSync(old), existsSync(fresh)]).toEqual([false, true]);
  });

  it('and an undo folder that cannot be read does not stop the command', async () => {
    const { root } = makeStore('person-files-undo');
    put(String(process.env.HIPPO_HOME), 'undo', 'not a folder');
    const note = createMemory('to be forgotten');
    writeEntry(root, note);

    const { status, stdout } = await runInProcess(() => handleForget(context(root, [note.id])));

    expect(status).toBe(0);
    expect(stdout).toContain(`Forgot ${note.id}`);
  });
});
