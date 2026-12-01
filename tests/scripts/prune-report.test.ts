import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { killMatrix, readCaseTimes, type MutationReport } from '../../scripts/prune/kill-matrix.mjs';
import { lostMutants } from '../../scripts/prune/lost.mjs';
import { mergeReports, staticLines, type Mutant } from '../../scripts/prune/report.mjs';

const report: MutationReport = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));
const timing = readCaseTimes(
  JSON.parse(readFileSync('tests/fixtures/prune/vitest-times.json', 'utf8')),
  report.projectRoot ?? '',
);

const at = (line: number, to = line) => ({ start: { line, column: 1 }, end: { line: to, column: 2 } });
const planted = (id: string, line: number, status: string, killedBy: string[] = []): Mutant => ({
  id,
  mutatorName: 'StringLiteral',
  status,
  static: true,
  location: at(line),
  coveredBy: killedBy,
  killedBy,
});

/** The fixture with one static mutant its own run left out. */
function withStatic(): MutationReport {
  const base = structuredClone(report);
  Object.values(base.files)[0].mutants.push(planted('9', 9, 'Ignored'));
  return base;
}

/** A second run, from another checkout with its own test ids, over the static mutant and over mutant 2. */
function staticRun(status: string): MutationReport {
  return {
    projectRoot: 'D:/other/hippo',
    files: {
      'D:/other/hippo/src/store/a.ts': {
        mutants: [
          planted('1', 9, status, status === 'Killed' ? ['s4'] : []),
          { id: '2', mutatorName: 'BooleanLiteral', status: 'Survived', location: at(2), coveredBy: [], killedBy: [] },
        ],
      },
    },
    testFiles: { 'D:/other/hippo/tests/api/b.test.ts': { tests: [{ id: 's4', name: 'b > five' }] } },
  };
}

describe('scripts/prune/report.mjs', () => {
  it('fills a static mutant one run left out from another run, matching tests by file and name, and keeps the case that alone kills it', () => {
    const alone = killMatrix(withStatic(), timing).cases.find((c) => c.key.endsWith('#b > five'));
    expect(alone?.reason).toBe('redundant');
    const merged = killMatrix(mergeReports([withStatic(), staticRun('Killed')]), timing);
    expect(merged.status).toEqual({ Killed: 5, Survived: 1, Timeout: 1, NoCoverage: 1, RuntimeError: 1 });
    expect(merged.cases.find((c) => c.key === 'tests/api/b.test.ts#b > five')).toMatchObject({
      reason: 'cover',
      unique: 1,
    });
  });

  it('counts a static mutant caught before a cut and survived after it as lost once both runs are merged', () => {
    const before = mergeReports([withStatic(), staticRun('Killed')]);
    const after = mergeReports([withStatic(), staticRun('Survived')]);
    expect(lostMutants(before, after).lost.map((l) => [l.key, l.from, l.to])).toEqual([
      ['src/store/a.ts@9:1-9:2 StringLiteral ', 'Killed', 'Survived'],
    ]);
  });

  it('lists the lines of the static mutants a run left out under each prefix, one range per run of touching lines', () => {
    const base = withStatic();
    Object.values(base.files)[0].mutants.push(
      planted('10', 3, 'Ignored'),
      { ...planted('11', 4, 'Ignored'), location: at(4, 6) },
      planted('12', 5, 'Ignored'),
      { ...planted('13', 12, 'Ignored'), static: false },
    );
    base.files['C:/work/hippo/src/api/b.ts'] = { mutants: [planted('14', 1, 'Ignored')] };
    expect(staticLines(base, ['src/store/'])).toEqual(['src/store/a.ts:3-6', 'src/store/a.ts:9-9']);
  });
});
