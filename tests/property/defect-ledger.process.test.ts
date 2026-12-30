import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { bulletsUnder } from '../../scripts/defects/discover.mjs';
import {
  FINAL_STATES,
  LEDGER_FILE,
  MOVES,
  STATES,
  advance,
  canMove,
  formatJson,
  isReplayable,
  ledgerProblems,
  patchFiles,
  pathTo,
  pinProblems,
  protectedFiles,
  readLedger,
  readPlants,
  rowProblems,
  type DefectRow,
  type DefectState,
  type PlantEntry,
  type RawRow,
} from '../../scripts/defects/ledger.mjs';
import { inShard } from '../../scripts/defects/replay.mjs';
import { gitEnv } from '../../scripts/lib/git-env.mjs';

const ROOT = join(import.meta.dirname, '..', '..');

const PLAN_EDGES: ReadonlyArray<readonly [DefectState, DefectState]> = [
  ['listed', 'notabug'],
  ['listed', 'written'],
  ['listed', 'gone'],
  ['written', 'red'],
  ['written', 'stuck'],
  ['stuck', 'written'],
  ['stuck', 'noprop'],
  ['red', 'proved'],
];

const PLANT: PlantEntry = {
  id: 'D-0042',
  patch: 'tests/property/plants/D-0042.patch',
  files: ['src/a.ts'],
  owner: 'tests/property/a.test.ts',
  assertion: 'holds',
  failure: 'to be',
  build: 'none',
};

const BASE = { id: 'D-0042', behaviour: 'a wrong thing happens', sources: ['abc1234'] };
const TEST = PLANT.owner;
const PLANTED = PLANT.patch;

const folders: string[] = [];

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'plant-fixture-'));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const HIDDEN_TEST_EDIT = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1 +1 @@',
  '-good',
  '+bad',
  String.raw`diff --git "a/tests/\303\274n\303\257.test.ts" "b/tests/\303\274n\303\257.test.ts"`,
  String.raw`--- "a/tests/\303\274n\303\257.test.ts"`,
  String.raw`+++ "b/tests/\303\274n\303\257.test.ts"`,
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '',
].join('\n');

const PATCH_HEADERS = {
  quoted: HIDDEN_TEST_EDIT,
  quotedRaw: [
    'diff --git "a/src/\u{1F600} x.txt" "b/src/\u{1F600} x.txt"',
    '--- "a/src/\u{1F600} x.txt"',
    '+++ "b/src/\u{1F600} x.txt"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n'),
  rename:
    'diff --git a/src/a.ts b/tests/b.test.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to tests/b.test.ts\n',
  copy: 'diff --git a/src/a.ts b/package.json\nsimilarity index 100%\ncopy from src/a.ts\ncopy to package.json\n',
  mode: 'diff --git a/src/value.txt b/src/value.txt\nold mode 100644\nnew mode 100755\n',
  headerLines: [
    'diff --git a/src/q.sql b/src/q.sql',
    '--- a/src/q.sql',
    '+++ b/src/q.sql',
    '@@ -1,2 +1,2 @@',
    '--- a/package.json',
    '-x',
    '+++ b/package.json',
    '+y',
    '',
  ].join('\n'),
  unified: '--- a/src/old.ts\n+++ b/src/old.ts\n@@ -1 +1 @@\n-a\n+b\n',
  created:
    'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+a\n',
  deleted:
    'diff --git a/src/gone.ts b/src/gone.ts\ndeleted file mode 100644\n--- a/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n',
  spaced: 'diff --git a/src/a b.ts b/src/a b.ts\n--- a/src/a b.ts\n+++ b/src/a b.ts\n@@ -1 +1 @@\n-a\n+b\n',
  binary:
    'diff --git a/src/blob.bin b/src/blob.bin\nindex fefd55b153c480b27a5b9242b72f4c145cb7a4c8..c04c8556521040357236754a6b28739c6557e044 100644\nGIT binary patch\nliteral 7\nOcmZQzWJ*d*Q3L=3s{u>^\n\nliteral 7\nOcmZQzWJ=G^PXPb~LIJG+\n\n',
};

const WRITTEN: DefectRow = { ...BASE, state: 'written', test: TEST };
const STUCK: DefectRow = { ...BASE, state: 'stuck', test: TEST, plant: PLANTED };
const RED: DefectRow = { ...BASE, state: 'red', test: TEST, plant: PLANTED };
const PROVED: DefectRow = { ...BASE, state: 'proved', test: TEST, plant: PLANTED };

