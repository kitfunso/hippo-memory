// A forgotten note's words leave hippo.db: its tables, both search indexes, its free space and the write-ahead log.
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { forget, reject, retrieve, sleepWholeStore } from '../../src/api/index.js';
import { log } from '../../src/base/util/log.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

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

it('a rejected value and a text of many pages leave no part either', async () => {
  const root = makeRoot('forgotten-pages');
  const long = createMemory(`${SECRETS[0]} opens the east wing. `.repeat(3000));
  const short = createMemory(`the vault code is ${SECRETS[1]}`);
  for (const row of [createMemory(KEPT[0]!), long, short]) writeEntry(root, row);

  await forget(apiCtx(root), long.id);
  await reject(apiCtx(root), { value: short.content, reason: 'wrong' });

  expect([piecesLeft(root, SECRETS[0]!), piecesLeft(root, SECRETS[1]!)]).toEqual([[], []]);
});

it('a forget whose index clean fails still removes the note, and the next sleep clears its words', async () => {
  const root = makeRoot('forgotten-clean-fails');
  const row = createMemory(`the vault code is ${SECRETS[3]}`);
  for (const each of [createMemory(KEPT[0]!), row]) writeEntry(root, each);
  const ctx = apiCtx(root);
  const { consolidation } = ctx.store;
  const mergeSearchIndex = () => Promise.reject(new Error('database is locked'));
  const busy = { ...ctx, store: { ...ctx.store, consolidation: { ...consolidation, mergeSearchIndex } } };
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

  await forget(busy, row.id);
  expect(readEntry(root, row.id)).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('until the next sleep'), expect.anything());
  expect(piecesLeft(root, SECRETS[3]!)).not.toEqual([]);

  await sleepWholeStore(ctx, { noShare: true });
  expect(piecesLeft(root, SECRETS[3]!)).toEqual([]);
});

it('one sleep clears the text an older hippo left in the free space, and part-word recall still finds each note', async () => {
  const root = makeRoot('forgotten-before');
  for (let i = 0; i < 40; i++) writeEntry(root, createMemory(`${KEPT[i % 3]} on day ${i}`));
  // As hippo 3.38 forgot a note: the row went, and its bytes stayed.
  const old = new DatabaseSync(getHippoDbPath(root));
  onTestFinished(() => old.close());
  old.exec('PRAGMA secure_delete = OFF');
  // More pages than the sleep's own writes can take, so only a new file is free of them.
  const text = `${SECRETS[2]} opens the west wing. `.repeat(20_000);
  old.exec('CREATE TABLE once (text TEXT)');
  old.prepare('INSERT INTO once VALUES (?)').run(text);
  old.exec('DELETE FROM once; DROP TABLE once');
  const schemaVersion = () => Object.values(old.prepare('PRAGMA schema_version').get()!)[0];
  expect(piecesLeft(root, SECRETS[2]!)).not.toEqual([]);

  await sleepWholeStore(apiCtx(root), { noShare: true });
  expect(piecesLeft(root, SECRETS[2]!)).toEqual([]);
  const { results } = await retrieve(apiCtx(root), { query: 'eploy' });
  expect(results.length).toBeGreaterThan(0);

  const written = schemaVersion();
  await sleepWholeStore(apiCtx(root), { noShare: true });
  expect(schemaVersion()).toBe(written);
});
