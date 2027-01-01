// A store folder can be committed: its .gitignore leaves out the files that hold raw chat or belong to one machine.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectWithFacts } from '../../src/db/connect.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const LINES = [
  'server.key',
  'hippo.db*',
  'backups/',
  'buffer/active-task*.md',
  'buffer/recent-session*.md',
  'compactions-spool/',
  'conflicts/',
  'dashboard*.url',
  'embeddings.json.imported-*',
  'embeddings.lock.db*',
  'hippo-folder.json',
  'import.lock.db*',
  'rule-page.json*',
  'rule-pages.json*',
  'server.pid',
  'sessions/',
  'sleep.lock.db*',
  'stats.json',
  'undo/',
  'vector-graph-*.bin',
];
const roots: string[] = [];

function newRoot(): string {
  const root = makeRoot('gitignore');
  roots.push(root);
  return root;
}

const open = (root: string): void => closeHippoDb(openHippoDb(root));
const ignoreFile = (root: string): string => join(root, '.gitignore');
const linesOf = (root: string): string[] => fs.readFileSync(ignoreFile(root), 'utf8').split('\n').filter(Boolean);

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const r of roots.splice(0)) removeDir(r);
});

describe("a store's .gitignore", () => {
  it('keeps git add from taking anything of a new store but its memories and its settings', () => {
    const root = newRoot();
    open(root);
    const machine = [
      'backups/old.db',
      'buffer/active-task.md',
      'buffer/recent-session.acme.md',
      'compactions-spool/1.json',
      'conflicts/conflict_1.md',
      'dashboard-3334.url',
      'embeddings.json.imported-2026',
      'embeddings.lock.db',
      'embeddings.lock.db-journal',
      'hippo-folder.json',
      'rule-page.json',
      'rule-page.json.lock',
      'rule-pages.json',
      'rule-pages.json.lock',
      'server.pid',
      'sessions/chat.turns.jsonl',
      'sleep.lock.db',
      'stats.json',
      'undo/2026-12-30T10-00-00.000/1.json',
      'vector-graph-384.bin',
    ];
    const shared = ['buffer/mem_1.md', 'config.json', 'episodic/mem_2.md', 'semantic/sem_3.md', 'trace/mem_4.md'];
    for (const name of [...machine, ...shared]) {
      fs.mkdirSync(dirname(join(root, name)), { recursive: true });
      fs.writeFileSync(join(root, name), 'x');
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
    const staged = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
    expect(staged.split('\n').filter(Boolean)).toEqual(['.gitignore', ...shared]);
  });

  it('adds the lines to an existing store once, after the lines a person wrote', () => {
    const root = newRoot();
    open(root);
    fs.writeFileSync(ignoreFile(root), 'mine.txt\nbackups/\n');
    open(root);
    open(root);
    const lines = linesOf(root);
    expect(lines.slice(0, 2)).toEqual(['mine.txt', 'backups/']);
    // server.key is written when a store is made and by the server, not here.
    expect([...lines].sort()).toEqual(['mine.txt', ...LINES.slice(1)].sort());
  });

  it.each([['mine.txt\n'], [null]])('a read-only open leaves a file that holds %j as it is', (held) => {
    const root = newRoot();
    open(root);
    if (held === null) fs.rmSync(ignoreFile(root));
    else fs.writeFileSync(ignoreFile(root), held);
    // A store with a WAL opens down another path, which never came near the file.
    expect(fs.existsSync(join(root, 'hippo.db-wal'))).toBe(false);
    const files = fs.readdirSync(root).sort();
    const runtime = new StoreRuntime({ readOnly: true });
    closeHippoDb(connectWithFacts({ hippoRoot: root, globalRoot: root, runtime }).db);
    expect(fs.readdirSync(root).sort()).toEqual(files);
    expect(held === null || fs.readFileSync(ignoreFile(root), 'utf8') === held).toBe(true);
  });

  it('still opens an existing store when the file cannot be written', () => {
    const root = newRoot();
    open(root);
    fs.writeFileSync(ignoreFile(root), 'mine.txt\n');
    const real = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
      if (String(file).endsWith('.gitignore')) throw Object.assign(new Error('read-only'), { code: 'EACCES' });
      return real(file, ...rest);
    });
    syncBuiltinESMExports();
    expect(() => open(root)).not.toThrow();
    expect(linesOf(root)).toEqual(['mine.txt']);
  });
});
