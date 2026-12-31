// A forgotten note's words leave hippo.db: its tables, both search indexes, its free space and the write-ahead log.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  forget,
  memoryInvalidate,
  reject,
  remember,
  retrieve,
  shareToGlobal,
  sleepWholeStore,
  supersede,
} from '../../src/api/index.js';
import { forgetPerson } from '../../src/api/memories/forget-person.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { writePidfile } from '../../src/surface/server/server-detect.js';
import { mergeFtsIndex } from '../../src/db/fts-index.js';
import { markRewriteDue } from '../../src/db/old-text.js';
import { removalLines } from '../../src/surface/render/also-removed.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeEnv } from '../_helpers/cli-env.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { boundPort } from '../_helpers/listen.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, sessionDb, writeEntry } = sessionPerTest();

// Each note has letters of its own, so a piece of one is a piece of no other text in the store.
const SECRETS = ['бвгджз', 'клмнпр', 'стфхцч', 'шщъыьэ'];
const KEPT = ['the kettle is blue', 'deploys run from the release branch', 'port 8080 serves the staging site'];

/** The three-letter pieces of `secret` still in the store's files. An index page can hold a piece without its first
 * byte, which it shares with the piece before it. */
function piecesLeft(root: string, secret: string): string[] {
  const file = getHippoDbPath(root);
  const bytes = [file, `${file}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path));
  const pieces = Array.from({ length: secret.length - 2 }, (_, i) => secret.slice(i, i + 3));
  return pieces.filter((piece) => bytes.some((held) => held.includes(Buffer.from(piece).subarray(1))));
}

it('no word and no part of a word of a forgotten note is left, whatever was done with the note before', async () => {
  const doing = ['save', 'save again', 'reword', 'recall', 'sleep', 'forget', 'forget'] as const;
  await forAll(1, 8, arr(both(pick(doing), int(0, SECRETS.length - 1)), 6, 14), async (steps) => {
    const root = makeRoot('forgotten-steps');
    const ctx = apiCtx(root);
    const live = new Map<number, ReturnType<typeof createMemory>>();
    const gone = new Set<number>();
    for (const content of KEPT) writeEntry(root, createMemory(content));
    const left = () => [...gone].flatMap((n) => piecesLeft(root, SECRETS[n]!));
    for (const [what, n] of [...steps, ['save', 0], ['save again', 0], ['forget', 0], ['sleep', 0]] as const) {
      const row = live.get(n);
      if (what === 'save' && !row && !gone.has(n)) live.set(n, createMemory(`note ${n} says ${SECRETS[n]} twice`));
      if (what === 'save again' && row) live.set(n, { ...row, tags: [...row.tags, `seen-${row.tags.length}`] });
      if (what === 'reword' && row) live.set(n, { ...row, content: `${row.content}, ${SECRETS[n]} again` });
      if (live.get(n) !== row) writeEntry(root, live.get(n)!);
      if (what === 'recall') await retrieve(ctx, { query: 'which note says it twice' });
      if (what === 'sleep') await sleepWholeStore(ctx, { noShare: true });
      if (what === 'forget' && row) {
        expect(piecesLeft(root, SECRETS[n]!)).not.toEqual([]);
        await forget(ctx, row.id);
        live.delete(n);
        gone.add(n);
      }
      expect(left(), `after ${what} ${n}`).toEqual([]);
    }
    expect(gone.has(0)).toBe(true);
  });
});

it('a store of a few long notes keeps no part of the third one that goes', async () => {
  const root = makeRoot('forgotten-few-notes');
  const ctx = apiCtx(root);
  const save = async (words: number, secret = '') => {
    const hex = createHash('shake256', { outputLength: words * 4 })
      .update(`${words}`)
      .digest('hex');
    return (await remember(ctx, { content: `${secret} ${hex.match(/.{8}/g)!.join(' ')}` })).id;
  };
  const [first, second] = [await save(287), await save(105)];
  await save(148);
  await forget(ctx, second);
  await save(228);
  await forget(ctx, first);

  await forget(ctx, await save(342, SECRETS[0]));

  expect(piecesLeft(root, SECRETS[0]!)).toEqual([]);
});

it('a note that another session saves in the pause of the merge brings no rebuild of a whole index', async () => {
  const root = makeRoot('forgotten-pause');
  for (const content of KEPT) writeEntry(root, createMemory(content));
  const statements: string[] = [];
  const { exec } = DatabaseSync.prototype;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    statements.push(sql);
    exec.call(this, sql);
  });
  onTestFinished(() => void vi.restoreAllMocks());
  let saved = 0;
  const pause = async () => {
    writeEntry(root, createMemory(`note ${++saved} from another session`));
  };

  await mergeFtsIndex(sessionDb(root), { holdMs: 0, clock: () => performance.now(), pause });

  expect(saved).toBeGreaterThan(0);
  expect(statements.filter((sql) => sql.includes("'rebuild'"))).toEqual([]);
});

it('a rejected value and a text of many pages leave no part either', async () => {
  const root = makeRoot('forgotten-pages');
  const long = createMemory(`${SECRETS[0]} opens the east wing. `.repeat(3000));
  const short = createMemory(`the vault code is ${SECRETS[1]}`);
  for (const row of [createMemory(KEPT[0]!), long, short]) writeEntry(root, row);

  await forget(apiCtx(root), long.id);
  await reject(apiCtx(root), { value: short.content, reason: 'wrong' });

  expect([piecesLeft(root, SECRETS[0]!), piecesLeft(root, SECRETS[1]!)]).toEqual([[], []]);
});

it.each([
  ['forget', (ctx: FullContext, id: string) => forget(ctx, id)],
  ['supersede', (ctx: FullContext, id: string) => supersede(ctx, id, KEPT[1]!)],
  [
    'a decision that replaces it',
    (ctx: FullContext, id: string) =>
      objectCreate(ctx, 'decision', { decisionText: KEPT[1]!, weakensMemoryId: parseMemoryId(id) }),
  ],
])('the copy that hippo shared to the global store leaves no part there on %s', async (_how, take) => {
  const home = makeRoot('forgotten-copy-global');
  vi.stubEnv('HIPPO_HOME', home);
  onTestFinished(() => void vi.unstubAllEnvs());
  const ctx = apiCtx(makeRoot('forgotten-copy'));
  const row = createMemory(`the vault code is ${SECRETS[0]}`);
  writeEntry(ctx.hippoRoot, row);
  writeEntry(home, createMemory(KEPT[0]!));
  await shareToGlobal(ctx, parseMemoryId(row.id), { force: true });
  expect(piecesLeft(home, SECRETS[0]!)).not.toEqual([]);

  await take(ctx, row.id);

  expect(piecesLeft(home, SECRETS[0]!)).toEqual([]);
});

const NOTE = 'the nightly export writes parquet files to the alder bucket';

it.each([
  ['a forget', (ctx: FullContext, id: string) => forget(ctx, id)],
  ['a reject', (ctx: FullContext) => reject(ctx, { value: NOTE, reason: 'wrong' })],
  [
    'a forget of its twin, after sleep joined the two',
    async (ctx: FullContext, id: string) => {
      const twin = createMemory(NOTE);
      writeEntry(ctx.hippoRoot, twin);
      await sleepWholeStore(ctx, { noShare: true });
      expect(readEntry(ctx.hippoRoot, id)).toBeNull();
      return forget(ctx, twin.id);
    },
  ],
])('the reason that retired a note leaves no part on %s', async (_how, take) => {
  const ctx = apiCtx(makeRoot('forgotten-reason'));
  const row = createMemory(NOTE);
  writeEntry(ctx.hippoRoot, row);
  const target = { from: 'parquet files', to: `the code is ${SECRETS[2]}`, type: 'migration' as const };
  await memoryInvalidate(ctx, target, { onlyId: row.id });
  expect(piecesLeft(ctx.hippoRoot, SECRETS[2]!)).not.toEqual([]);

  await take(ctx, row.id);

  expect(piecesLeft(ctx.hippoRoot, SECRETS[2]!)).toEqual([]);
});

it('the reason that retired a summary leaves no part when forgetting a person removes the summary', async () => {
  const root = makeRoot('forgotten-reason-summary');
  const ctx = apiCtx(root);
  const above = { ...createMemory(NOTE), tags: ['dag-summary'], dagLevel: 2 };
  writeEntry(root, above);
  writeEntry(root, { ...createMemory('Anouk Verhaeghe runs the export'), dagParentId: above.id });
  const target = { from: 'parquet files', to: `the code is ${SECRETS[2]}`, type: 'migration' as const };
  await memoryInvalidate(ctx, target, { onlyId: above.id });
  expect(piecesLeft(root, SECRETS[2]!)).not.toEqual([]);

  const query = { names: ['Anouk Verhaeghe'], ids: [] };
  const undoPath = join(root, 'undo', 'run', '1.json');
  await forgetPerson(ctx, query, { undoPath, importSpool: () => Promise.resolve(0) });

  expect(readEntry(root, above.id)).toBeNull();
  expect(piecesLeft(root, SECRETS[2]!)).toEqual([]);
});

/** Makes one part of the clean after a removal fail, and gives the way to end that. */
const CLEAN_FAILS: ReadonlyArray<readonly [string, (root: string) => () => void]> = [
  ['before the first index is merged', () => refuse('memories_fts')],
  ['between the two indexes', () => refuse('memories_trigram')],
  [
    'as another command still reads the store',
    (root) => {
      const reader = new DatabaseSync(getHippoDbPath(root));
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM memories').get();
      return () => reader.close();
    },
  ],
];

function refuse(index: string): () => void {
  const { prepare } = DatabaseSync.prototype;
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql.startsWith(`INSERT INTO ${index}(${index}, rank)`)) throw new Error('database is locked');
    return prepare.call(this, sql);
  });
  return () => spy.mockRestore();
}

it.each(CLEAN_FAILS)(
  'a forget whose clean fails %s says so and still removes the note, and any next sleep clears its words',
  async (_when, fail) => {
    const root = makeRoot('forgotten-clean-fails');
    const ctx = apiCtx(root);
    writeEntry(root, createMemory(KEPT[0]!));
    // The one-time rewrite of the file is done, so only the clean itself can clear the words.
    await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });
    const row = createMemory(`the vault code is ${SECRETS[3]}`);
    writeEntry(root, row);

    const end = fail(root);
    const { fileCleanLater } = await forget(ctx, row.id);
    expect(fileCleanLater).toEqual([{ store: 'project', reason: expect.any(String) }]);
    expect(readEntry(root, row.id)).toBeNull();
    expect(piecesLeft(root, SECRETS[3]!)).not.toEqual([]);
    end();

    await sleepWholeStore(ctx, { noShare: true });
    expect(piecesLeft(root, SECRETS[3]!)).toEqual([]);
  },
);

/** Leaves `secret` in the free space of the store's file, as hippo 3.38 did: the row went, and its bytes stayed. */
function leaveInFreeSpace(root: string, secret: string): void {
  const old = new DatabaseSync(getHippoDbPath(root));
  old.exec('PRAGMA secure_delete = OFF; CREATE TABLE once (text TEXT)');
  // More pages than a sleep's own writes can take, so only a new file is free of them.
  old.prepare('INSERT INTO once VALUES (?)').run(`${secret} opens the west wing. `.repeat(20_000));
  old.exec('DELETE FROM once; DROP TABLE once');
  old.close();
  expect(piecesLeft(root, secret)).not.toEqual([]);
}

/** Runs hippo commands in a throwaway home whose two stores hold old text; each says whether `root` still does. */
function hippoOnOldText() {
  const { cwd, hippoRoot, globalRoot } = makeEnv('forgotten-hooks', { initGlobal: true });
  onTestFinished(() => removeDir(cwd));
  for (const root of [hippoRoot, globalRoot]) leaveInFreeSpace(root, SECRETS[2]!);
  const env = {
    ...process.env,
    HIPPO_HOME: globalRoot,
    HOME: cwd,
    USERPROFILE: cwd,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
  const runOn =
    (root: string) =>
    async (args: readonly string[], more = {}, input = '{}') => {
      const { status, stderr } = await runCliAs(args, { cwd, env: { ...env, ...more }, input });
      expect([status, stderr], args.join(' ')).toEqual([0, '']);
      return piecesLeft(root, SECRETS[2]!).length > 0;
    };
  return { cwd, hippoRoot, globalRoot, runOn };
}

/** The text each compaction record of the store holds, oldest first. */
const recordTexts = (root: string) =>
  onHandle(root, (db) => db.prepare('SELECT summary, items_json FROM compactions ORDER BY rowid').all());

it('a forgotten note of a compaction leaves no word in a record, also in one that said it again', async () => {
  const { hippoRoot, runOn } = hippoOnOldText();
  const run = runOn(hippoRoot);
  await run(['sleep']);
  const note = `The vault opens with ${SECRETS[2]}.`;
  const saidAgain = `the vault OPENS with ${SECRETS[2]}`;
  for (const [i, item] of [note, saidAgain].entries()) {
    const summary = `Work went on.\n\n## Memories for hippo\n- ${item}`;
    const event = { session_id: `s${i}`, hook_event_name: 'PostCompact', compact_summary: summary };
    await run(['post-compact'], {}, JSON.stringify(event));
  }
  const saved = loadAllEntries(hippoRoot, 'default').filter((row) => row.content.includes(SECRETS[2]!));
  expect(saved.map((row) => row.content)).toEqual([note]);
  expect(JSON.stringify(recordTexts(hippoRoot))).toContain(saidAgain);

  await run(['forget', saved[0]!.id]);

  expect(piecesLeft(hippoRoot, SECRETS[2]!)).toEqual([]);
  expect(recordTexts(hippoRoot)).toMatchObject([
    { summary: null, items_json: null },
    { summary: null, items_json: null },
  ]);
});

