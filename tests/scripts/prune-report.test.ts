import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { killMatrix, readCaseTimes, type MutationReport } from '../../scripts/prune/kill-matrix.mjs';
import { lostMutants } from '../../scripts/prune/lost.mjs';
import { mergeReports, staticLines, type Mutant } from '../../scripts/prune/report.mjs';

const read = (path: string): MutationReport => JSON.parse(readFileSync(path, 'utf8'));
const report = read('tests/fixtures/prune/mutation.json');
const staticRun = read('tests/fixtures/prune/mutation-static.json');
const timing = readCaseTimes(
  JSON.parse(readFileSync('tests/fixtures/prune/vitest-times.json', 'utf8')),
  'C:/work/hippo',
);
const [[staticFile, { mutants: staticMutants }]] = Object.entries(staticRun.files);
const killer = `${Object.keys(staticRun.testFiles ?? {})[0]}#Cards > creates, claims, beats, blocks, reviews and completes, promoting children whose parents are all done`;
const times = { ...timing.times, [killer]: 1 };

/** The main run, which plants the static fixture's mutant only while tests run: ignored, or a hybrid a test also reaches. */
function mainWith(mutant: Partial<Mutant>): MutationReport {
  const base = structuredClone(report);
  base.files[`C:/work/hippo/${staticFile}`] = {
    mutants: [{ ...staticMutants[0], coveredBy: [], killedBy: [], ...mutant }],
  };
  return base;
}

function survivedAtLoad(): MutationReport {
  const after = structuredClone(staticRun);
  Object.values(after.files)[0].mutants[0] = { ...staticMutants[0], status: 'Survived', killedBy: [] };
  return after;
}

const ignored = mainWith({ status: 'Ignored' });
const caseOf = (matrix: ReturnType<typeof killMatrix>, key: string) => matrix.cases.find((c) => c.key === key);

describe('scripts/prune/report.mjs', () => {
  it('counts the killers of a static mutant as covering it, though Stryker lists no coveredBy for one, and keeps the case that alone kills it', () => {
    expect(staticMutants[0]).toMatchObject({ static: true, status: 'Killed', coveredBy: [] });
    const merged = killMatrix(mergeReports([ignored, staticRun]), { times });
    expect(caseOf(merged, killer)).toMatchObject({ kills: 1, unique: 1, covers: 1, reason: 'cover' });
  });

  it('keeps the load-time result of a mutant a test also reaches at run time apart, so the case that catches only the load-time change stays', () => {
    const hybrid = mergeReports([mainWith({ status: 'Killed', coveredBy: ['1'], killedBy: ['1'] }), staticRun]);
    expect(hybrid.files[staticFile].mutants.map((m) => [m.status, m.atLoad])).toEqual([
      ['Killed', false],
      ['Killed', true],
    ]);
    const matrix = killMatrix(hybrid, { times });
    expect(caseOf(matrix, killer)).toMatchObject({ kills: 1, unique: 1, reason: 'cover' });
    expect(caseOf(matrix, 'tests/store/a.test.ts#a > two')?.kills).toBe(3);
  });

  it('counts a static mutant caught before a cut and survived after it as lost, and one no after run planted at load as unverified', () => {
    const before = mergeReports([ignored, staticRun]);
    const key = `${staticFile}@9:28-9:86 ArrowFunction () => undefined (at load)`;
    expect(lostMutants(before, mergeReports([ignored, survivedAtLoad()])).lost).toEqual([
      { key, from: 'Killed', to: 'Survived' },
    ]);
    expect(lostMutants(before, mergeReports([ignored])).unverified).toContainEqual({
      key,
      from: 'Killed',
      to: 'missing',
    });
  });

  it('refuses a report that cannot tell a load-time result from a run-time one, or that ran related tests only', () => {
    const filtered = { ...staticRun, config: { ignoreStatic: false, testFiles: ['tests/store/a.test.ts'] } };
    expect(() => mergeReports([filtered])).toThrow(/ran with testFiles/);
    expect(() => mergeReports([{ ...staticRun, config: undefined }])).toThrow(/no config.ignoreStatic/);
    const related = { ...report, config: { ignoreStatic: true, testFiles: [], vitest: { related: true } } };
    expect(() => mergeReports([related])).toThrow(/vitest.related false/);
  });

  it('lets a later report give a timed-out or crashed mutant a definite status, and keeps a definite status over a later blocking one', () => {
    const rerun = structuredClone(report);
    const mutants = Object.values(rerun.files)[0].mutants;
    Object.assign(mutants[4], { status: 'Killed', killedBy: ['4'] });
    Object.assign(mutants[0], { status: 'Timeout', killedBy: [] });
    const merged = mergeReports([report, rerun]);
    expect(Object.values(merged.files)[0].mutants.map((m) => m.status)).toEqual([
      'Killed',
      'Killed',
      'Killed',
      'Survived',
      'Killed',
      'Killed',
      'NoCoverage',
      'RuntimeError',
    ]);
    expect(killMatrix(merged, timing).blocking.map((b) => b.status)).toEqual(['RuntimeError']);
  });

  it('lists the lines of every static mutant under each prefix, ignored or also hit at run time, one range per run of touching lines', () => {
    const at = (line: number, to = line) => ({ start: { line, column: 1 }, end: { line: to, column: 2 } });
    const planted = (id: string, line: number, status: string): Mutant => ({
      id,
      mutatorName: 'StringLiteral',
      status,
      static: true,
      location: at(line),
      coveredBy: [],
      killedBy: [],
    });
    const base = structuredClone(report);
    Object.values(base.files)[0].mutants.push(
      planted('9', 9, 'Survived'),
      planted('10', 3, 'Ignored'),
      { ...planted('11', 4, 'Ignored'), location: at(4, 6) },
      planted('12', 5, 'Killed'),
      { ...planted('13', 12, 'Ignored'), static: false },
    );
    base.files['C:/work/hippo/src/api/b.ts'] = { mutants: [planted('14', 1, 'Ignored')] };
    expect(staticLines(base, ['src/store/'])).toEqual(['src/store/a.ts:3-6', 'src/store/a.ts:9-9']);
  });
});
