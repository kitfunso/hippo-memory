import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { saveActiveTaskSnapshot } from '../_helpers/root-forms.js';

const DIST = path.resolve(import.meta.dirname, '..', '..', 'dist');
const dist = (file: string): string => pathToFileURL(path.join(DIST, file)).href;

const REPLACER = `
const { workerData } = require('node:worker_threads');
(async () => {
  const { writeFileAtomic } = await import(workerData.atomicWrite);
  for (let i = 0; i < workerData.rounds; i++) writeFileAtomic(workerData.file, workerData.name + ':' + i, { durable: false });
})();
`;

const READER = `
const { workerData } = require('node:worker_threads');
(async () => {
  const handles = await import(workerData.handles);
  const snapshots = await import(workerData.snapshots);
  const files = handles.storeFilesOf(workerData.root);
  const db = handles.openStore(workerData.root, files.opens);
  for (let i = 0; i < workerData.rounds; i++) snapshots.readActiveTaskSnapshot(db, files, 'default');
})();
`;

function runThreads(source: string, data: readonly object[]): Promise<PromiseSettledResult<void>[]> {
  return Promise.allSettled(
    data.map(
      (workerData) =>
        new Promise<void>((resolve, reject) => {
          const worker = new Worker(source, { eval: true, workerData });
          worker.once('error', reject);
          worker.once('exit', () => resolve());
        }),
    ),
  );
}

const reasons = (results: PromiseSettledResult<void>[]): string[] =>
  results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-temp-names-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('replacing a file from several worker threads of one process', () => {
  it('lands every write and leaves no temp file', async () => {
    const file = path.join(dir, 'target.txt');
    fs.writeFileSync(file, 'start');

    const results = await runThreads(
      REPLACER,
      ['a', 'b', 'c', 'd'].map((name) => ({ atomicWrite: dist('host/atomic-write.js'), file, name, rounds: 150 })),
    );

    expect(reasons(results)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^[a-d]:149$/);
    expect(fs.readdirSync(dir)).toEqual(['target.txt']);
  });

  it('reads the active task on two reader threads at once without an error', async () => {
    const root = makeRoot('temp-names-readers');
    saveActiveTaskSnapshot(root, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    fs.rmSync(path.join(root, 'buffer', 'active-task.md'), { force: true });

    const results = await runThreads(
      READER,
      [1, 2, 3].map(() => ({
        handles: dist('store/sqlite/runtime/handles.js'),
        snapshots: dist('store/sqlite/sessions/task-snapshots.js'),
        root,
        rounds: 100,
      })),
    );

    expect(reasons(results)).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'buffer')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