async function forgetBesideOlderServer(kind: 'observed' | 'raw', flags: string[]): Promise<void> {
  const { hippoRoot, runOn } = hippoOnOldText();
  const run = runOn(hippoRoot);
  await run(['sleep']);
  const note = `The vault opens with ${SECRETS[2]}.`;
  if (kind === 'raw') writeEntry(hippoRoot, createMemory(note, { kind }));
  else {
    const summary = `Work went on.\n\n## Memories for hippo\n- ${note}`;
    const event = { session_id: 's1', hook_event_name: 'PostCompact', compact_summary: summary };
    await run(['post-compact'], {}, JSON.stringify(event));
  }
  const [saved] = loadAllEntries(hippoRoot, 'default').filter((row) => row.content.includes(SECRETS[2]!));
  const startedAt = '2026-01-01T00:00:00.000Z';
  const older = createServer((_req, res) =>
    res.end(JSON.stringify({ ok: true, started_at: startedAt, version: '3.40.0' })),
  );
  const port = await boundPort(older.listen(0, '127.0.0.1'));
  onTestFinished(() => {
    older.closeAllConnections();
    older.close();
  });
  writePidfile(hippoRoot, { port, url: `http://127.0.0.1:${port}`, startedAt });
  const { stderr } = await runCliAs(['forget', saved!.id, ...flags], { cwd: join(hippoRoot, '..') });

  expect(stderr).toContain('runs hippo 3.40.0 and this command is');
  expect(piecesLeft(hippoRoot, SECRETS[2]!)).toEqual([]);
}

