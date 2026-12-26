// SQLite leaves a deleted row's bytes in the file's free space unless told to overwrite them.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { forget } from '../../src/api/index.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry } = sessionPerTest();

it.each([
  ['a short memory', 'the vault code of the east wing is four seven one one'],
  ['one that fills many pages', 'the vault code of the east wing is four seven one one. '.repeat(2000)],
])('forget leaves no sentence of %s in the store file', async (_what, text) => {
  const root = makeRoot('forgotten-bytes');
  const row = createMemory(text);
  writeEntry(root, createMemory('the kettle is blue'));
  writeEntry(root, row);
  const inFile = (): boolean => {
    onHandle(root, (db) => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'));
    return readFileSync(getHippoDbPath(root)).includes('vault code of the east wing');
  };
  expect(inFile()).toBe(true);

  await forget(apiCtx(root), row.id);

  expect(inFile()).toBe(false);
});
