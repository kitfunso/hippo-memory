import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

const WRITTEN: DefectRow = { ...BASE, state: 'written', test: TEST };
const STUCK: DefectRow = { ...BASE, state: 'stuck', test: TEST, plant: PLANTED };
const RED: DefectRow = { ...BASE, state: 'red', test: TEST, plant: PLANTED };
const PROVED: DefectRow = { ...BASE, state: 'proved', test: TEST, plant: PLANTED };

describe('the defect ledger', () => {
  it('holds only valid rows and plants that agree with their files', () => {
    expect(ledgerProblems(ROOT, readLedger(ROOT), readPlants(ROOT))).toEqual([]);
  });

  it('is the text the replay runner writes, so a replay leaves no formatting diff', () => {
    expect(readFileSync(join(ROOT, LEDGER_FILE), 'utf8')).toBe(formatJson(readLedger(ROOT)));
  });

  it('keeps fixes merged after the frozen commit in the intake list, starting with #1347', () => {
    const ledger = readLedger(ROOT);
    expect(ledger.intake[0]?.sources).toContain('#1347');
    expect(ledger.rows.every((row) => row.id.startsWith('D-'))).toBe(true);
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
    expect(ledgerProblems(ROOT, ledger, [orphan]).join('\n')).toContain('no ledger row has this id');
    const other = { ...first, owner: 'tests/property/defect-ledger.process.test.ts' };
    expect(ledgerProblems(ROOT, ledger, [other]).join('\n')).toContain('is not the owner');
  });

  it('is refused when it lists files its patch does not touch', () => {
    const wrong = { ...first, files: ['src/store/sqlite/store.ts'] };
    expect(ledgerProblems(ROOT, ledger, [wrong]).join('\n')).toContain('differ from the patch');
  });

  it('is refused when an owner that runs dist asks for no build', () => {
    const owner = 'tests/api/public-entry-exports.process.test.ts';
    const rows = ledger.rows.map((row) => (row.id === first.id ? { ...row, test: owner } : row));
    const problems = ledgerProblems(ROOT, { ...ledger, rows }, [{ ...first, owner }]);
    expect(problems.join('\n')).toContain('runs dist, so build cannot be none');
  });

  it('is refused when its owner has no test with the pinned title', () => {
    const entry = { ...first, assertion: 'a title nobody wrote' };
    expect(ledgerProblems(ROOT, ledger, [entry]).join('\n')).toContain('has no test titled');
  });

  it('is refused when it pins no failure message, so any failure of the pinned test would count', () => {
    const entry = { ...first, failure: ' ' };
    expect(ledgerProblems(ROOT, ledger, [entry]).join('\n')).toContain('failure must be text that is not blank');
  });

  it('is refused when its patch changes a test helper, though the entry lists that file', () => {
    const helper = 'tests/_helpers/property.ts';
    const patch = [
      `diff --git a/${helper} b/${helper}`,
      `--- a/${helper}`,
      `+++ b/${helper}`,
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n');
    const root = scratch({
      [first.patch]: patch,
      [first.owner]: `it('${first.assertion}', () => {});`,
      [helper]: 'a\n',
    });
    const entry = { ...first, files: [helper] };
    expect(ledgerProblems(root, ledger, [entry]).join('\n')).toContain(
      `the patch changes ${helper}, which a plant may not`,
    );
  });

  it('is refused when its patch edits a test through a quoted path that sits beside the listed file', () => {
    const root = scratch({
      [first.patch]: HIDDEN_TEST_EDIT,
      [first.owner]: `it('${first.assertion}', () => {});`,
      'src/value.txt': 'good\n',
    });
    const entry = { ...first, files: ['src/value.txt'] };
    expect(ledgerProblems(root, ledger, [entry]).join('\n')).toContain(
      'the patch changes tests/ünï.test.ts, which a plant may not',
    );
  });

  it('is refused when git cannot read its patch', () => {
    const root = scratch({ [first.patch]: 'not a patch\n', [first.owner]: `it('${first.assertion}', () => {});` });
    expect(ledgerProblems(root, ledger, [first]).join('\n')).toContain('git cannot read');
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
  it('are the tests, the test configs and the test scripts, and no source file', () => {
    const files = [
      'src/store/sqlite/sessions/sessions.ts',
      'tests/store/working-memory-buffer.test.ts',
      'tests/_helpers/property.ts',
      'vitest.config.ts',
      'vitest.eval.config.ts',
      'scripts/lib/test-classes.mjs',
      'scripts/lib/other.mjs',
    ];
    expect(protectedFiles(files)).toEqual([
      'tests/store/working-memory-buffer.test.ts',
      'tests/_helpers/property.ts',
      'vitest.config.ts',
      'vitest.eval.config.ts',
      'scripts/lib/test-classes.mjs',
    ]);
  });

  it('are found in a patch by the paths git applies, both sides of a rename and quoted names too', () => {
    const rename = [
      'diff --git a/src/a.ts b/tests/b.test.ts',
      'similarity index 100%',
      'rename from src/a.ts',
      'rename to tests/b.test.ts',
      '',
    ].join('\n');
    const root = scratch({ 'rename.patch': rename, 'quoted.patch': HIDDEN_TEST_EDIT });
    expect(patchFiles(join(root, 'rename.patch'))).toEqual(['src/a.ts', 'tests/b.test.ts']);
    expect(protectedFiles(patchFiles(join(root, 'rename.patch')))).toEqual(['tests/b.test.ts']);
    expect(patchFiles(join(root, 'quoted.patch'))).toEqual(['src/value.txt', 'tests/ünï.test.ts']);
  });
});