it('a forget beside an older running server leaves no word of a note that came from a compaction', async () => {
  await forgetBesideOlderServer('observed', []);
});

it('a forget --archive beside an older running server leaves no word of a raw note', async () => {
  await forgetBesideOlderServer('raw', ['--archive', '--reason', 'old key']);
});

it.each([
  ['a note was removed', "INSERT INTO audit_log(ts, actor, op) VALUES ('2026-01-05', 'cli', 'forget')"],
  ['no note was ever removed', ''],
])('an older store where %s: the finished compaction records are emptied', async (_, change) => {
  const { hippoRoot, runOn } = hippoOnOldText();
  const run = runOn(hippoRoot);
  await run(['sleep']);
  onHandle(hippoRoot, (db) => {
    const add = db.prepare(
      `INSERT INTO compactions(id, session_id, started_at, summary, items_json, status) VALUES (?, 's1', ?, ?, ?, ?)`,
    );
    add.run('cmp_done', '2026-01-05', SECRETS[2]!, JSON.stringify([SECRETS[2]]), 'done');
    add.run('cmp_open', '2026-01-05', 'open', '["open"]', 'summarised');
    db.exec(`DELETE FROM audit_log; ${change}; UPDATE meta SET value = '70' WHERE key = 'schema_version'`);
    db.exec(`DELETE FROM meta WHERE key = 'file_rewrite'; PRAGMA user_version = 70`);
  });

  await run(['sleep']);

  expect(piecesLeft(hippoRoot, SECRETS[2]!)).toEqual([]);
  const [done, open] = recordTexts(hippoRoot);
  expect(done).toMatchObject({ summary: null });
  expect(open).toMatchObject({ items_json: '["open"]' });
});

