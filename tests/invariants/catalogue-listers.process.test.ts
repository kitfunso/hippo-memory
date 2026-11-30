import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'invariants', 'index.mjs');
const CATALOGUE = join(ROOT, 'tests', 'invariants', 'catalogue.json');
const SORT_KEY = 'sort:src/store/sqlite/graph/graph-reads.ts:listNeighborRelations#1';

const scratch = mkdtempSync(join(tmpdir(), 'hippo-invariants-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Row = { id: string; key?: string; source?: string; status: string };

// SAFETY: tests/invariants/catalogue.test.ts holds the catalogue to this shape.
const readRows = (path: string): Row[] => JSON.parse(readFileSync(path, 'utf8')) as Row[];

function copyOfCatalogue(name: string, edit: (rows: Row[]) => Row[]): string {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(edit(readRows(CATALOGUE))));
  return path;
}

function run(...args: string[]) {
  const done = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}

describe('npm run invariants', () => {
  it('passes --check on the committed catalogue', () => {
    const done = run('--check');
    expect(done.stderr).not.toContain('missing from the catalogue');
    expect(done.status).toBe(0);
    expect(done.stdout).toContain('Invariant catalogue OK');
  });

  it('prints the counts of every source as JSON', () => {
    // SAFETY: --json prints { counts: [{ source, listed, ... }] }.
    const { counts } = JSON.parse(run('--json').stdout) as { counts: { source: string; listed: number | null }[] };
    expect(counts.map((row) => row.source)).toEqual([
      'schema',
      'sort',
      'type',
      'crosslayer',
      'trigger',
      'transition',
      'doc',
      'boundary',
      'defect',
    ]);
    expect(counts.find((row) => row.source === 'sort')?.listed).toBeGreaterThan(0);
  });

  it('fails --check on a listed row the catalogue lacks, and names it', () => {
    const path = copyOfCatalogue('missing.json', (rows) => rows.filter((row) => row.key !== SORT_KEY));
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(`missing from the catalogue: ${SORT_KEY}`);
  });

  it('fails --check on a catalogue row that no lister lists any more, and names it', () => {
    const gone = { id: 'I-9999', key: 'sort:src/nowhere.ts:gone#1', source: 'sort', status: 'open' };
    const path = copyOfCatalogue('stale.json', (rows) => [...rows, gone]);
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('in the catalogue but no longer listed: sort:src/nowhere.ts:gone#1');
  });

  it('matches a row by source and key: the same key under another lister source is missing and stale', () => {
    const path = copyOfCatalogue('moved.json', (rows) =>
      rows.map((row) => (row.key === SORT_KEY ? { ...row, source: 'type' } : row)),
    );
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain(`missing from the catalogue: ${SORT_KEY}`);
    expect(done.stderr).toContain(`in the catalogue but no longer listed: ${SORT_KEY}`);
  });

  it('rejects a key on a row whose source has no lister, and does not count it as the listed row', () => {
    const path = copyOfCatalogue('unlisted.json', (rows) =>
      rows.map((row) => (row.key === SORT_KEY ? { ...row, source: 'defect' } : row)),
    );
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('has a key, but its source has no lister');
    expect(done.stderr).toContain(`missing from the catalogue: ${SORT_KEY}`);
  });

  it('rejects a key on a manual row', () => {
    const manual = { id: 'I-9998', key: 'transition:made-up', source: 'transition', status: 'open' };
    const path = copyOfCatalogue('manual.json', (rows) => [...rows, manual]);
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('I-9998 (transition)');
  });

  it('rejects a row from a lister source that has no key', () => {
    const path = copyOfCatalogue('keyless.json', (rows) =>
      rows.map((row) => {
        if (row.key !== SORT_KEY) return row;
        const { key: _key, ...keyless } = row;
        return keyless;
      }),
    );
    const done = run('--check', '--catalogue', path);
    expect(done.status).toBe(1);
    expect(done.stderr).toContain('has no key, but its source has a lister');
    expect(done.stderr).toContain(`missing from the catalogue: ${SORT_KEY}`);
  });

  it('appends a missing row as open with --add, after which --check passes', () => {
    const path = copyOfCatalogue('add.json', (rows) => rows.filter((row) => row.key !== SORT_KEY));
    expect(run('--add', '--catalogue', path).stdout).toContain('added 1 rows');
    const added = readRows(path).find((row) => row.key === SORT_KEY);
    expect(added?.status).toBe('open');
    expect(run('--check', '--catalogue', path).status).toBe(0);
  });
});
