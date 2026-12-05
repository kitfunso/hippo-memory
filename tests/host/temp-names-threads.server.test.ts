import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { closeTaskSnapshotsForSession, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';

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
const fs = require('node:fs');
const { workerData } = require('node:worker_threads');
function restoreMirror(file) {
  try {
    fs.writeFileSync(file, 'stale');
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
  }
}
(async () => {
  const handles = await import(workerData.handles);
  const snapshots = await import(workerData.snapshots);
  const files = handles.storeFilesOf(workerData.root, { globalRoot: workerData.globalRoot });
  const db = handles.openStore(workerData.root, files.opens);
  for (let i = 0; i < workerData.rounds; i++) {
    if (workerData.restore) restoreMirror(workerData.restore);
    snapshots.readActiveTaskSnapshot(db, files, 'default');
  }
})();
`;

interface ThreadRun {
  readonly failures: string[];
  readonly stderr: string;
}

async function runThreads(source: string, data: readonly object[]): Promise<ThreadRun> {
  let stderr = '';
  const results = await Promise.allSettled(
    data.map(
      (workerData) =>
        new Promise<void>((resolve, reject) => {
          const worker = new Worker(source, { eval: true, workerData, stderr: true });
          const stderrEnded = new Promise<void>((done) => worker.stderr.once('end', () => done()));
          worker.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          worker.once('error', reject);
          worker.once('exit', (code) => {
            void stderrEnded.then(() =>
              code === 0 ? resolve() : reject(new Error(`a worker thread exited with code ${code}`)),
            );
          });
        }),
    ),
  );
  const failures = results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));
  return { failures, stderr };
}

const readerThreads = (root: string, restore: string | null, rounds: number): object[] =>
  [0, 1, 2].map((index) => ({
    handles: dist('store/sqlite/runtime/handles.js'),
    snapshots: dist('store/sqlite/sessions/task-snapshots.js'),
    root,
    globalRoot: path.join(dir, 'global'),
    rounds,
    restore: index === 0 ? restore : null,
  }));

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-temp-names-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the worker thread runner', () => {
  it('reports a thread that exits with a non-zero code as a failure, with all it wrote to stderr', async () => {
    const run = await runThreads(`process.stderr.write('boom\\n'); process.exit(3);`, [{}]);

    expect(run.failures).toEqual([expect.stringContaining('code 3')]);
    expect(run.stderr).toBe('boom\n');
  });
});

describe('replacing a file from several worker threads of one process', () => {
  it('lands every write and leaves no temp file', async () => {
    const file = path.join(dir, 'target.txt');
    fs.writeFileSync(file, 'start');

    const run = await runThreads(
      REPLACER,
      ['a', 'b', 'c', 'd'].map((name) => ({ atomicWrite: dist('host/atomic-write.js'), file, name, rounds: 150 })),
    );

    expect(run.failures).toEqual([]);
    expect(run.stderr).toBe('');
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^[a-d]:149$/);
    expect(fs.readdirSync(dir)).toEqual(['target.txt']);
  });

  it('reads the active task on three reader threads at once without an error', async () => {
    const root = makeRoot('temp-names-readers');
    saveActiveTaskSnapshot(root, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    fs.rmSync(path.join(root, 'buffer', 'active-task.md'), { force: true });

    const run = await runThreads(READER, readerThreads(root, null, 100));

    expect(run.failures).toEqual([]);
    expect(run.stderr).not.toContain('not refreshed');
    expect(fs.readdirSync(path.join(root, 'buffer')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('removes the mirror of an ended session on three reader threads at once without an error or a missing-file warning', async () => {
    const root = makeRoot('temp-names-ended');
    const mirror = path.join(root, 'buffer', 'active-task.md');
    saveActiveTaskSnapshot(root, 'default', {
      task: 'ship',
      summary: 'moved',
      nextStep: 'gates',
      source: 'test',
      sessionId: 'sess-ended',
    });
    await closeTaskSnapshotsForSession(root, 'default', 'sess-ended');
    expect(fs.existsSync(mirror)).toBe(true);

    const run = await runThreads(READER, readerThreads(root, mirror, 300));

    expect(run.failures).toEqual([]);
    expect(run.stderr).not.toMatch(/not refreshed \(ENOENT/);
    expect(fs.existsSync(mirror)).toBe(false);
  });
});