const BINARY_LINES = PATCH_HEADERS.binary.split('\n');
const cutBinary = (keep: number, tail = ''): string => `${BINARY_LINES.slice(0, keep).join('\n')}\n${tail}`;
const LOST_DATA_LINE =
  'diff --git a/src/blob.bin b/src/blob.bin\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..1b8393afd283f9097df12ddaea7bfdb62e7b2be6\nGIT binary patch\nliteral 60\nzcmV-C0K@+PB}#9Ux!waPO>&pK;RY*Eb(+8A2`*E3ox<k~F;;t^#p(|<S$?C)?GiU!\n\nliteral 0\nHcmV?d00001\n\n';

describe('the defect ledger', () => {
  it('holds only valid rows and plants that agree with their files', () => {
    expect(ledgerProblems(ROOT, readLedger(ROOT), readPlants(ROOT), ts)).toEqual([]);
  });

  it('is the text the replay runner writes, so a replay leaves no formatting diff', () => {
    expect(readFileSync(join(ROOT, LEDGER_FILE), 'utf8')).toBe(formatJson(readLedger(ROOT)));
  });

  it('keeps fixes merged after the frozen commit in the intake list, starting with #1347', () => {
    const ledger = readLedger(ROOT);
    expect(ledger.intake[0]?.sources).toContain('#1347');
    expect(ledger.rows.every((row) => row.id.startsWith('D-'))).toBe(true);
  });

  it('is replayed whole each night: every proved plant is in one part of the nightly job', () => {
    const { plants: job } = parse(readFileSync(join(ROOT, '.github/workflows/nightly.yml'), 'utf8')).jobs;
    const count = job.strategy.matrix.shard.length;
    const shards = Array.from({ length: count }, (_, at) => at + 1);
    // A second matrix key would raise job-total, and rows would fall in parts that no job runs.
    expect(job.strategy.matrix).toEqual({ shard: shards });
    expect(job.steps.at(-1).run).toBe(
      'npm run replay -- --json --proved --shard ${{ matrix.shard }}/${{ strategy.job-total }}',
    );
    const { rows, intake } = readLedger(ROOT);
    const proved = [...rows, ...intake].filter((row) => row.state === 'proved').map((row) => row.id);
    const plants = readPlants(ROOT).filter((plant) => proved.includes(plant.id));
    const parts = shards.flatMap((index) => inShard(plants, { index, count }));
    expect(parts.map((plant) => plant.id).sort()).toEqual(proved.sort());
  });

  it('splits into parts whose counts of each build kind differ by one at most', () => {
    const plants = readPlants(ROOT);
    const parts = [1, 2, 3, 4, 5, 6].map((index) => inShard(plants, { index, count: 6 }));
    for (const kind of new Set(plants.map((plant) => plant.build))) {
      const builds = parts.map((part) => part.filter((plant) => plant.build === kind).length);
      expect(Math.max(...builds) - Math.min(...builds), kind).toBeLessThanOrEqual(1);
    }
  });
});

describe('the frozen searches', () => {
  it('count the bullets under a deeper heading as part of the Fixed section that holds it', () => {
    const changelog = `## 1.1.0
### Fixed
- Alder
#### Recall
- Birch
  - Cedar
##### Ranking
- Alder again
### Changed
- not a fix
#### Setup
- not a fix
## 1.0.0
- not a fix`;
    expect(bulletsUnder(changelog, ['Fixed'])).toBe(4);
  });
});

