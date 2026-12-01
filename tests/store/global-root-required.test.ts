import { expect, it } from 'vitest';
import { mintDbGrant } from '../../src/db/grant.js';
import { createHost, hostOnRealPath, hostsByGlobal } from '../../src/host/host.js';
import { createSqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { grantFor } from '../../src/store/sqlite/runtime/grant.js';
import { storeFilesOf } from '../../src/store/sqlite/runtime/handles.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
import { saveVectorGraphFile } from '../../src/store/sqlite/vectors/vector-graph-file.js';
import { makeRoot } from '../_helpers/make-root.js';

const CALLS: readonly (readonly [string, (root: string) => void])[] = [
  // @ts-expect-error a JavaScript caller passes no options
  ['sqliteStore', (root) => sqliteStore(root)],
  // @ts-expect-error a JavaScript caller passes options with no globalRoot
  ['storeFilesOf', (root) => storeFilesOf(root, { busyWaitMs: 10 })],
  // @ts-expect-error a JavaScript caller passes options with no globalRoot
  ['grantFor', () => grantFor({})],
  // @ts-expect-error a JavaScript caller passes options with no globalRoot
  ['createSqliteExecutor', (root) => createSqliteExecutor(root, {})],
  // @ts-expect-error a JavaScript caller keeps the old two-argument call
  ['saveVectorGraphFile', (root) => saveVectorGraphFile(root, { maxVectors: 10 })],
  // @ts-expect-error a JavaScript caller passes no global folder
  ['createHost', () => createHost(undefined)],
  // @ts-expect-error a JavaScript caller passes no global folder
  ['hostsByGlobal', () => hostsByGlobal()(undefined)],
  // @ts-expect-error a JavaScript caller passes no global folder
  ['hostOnRealPath', () => hostOnRealPath(undefined)],
  // @ts-expect-error a JavaScript caller passes a scope with no globalRoot
  ['mintDbGrant', () => mintDbGrant({ runtime: undefined, session: undefined, workerOnly: false })],
];

it.for(CALLS)('%s refuses a call with no global folder and names itself', ([name, call]) => {
  const root = makeRoot('global-root-required');
  expect(() => call(root)).toThrow(new RegExp(`^${name}: globalRoot is required`));
});
