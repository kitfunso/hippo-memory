import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const REPLAY = join(ROOT, 'scripts', 'defects', 'replay.mjs');
const ASSERTION = 'reads the good value';

const OWNER_TEST = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

const FLIP_VALUE = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-good
+bad
`;

const NO_MATCH = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-nothing like the file
+bad
`;

const TOUCH_OTHER = `diff --git a/src/other.txt b/src/other.txt
--- a/src/other.txt
+++ b/src/other.txt
@@ -1 +1 @@
-a
+b
`;

const folders: string[] = [];

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly patch: string;
  readonly files: string[];
  readonly build?: PlantEntry['build'];
  readonly scripts?: Record<string, string>;
}

function fixture({ patch, files, build = 'none', scripts = {} }: Fixture): string {
  const root = mkdtempSync(join(tmpdir(), 'replay-fixture-'));
  folders.push(root);
  const row: DefectRow = {
    id: 'D-9001',
    behaviour: 'the value is not good',
    sources: ['abc1234'],
    state: 'written',
    test: 'tests/property/fixture-owner.test.ts',
  };
  const ledger: Ledger = { frozenAt: 'abc1234', rows: [row], intake: [] };
  const entry: PlantEntry = {
    id: 'D-9001',
    patch: 'tests/property/plants/D-9001.patch',
    files,
    owner: row.state === 'written' ? row.test : '',
    assertion: ASSERTION,
    build,
  };
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  put('package.json', JSON.stringify({ type: 'module', scripts }));
  put('src/value.txt', 'good\n');
  put('src/other.txt', 'a\n');
  put('tests/property/fixture-owner.test.ts', OWNER_TEST);
  put('tests/property/defect-ledger.json', formatJson(ledger));
  put('tests/property/plants/index.json', formatJson([entry]));
  put('tests/property/plants/D-9001.patch', patch);
  spawnSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

interface Phase {
  readonly result: string;
  readonly kind?: string;
  readonly detail: string;
}

interface Replayed {
  readonly status: number | null;
  readonly stdout: string;
  readonly report: { results: Array<{ verdict: string; clean: Phase; plant: Phase | null; restore: Phase | null }> };
}

function replay(root: string, ...flags: string[]): Replayed {
  const modules = join(ROOT, 'node_modules');
  const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', modules, ...flags, 'D-9001'], {
    encoding: 'utf8',
  });
  const stdout = done.stdout ?? '';
  const report = flags.includes('--json') ? JSON.parse(stdout) : { results: [] };
  return { status: done.status, stdout, report };
}

const ledgerText = (root: string): string => readFileSync(join(root, 'tests/property/defect-ledger.json'), 'utf8');

describe('a replay verdict', () => {
  it('reports a patch that does not apply as a patch error, never as FAIL, and leaves the ledger alone', () => {
    const root = fixture({ patch: NO_MATCH, files: ['src/value.txt'] });
    const before = ledgerText(root);
    const done = replay(root, '--write');
    expect(done.status).toBe(2);
    const phaseLines = done.stdout.split('\n').filter((line) => /^(clean|plant|restore)\s/.test(line));
    expect(phaseLines.map((line) => line.split(/\s{2,}/).at(-1))).toEqual(['PASS', 'PATCH ERROR']);
    expect(done.stdout).toContain('setup error, not proved');
    expect(ledgerText(root)).toBe(before);
  });

  it('reports a failed build as a build error and runs no test on it', () => {
    const root = fixture({
      patch: FLIP_VALUE,
      files: ['src/value.txt'],
      build: 'dist',
      scripts: { build: 'node -e "process.exit(3)"' },
    });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(2);
    expect(result?.verdict).toBe('setup');
    expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'build' });
    expect(result?.plant).toBeNull();
  });

  it('proves a row when the plant fails the pinned test and the restore passes, and writes it', () => {
    const root = fixture({ patch: FLIP_VALUE, files: ['src/value.txt'] });
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.clean.result).toBe('PASS');
    expect(result?.plant?.result).toBe('FAIL');
    expect(result?.restore?.result).toBe('PASS');
    const row = JSON.parse(ledgerText(root)).rows[0];
    expect(row).toMatchObject({ state: 'proved', plant: 'tests/property/plants/D-9001.patch' });
  });

  it('marks a row stuck when the plant leaves the pinned test green', () => {
    const root = fixture({ patch: TOUCH_OTHER, files: ['src/other.txt'] });
    const { status, report } = replay(root, '--json', '--write');
    const [result] = report.results;
    expect(status).toBe(1);
    expect(result?.verdict).toBe('stuck');
    expect(result?.plant?.result).toBe('PASS');
    expect(result?.restore).toBeNull();
    expect(JSON.parse(ledgerText(root)).rows[0]).toMatchObject({ state: 'stuck' });
  });
});