describe('the fix machine', () => {
  it('allows the eight moves of the plan and no other', () => {
    for (const from of STATES) {
      for (const to of STATES) {
        const planned = PLAN_EDGES.some(([a, b]) => a === from && b === to);
        expect(canMove(from, to), `${from} to ${to}`).toBe(planned);
      }
    }
    expect(PLAN_EDGES.length).toBe(Object.values(MOVES).flat().length);
  });

  it('ends in four final states', () => {
    expect([...FINAL_STATES].sort()).toEqual(['gone', 'noprop', 'notabug', 'proved']);
  });

  it('finds a path of allowed moves between two states exactly when one exists', () => {
    for (const from of STATES) {
      const reached = new Set<DefectState>([from]);
      for (const seen of reached) for (const next of MOVES[seen]) reached.add(next);
      for (const to of STATES) {
        const path = pathTo(from, to);
        expect(path !== null, `${from} to ${to}`).toBe(reached.has(to));
        let at = from;
        for (const step of path ?? []) {
          expect(canMove(at, step)).toBe(true);
          at = step;
        }
        if (path) expect(at).toBe(to);
      }
    }
  });

  it('takes a written row through red to proved, and a stuck row back through written', () => {
    const fromWritten = advance(WRITTEN, 'proved', PLANT);
    expect(fromWritten?.path).toEqual(['red', 'proved']);
    expect(fromWritten?.row).toEqual(PROVED);
    expect(rowProblems(fromWritten!.row)).toEqual([]);
    expect(advance(STUCK, 'proved', PLANT)?.path).toEqual(['written', 'red', 'proved']);
  });

  it('never moves a proved or red row to stuck', () => {
    expect(advance(PROVED, 'stuck', PLANT)).toBeNull();
    expect(advance(RED, 'stuck', PLANT)).toBeNull();
  });

  it('replays the rows that hold a test and a plant, and no others', () => {
    const kept: DefectRow[] = [
      { ...BASE, state: 'listed' },
      { ...BASE, state: 'notabug', reason: 'a refactor' },
      { ...BASE, state: 'noprop', test: TEST, reason: 'no property says it' },
      { ...BASE, state: 'gone', evidence: TEST },
    ];
    expect([WRITTEN, RED, STUCK, PROVED].map(isReplayable)).toEqual([true, true, true, true]);
    expect(kept.map(isReplayable)).toEqual([false, false, false, false]);
  });
});

describe('a row', () => {
  const bad: ReadonlyArray<readonly [string, RawRow, string]> = [
    ['an id without a number', { ...BASE, id: 'D-1', state: 'written', test: TEST }, 'id must look like'],
    ['no behaviour', { ...BASE, behaviour: ' ', state: 'written', test: TEST }, 'behaviour is empty'],
    ['no sources', { ...BASE, sources: [], state: 'written', test: TEST }, 'sources must list'],
    ['an unknown state', { ...BASE, state: 'done' }, 'is not one of'],
    ['a written row with no test', { ...BASE, state: 'written', test: '' }, 'needs test'],
    ['a proved row with no plant', { ...BASE, state: 'proved', test: TEST }, 'needs plant'],
    ['a listed row that carries a test', { ...BASE, state: 'listed', test: TEST }, 'does not carry test'],
    [
      'a plant under another id',
      { ...BASE, state: 'red', test: TEST, plant: 'tests/property/plants/D-0001.patch' },
      'plant must be',
    ],
    ['a gone row with a reason instead of evidence', { ...BASE, state: 'gone', reason: 'x' }, 'needs evidence'],
  ];

  it.each(bad)('is refused for %s', (_name, row, problem) => {
    expect(rowProblems(row).join('\n')).toContain(problem);
  });

  it('is accepted in each of the eight states with its own fields', () => {
    const rows: DefectRow[] = [
      { ...BASE, state: 'listed' },
      { ...BASE, state: 'notabug', reason: 'a refactor' },
      WRITTEN,
      RED,
      PROVED,
      STUCK,
      { ...BASE, state: 'noprop', test: TEST, reason: 'no property says it' },
      { ...BASE, state: 'gone', evidence: TEST },
    ];
    expect(rows.map((row) => row.state).sort()).toEqual([...STATES].sort());
    for (const row of rows) expect(rowProblems(row), row.state).toEqual([]);
  });
});

