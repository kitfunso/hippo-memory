// An import reads the stored rows once and then writes, so two at once on one store would each miss what the other
// writes. The second one waits for the first, and nothing makes an import wait for ever.
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importVault } from '../../src/entry/importers.js';
import { takeFileLock } from '../../src/host/file-lock.js';
import { oneImportAtATime } from '../../src/host/import-lock.js';
import { makeStore } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const { sessionDb } = sessionPerTest();
const NOTES = 12;
let base = '';
let root = '';
let vault = '';
let rules = '';

beforeEach(() => {
  ({ base, root } = makeStore('two-imports', { config: { embeddings: { enabled: false } } }));
  vault = join(base, 'cedar-notes');
  rules = join(base, 'rules.md');
  mkdirSync(vault);
  const text = (n: number): string => `The Cedar rack ${n} holds the spare part ${n * 7}.`;
  for (let n = 0; n < NOTES; n++) writeFileSync(join(vault, `note-${n}.md`), `# Rack ${n}\n\n${text(n)}\n`);
  writeFileSync(rules, Array.from({ length: NOTES }, (_, n) => `- ${text(n)}\n`).join(''));
});

const stored = (): number => Number(sessionDb(root).prepare('SELECT COUNT(*) AS n FROM memories').get()!.n);
const hippo = (...args: string[]) =>
  hippoRunAsync(['import', ...args], { cwd: base, env: { ...process.env, HIPPO_HOME: join(base, 'global') } });
const holdLock = () => {
  const take = takeFileLock(join(root, 'import.lock.db'));
  if (take.kind !== 'taken') throw new Error(`the test could not take the lock: ${take.kind}`);
  return take.lock;
};

describe('two imports into one store', () => {
  it.each([
    ['a folder', () => ['--vault', vault, '--name', 'cedar']],
    ['a file', () => ['--markdown', rules]],
  ])('at the same time store each note of %s once, and both succeed', async (_name, args) => {
    const runs = await Promise.all([hippo(...args()), hippo(...args())]);
    expect(runs.map((run) => run.status)).toEqual([0, 0]);
    expect(stored()).toBe(NOTES);
  });

  it('from the package take their turn too', async () => {
    const options = { hippoRoot: root, name: 'cedar' };
    const results = await Promise.all([importVault(vault, options), importVault(vault, options)]);
    expect(results.map((r) => r.imported).sort((a, b) => a - b)).toEqual([0, NOTES]);
    expect(stored()).toBe(NOTES);
  });

  it('leave the second one waiting, and it says so', async () => {
    const lock = holdLock();
    const run = hippo('--vault', vault, '--name', 'cedar');
    const first = await Promise.race([
      run.then(() => 'ended'),
      new Promise((resolve) => setTimeout(resolve, 1_500, 'waits')),
    ]);
    expect([first, stored()]).toEqual(['waits', 0]);
    lock.release();
    const { status, stderr } = await run;
    expect([status, stored()]).toEqual([0, NOTES]);
    expect(stderr.match(/Another import is running on this store\. .* after 10 minutes\./g)).toHaveLength(1);
  });

  it('take no turn for a dry run', async () => {
    const lock = holdLock();
    const { status, stdout } = await hippo('--vault', vault, '--name', 'cedar', '--dry-run');
    lock.release();
    expect([status, stored()]).toEqual([0, 0]);
    expect(stdout).toContain('dry run');
  });
});

describe('an import never waits for ever', () => {
  it('waits 10 minutes for the other one and then goes on with a warning', async () => {
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const lock = holdLock();
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    let waits = 0;
    const run = oneImportAtATime(
      root,
      () => 'done',
      () => void waits++,
    );
    const state = () => Promise.race([run, pause(300, 'waits')]);
    clock += 599_999;
    expect(await state()).toBe('waits');
    clock += 1;
    expect(await state()).toBe('done');
    lock.release();
    expect(waits).toBe(1);
    expect(String(warn.mock.calls)).toContain('without waiting for another import');
  });

  it('goes on when the lock file cannot be made, and passes on what the import throws', async () => {
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mkdirSync(join(root, 'import.lock.db'));
    expect(await oneImportAtATime(root, () => 'done')).toBe('done');
    expect(String(warn.mock.calls)).toContain('without waiting for another import');
    await expect(oneImportAtATime(root, () => Promise.reject(new Error('no such note')))).rejects.toThrow(
      'no such note',
    );
  });

  it.skipIf(process.platform === 'win32')('makes a store folder that only its owner can read', async () => {
    const fresh = join(base, 'fresh', '.hippo');
    await oneImportAtATime(fresh, () => 'done');
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
  });

  it('gets its turn when the one before it was killed', async () => {
    const holder = spawn(process.execPath, [
      '-e',
      `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
       db.exec('BEGIN IMMEDIATE'); console.log('held'); setInterval(() => {}, 1000);`,
      join(root, 'import.lock.db'),
    ]);
    await once(holder.stdout, 'data');
    const run = oneImportAtATime(root, () => 'done');
    holder.kill('SIGKILL');
    expect(await run).toBe('done');
    await waitFor(() => {
      const take = takeFileLock(join(root, 'import.lock.db'));
      if (take.kind === 'taken') take.lock.release();
      return take.kind === 'taken';
    });
    // A lock kept by the check above would hold the file open, and Windows could not remove the folder.
    holdLock().release();
  });
});