it('the daily job clears the global store, also on a day when a hook has let it sleep', async () => {
  const { cwd, globalRoot, runOn } = hippoOnOldText();
  const run = runOn(globalRoot);

  expect(await run(['sleep', '--global', '--log-file', join(cwd, 'sleep.log')])).toBe(true);

  expect(await run(['daily-runner'])).toBe(false);
});

it('a sleep that no person waits for leaves the old text in the free space, and the next hippo sleep takes it out', async () => {
  const { cwd, hippoRoot, runOn } = hippoOnOldText();
  const run = runOn(hippoRoot);
  const log = join(cwd, 'sleep.log');
  const byHook = [
    await run(['__session-end-worker', '--log-file', log]),
    await run(['__codex-session-end-worker']),
    await run(['sleep', '--log-file', log]),
    await run(['sleep'], { HIPPO_SESSION_HOOK: '1' }),
  ];
  expect(byHook).toEqual([true, true, true, true]);
  const slept = onHandle(hippoRoot, (db) => db.prepare('SELECT count(*) AS n FROM consolidation_runs').get());
  expect(slept).toEqual({ n: 4 });
  expect(await run(['sleep'])).toBe(false);
});

it('no word is left when a person empties a store note by note, whatever gaps the notes leave in its pages', async () => {
  const root = makeRoot('forgotten-gaps');
  const ctx = apiCtx(root);
  const left: string[] = [];
  for (let round = 0; round < 3; round++) {
    const notes: Array<{ id: string; word: string }> = [];
    for (let i = 0; i < 75; i++) {
      const word = Array.from({ length: 10 }, (_, at) => String.fromCharCode(0x4e00 + (i + 75 * round) * 11 + at)).join(
        '',
      );
      const size = ((i + 17) * 27 + round * 5) % 73;
      const content = `${word} Note for the office number ${i} has a code near the front door ${'warm day '.repeat(size)}`;
      notes.push({ id: (await remember(ctx, { content })).id, word });
    }
    for (let i = 0; i < 75; i++) {
      const { id, word } = notes[(i * 17) % 75]!;
      await forget(ctx, id);
      if (piecesLeft(root, word).length > 0) left.push(`round ${round}, forget ${i}`);
    }
  }
  expect(left).toEqual([]);
}, 30_000);