describe('a plant entry', () => {
  const ledger = readLedger(ROOT);
  const first = readPlants(ROOT)[0]!;

  it('is refused when the ledger has no row for it, or the row names another test', () => {
    const orphan = { ...first, id: 'D-0900', patch: 'tests/property/plants/D-0900.patch' };
    expect(ledgerProblems(ROOT, ledger, [orphan], ts).join('\n')).toContain('no ledger row has this id');
    const other = { ...first, owner: 'tests/property/defect-ledger.process.test.ts' };
    expect(ledgerProblems(ROOT, ledger, [other], ts).join('\n')).toContain('is not the owner');
  });

  it('is refused when it lists files its patch does not touch', () => {
    const wrong = { ...first, files: ['src/store/sqlite/store.ts'] };
    expect(ledgerProblems(ROOT, ledger, [wrong], ts).join('\n')).toContain('differ from the patch');
  });

  it('is refused when an owner that runs dist asks for no build', () => {
    const owner = 'tests/api/public-entry-exports.process.test.ts';
    const rows = ledger.rows.map((row) => (row.id === first.id ? { ...row, test: owner } : row));
    const problems = ledgerProblems(ROOT, { ...ledger, rows }, [{ ...first, owner }], ts);
    expect(problems.join('\n')).toContain('runs dist, so build cannot be none');
  });

  it('is refused when its owner has no test with the pinned title', () => {
    const entry = { ...first, assertion: 'a title nobody wrote' };
    expect(ledgerProblems(ROOT, ledger, [entry], ts).join('\n')).toContain('has no test titled');
  });

  it('is refused when it pins no failure message, so any failure of the pinned test would count', () => {
    const entry = { ...first, failure: ' ' };
    expect(ledgerProblems(ROOT, ledger, [entry], ts).join('\n')).toContain('failure must be text that is not blank');
  });

  it.each([
    'tests/_helpers/property.ts',
    'package.json',
    'tsconfig.json',
    'tsconfig.tests.json',
    'scripts/defects/replay.mjs',
  ])('is refused when its patch changes %s, though the entry lists that file', (file) => {
    const patch = [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', '-a', '+b', ''];
    const root = scratch({
      [first.patch]: patch.join('\n'),
      [first.owner]: `it('${first.assertion}', () => {});`,
      [file]: 'a\n',
    });
    const entry = { ...first, files: [file] };
    expect(ledgerProblems(root, ledger, [entry], ts).join('\n')).toContain(
      `the patch changes ${file}, which a plant may not`,
    );
  });

  it('is refused when its patch edits a test through a quoted path that sits beside the listed file', () => {
    const root = scratch({
      [first.patch]: HIDDEN_TEST_EDIT,
      [first.owner]: `it('${first.assertion}', () => {});`,
      'src/value.txt': 'good\n',
    });
    const entry = { ...first, files: ['src/value.txt'] };
    expect(ledgerProblems(root, ledger, [entry], ts).join('\n')).toContain(
      'the patch changes tests/ünï.test.ts, which a plant may not',
    );
  });

  it('is refused when its patch names no file', () => {
    const root = scratch({ [first.patch]: 'not a patch\n', [first.owner]: `it('${first.assertion}', () => {});` });
    expect(ledgerProblems(root, ledger, [first], ts).join('\n')).toContain('it names no file');
  });

  it.each([
    ['after its file headers', ''],
    ['inside its hunk', '-good\n'],
    ['inside its last line', ' good\n-fine\n+fi'],
  ])('is refused when its patch is cut %s, as git apply refuses it', (_where, body) => {
    const headers = 'diff --git a/src/value.txt b/src/value.txt\n--- a/src/value.txt\n+++ b/src/value.txt\n';
    const root = scratch({
      [first.patch]: `${headers}@@ -1,2 +1,2 @@\n${body}`,
      [first.owner]: `it('${first.assertion}', () => {});`,
      'src/value.txt': 'good\nfine\n',
    });
    const entry = { ...first, files: ['src/value.txt'] };
    expect(ledgerProblems(root, ledger, [entry], ts).join('\n')).toContain(
      'the hunk at line 4 ends before its 2 old and 2 new lines',
    );
    const env = { ...gitEnv(), GIT_CEILING_DIRECTORIES: dirname(root) };
    expect(() => execFileSync('git', ['apply', '--numstat', first.patch], { cwd: root, env, stdio: 'pipe' })).toThrow();
  });

  it.each([
    ['stops right after its marker', cutBinary(3), 'line 4 starts no literal or delta binary hunk'],
    ['stops inside a data line', cutBinary(4, 'OcmZQzW\n'), 'line 5 is not a whole line of base85 binary patch data'],
    [
      'stops before the blank line after its data',
      cutBinary(5),
      'the binary hunk at line 4 ends before the blank line',
    ],
    ['stops inside its reverse hunk', cutBinary(7), 'the binary hunk at line 7 ends before the blank line'],
    ['has lost a whole data line', LOST_DATA_LINE, 'the binary hunk at line 5 does not inflate to its 60 bytes'],
    [
      'names a size its data does not inflate to',
      PATCH_HEADERS.binary.replace('literal 7', 'literal 8'),
      'the binary hunk at line 4 does not inflate to its 8 bytes',
    ],
  ])('is refused when its binary patch %s, as git apply refuses it', (_how, patch, problem) => {
    const root = scratch({ [first.patch]: patch, [first.owner]: `it('${first.assertion}', () => {});` });
    const entry = { ...first, files: ['src/blob.bin'] };
    expect(ledgerProblems(root, ledger, [entry], ts).join('\n')).toContain(problem);
    const env = { ...gitEnv(), GIT_CEILING_DIRECTORIES: dirname(root) };
    expect(() => execFileSync('git', ['apply', '--numstat', first.patch], { cwd: root, env, stdio: 'pipe' })).toThrow();
  });

  it.each([
    ['only its diff line', 'diff --git a/src/value.txt b/src/value.txt\n'],
    ['only its file headers', 'diff --git a/src/value.txt b/src/value.txt\n--- a/src/value.txt\n+++ b/src/value.txt\n'],
  ])('is refused when its patch holds %s, with no hunk and no mode, rename or copy line', (_what, patch) => {
    const root = scratch({
      [first.patch]: patch,
      [first.owner]: `it('${first.assertion}', () => {});`,
      'src/value.txt': 'good\n',
    });
    const entry = { ...first, files: ['src/value.txt'] };
    expect(ledgerProblems(root, ledger, [entry], ts).join('\n')).toContain(
      'it names src/value.txt but holds no hunk, no binary patch and no mode, rename or copy line for it',
    );
  });
});

describe('the pins of a plant', () => {
  it.each([[undefined], [''], ['  '], [5], [null]])('refuse %s as a failure', (failure) => {
    expect(pinProblems({ id: 'D-0001', assertion: 'holds', failure })).toEqual([
      'plant D-0001: failure must be text that is not blank',
    ]);
  });

  it('accept text for the assertion and the failure', () => {
    expect(pinProblems({ id: 'D-0001', assertion: 'holds', failure: 'to be' })).toEqual([]);
  });
});

describe('the files a plant may not change', () => {
  it('are the tests, the test and build configs, the test scripts and the replay, and no source file', () => {
    const files = [
      'src/store/sqlite/sessions/sessions.ts',
      'src/surface/cli/package-info.ts',
      'tests/store/working-memory-buffer.test.ts',
      'tests/_helpers/property.ts',
      'vitest.config.ts',
      'vitest.eval.config.ts',
      'scripts/lib/test-classes.mjs',
      'scripts/lib/other.mjs',
      'scripts/size/count.mjs',
      'scripts/defects/replay-reporter.mjs',
      'package.json',
      'ui/package.json',
      'tsconfig.json',
      'tsconfig.benchmarks.json',
    ];
    expect(protectedFiles(files)).toEqual([
      'tests/store/working-memory-buffer.test.ts',
      'tests/_helpers/property.ts',
      'vitest.config.ts',
      'vitest.eval.config.ts',
      'scripts/lib/test-classes.mjs',
      'scripts/defects/replay-reporter.mjs',
      'package.json',
      'ui/package.json',
      'tsconfig.json',
      'tsconfig.benchmarks.json',
    ]);
  });

  it('are read from a patch as git apply reads them, for each shape of header and hunk', () => {
    const root = scratch(
      Object.fromEntries(Object.entries(PATCH_HEADERS).map(([name, text]) => [`${name}.patch`, text])),
    );
    const env = { ...gitEnv(), GIT_CEILING_DIRECTORIES: dirname(root) };
    const gitReads = (file: string, reverse: boolean): string[] =>
      execFileSync('git', ['apply', ...(reverse ? ['-R'] : []), '--numstat', '-z', file], { cwd: root, env })
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .map((record) => record.replace(/^(?:\d+|-)\t(?:\d+|-)\t/, ''));
    for (const form of Object.keys(PATCH_HEADERS)) {
      const file = join(root, `${form}.patch`);
      const read = [...new Set([...gitReads(file, false), ...gitReads(file, true)])].sort();
      expect({ form, files: patchFiles(file) }).toEqual({ form, files: read });
    }
    expect(patchFiles(join(root, 'rename.patch'))).toEqual(['src/a.ts', 'tests/b.test.ts']);
    expect(patchFiles(join(root, 'quoted.patch'))).toEqual(['src/value.txt', 'tests/ünï.test.ts']);
    expect(patchFiles(join(root, 'quotedRaw.patch'))).toEqual(['src/\u{1F600} x.txt']);
    expect(patchFiles(join(root, 'headerLines.patch'))).toEqual(['src/q.sql']);
    expect(patchFiles(join(root, 'binary.patch'))).toEqual(['src/blob.bin']);
    expect(protectedFiles(patchFiles(join(root, 'copy.patch')))).toEqual(['package.json']);
  });
});