// SQLite now and then leaves a copy of a row in the unused part of a page; these bytes stand in for such a copy.
it.each([
  ['forget', (ctx: FullContext, id: string) => forget(ctx, id), true],
  ['reject', (ctx: FullContext) => reject(ctx, { value: KEPT[1]!, reason: 'wrong' }), true],
  ['a reject of a text no note holds', (ctx: FullContext) => reject(ctx, { value: 'no such', reason: 'wrong' }), false],
  ['supersede', (ctx: FullContext, id: string) => supersede(ctx, id, KEPT[2]!), false],
])('%s writes the file anew only when a note went', async (_what, remove, anew) => {
  const root = makeRoot('forgotten-gap');
  const ctx = apiCtx(root);
  const row = createMemory(KEPT[1]!);
  for (const one of [createMemory(KEPT[0]!), row]) writeEntry(root, one);
  await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });
  leaveInFreeSpace(root, SECRETS[2]!);

  const report = await remove(ctx, row.id);

  expect(piecesLeft(root, SECRETS[2]!).length === 0).toBe(anew);
  expect(report).not.toHaveProperty('fileCleanLater');
});

it('a forget writes the file of the store and of its shared copy anew', async () => {
  const home = makeRoot('forgotten-both-global');
  vi.stubEnv('HIPPO_HOME', home);
  onTestFinished(() => void vi.unstubAllEnvs());
  const ctx = apiCtx(makeRoot('forgotten-both'));
  const row = createMemory(`the vault code is ${SECRETS[0]}`);
  writeEntry(ctx.hippoRoot, row);
  await shareToGlobal(ctx, parseMemoryId(row.id), { force: true });
  for (const root of [ctx.hippoRoot, home]) leaveInFreeSpace(root, SECRETS[2]!);

  await forget(ctx, row.id);

  expect([ctx.hippoRoot, home].map((root) => piecesLeft(root, SECRETS[2]!))).toEqual([[], []]);
});

it('a forget that finds no note leaves each byte of the file alone', async () => {
  const root = makeRoot('forgotten-nothing');
  writeEntry(root, createMemory(KEPT[0]!));
  leaveInFreeSpace(root, SECRETS[2]!);
  const bytes = () => readFileSync(getHippoDbPath(root)).toString('base64');
  const before = bytes();

  await expect(forget(apiCtx(root), 'mem_000000000000')).rejects.toThrow('not found');

  expect(bytes()).toBe(before);
});

it.each([
  ['too large to write at once', /^the file has 999 MB/],
  ['locked by another writer', /^another command is still reading/],
])(
  'a forget in a file that is %s removes the note, says so, and the next hippo sleep cleans it',
  async (why, reason) => {
    const root = makeRoot('forgotten-later');
    const ctx = apiCtx(root);
    const row = createMemory(KEPT[1]!);
    for (const one of [createMemory(KEPT[0]!), row]) writeEntry(root, one);
    await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });
    leaveInFreeSpace(root, SECRETS[2]!);
    const { exec, prepare } = DatabaseSync.prototype;
    const other = new DatabaseSync(getHippoDbPath(root));
    if (why.startsWith('too large')) {
      vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
        return prepare.call(this, sql === 'PRAGMA page_count' ? 'SELECT 243897 AS page_count' : sql);
      });
    } else {
      vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
        if (sql === 'VACUUM') exec.call(other, 'BEGIN IMMEDIATE');
        exec.call(this, sql === 'VACUUM' ? 'PRAGMA busy_timeout = 50; VACUUM' : sql);
      });
    }

    const { fileCleanLater } = await forget(ctx, row.id);

    vi.restoreAllMocks();
    other.close();
    expect(fileCleanLater).toEqual([{ store: 'project', reason: expect.stringMatching(reason) }]);
    expect(removalLines({ fileCleanLater }, '~/.hippo')).toEqual([
      expect.stringContaining("The project store's file can hold the words until the next `hippo sleep` ("),
    ]);
    expect(readEntry(root, row.id)).toBeNull();
    expect(piecesLeft(root, SECRETS[2]!)).not.toEqual([]);
    await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });
    expect(piecesLeft(root, SECRETS[2]!)).toEqual([]);
  },
);

it('a reject in the global store that is cleaned later names the sleep of that store', async () => {
  const home = makeRoot('forgotten-global-later');
  vi.stubEnv('HIPPO_HOME', home);
  onTestFinished(() => void vi.unstubAllEnvs());
  writeEntry(home, createMemory(KEPT[1]!));
  onTestFinished(refuse('memories_fts'));

  const report = await reject(apiCtx(home), { value: KEPT[1]!, reason: 'wrong' });

  expect(removalLines(report, '~/.hippo')).toEqual([
    expect.stringContaining("The global store's file can hold the words until the next `hippo sleep --global` ("),
  ]);
});

it('a removal that lands while the file is written anew has it written once more', async () => {
  const root = makeRoot('forgotten-meanwhile');
  const ctx = apiCtx(root);
  writeEntry(root, createMemory(KEPT[0]!));
  const { exec } = DatabaseSync.prototype;
  const vacuum = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    if (sql === 'VACUUM') onHandle(root, markRewriteDue);
  });
  await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });
  vacuum.mockRestore();
  leaveInFreeSpace(root, SECRETS[2]!);

  await sleepWholeStore(ctx, { noShare: true, rewriteFile: true });

  expect(piecesLeft(root, SECRETS[2]!)).toEqual([]);
});

const REBUILD = "INSERT INTO memories_trigram(memories_trigram) VALUES ('rebuild')";

it.each([
  ['one sleep clears', false, false],
  ['a sleep after one that was stopped clears', true, false],
  ['a sleep after one that was stopped, and a forget since, clears', true, true],
])(
  '%s the text an older hippo left in the free space, and part-word recall still finds each note',
  async (_which, stopped, forgetSince) => {
    const root = makeRoot('forgotten-before');
    // A code of its own for each note, and gaps in the row numbers.
    const codes = new Map<string, string>();
    for (let i = 0; i < 24; i++) {
      const code = `x${'abcdefgh'[i >> 3]}${'jklmnpqr'[i % 8]}z`;
      const row = createMemory(`${KEPT[i % 3]} for gate${code}way`);
      writeEntry(root, row);
      if (i % 3 === 0) await forget(apiCtx(root), row.id);
      else codes.set(code, row.id);
    }
    leaveInFreeSpace(root, SECRETS[2]!);
    // An older hippo keeps no state of the rewrite.
    onHandle(root, (db) => db.exec("DELETE FROM meta WHERE key = 'file_rewrite'"));
    const schemaVersion = () => Object.values(sessionDb(root).prepare('PRAGMA schema_version').get()!)[0];

    // A VACUUM may number the rows anew. Not every SQLite does it, so the test does.
    const { exec } = DatabaseSync.prototype;
    const vacuum = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (stopped && sql === REBUILD) throw new Error('disk I/O error');
      exec.call(this, sql === 'VACUUM' ? 'VACUUM; UPDATE memories SET rowid = rowid + 1000' : sql);
    });
    await sleepWholeStore(apiCtx(root), { noShare: true, rewriteFile: true });
    vacuum.mockRestore();
    if (forgetSince) {
      const [code, id] = [...codes].at(-1)!;
      await forget(apiCtx(root), id);
      codes.delete(code);
    }
    if (stopped) await sleepWholeStore(apiCtx(root), { noShare: true, rewriteFile: true });
    expect(piecesLeft(root, SECRETS[2]!)).toEqual([]);
    // The index is asked itself, since recall falls back to a scan of the newest rows. A merge quotes its notes.
    const db = sessionDb(root);
    const inIndex = db.prepare(
      'SELECT m.id FROM memories_trigram t JOIN memories m ON m.rowid = t.rowid WHERE memories_trigram MATCH ? ORDER BY m.id',
    );
    const inTable = db.prepare('SELECT id FROM memories WHERE instr(content, ?) > 0 ORDER BY id');
    for (const [code, id] of codes) {
      const holders = inTable.all(code);
      expect(holders).toContainEqual({ id });
      expect(inIndex.all(code), code).toEqual(holders);
    }
    const [code] = [...codes.keys()];
    const { results } = await retrieve(apiCtx(root), { query: code! });
    expect(results[0]?.content).toContain(code);

    const written = schemaVersion();
    await sleepWholeStore(apiCtx(root), { noShare: true, rewriteFile: true });
    expect(schemaVersion()).toBe(written);
  },
);
