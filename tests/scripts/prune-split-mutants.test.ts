import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AloneVerdict } from '../../scripts/prune/clause-plants.mjs';
import { killMatrix, readCaseTimes, type MutationReport } from '../../scripts/prune/kill-matrix.mjs';
import { mergeReports } from '../../scripts/prune/report.mjs';
import { blockingMutants, orderCases, settle, settledReport } from '../../scripts/prune/split-mutants.mjs';

const report: MutationReport = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));
const timing = readCaseTimes(
  JSON.parse(readFileSync('tests/fixtures/prune/vitest-times.json', 'utf8')),
  report.projectRoot ?? '',
);
const five = 'tests/api/b.test.ts#b > five';
const six = 'tests/api/b.test.ts#b > six';
const three = 'tests/api/b.test.ts#b > three';
const verdicts = (answers: Record<string, AloneVerdict>) => {
  const asked: string[] = [];
  const runAlone = async (id: string) => {
    asked.push(id);
    return answers[id] ?? { id, killed: false };
  };
  return { asked, runAlone };
};

describe('scripts/prune/split-mutants.mjs', () => {
  it('lists each timed-out or crashed mutant with the cases that cover it, by name', () => {
    expect(blockingMutants(report)).toEqual([
      { file: 'src/store/a.ts', id: '5', atLoad: false, cases: [five, six] },
      { file: 'src/store/a.ts', id: '8', atLoad: false, cases: [three] },
    ]);
  });

  it('gives a static mutant of a load-time pass with no coverage every case, and a run-time one none', () => {
    const atLoad = structuredClone(report);
    atLoad.config = { ignoreStatic: false, testFiles: [], vitest: { related: false } };
    const [file] = Object.values(atLoad.files);
    file.mutants = [{ ...file.mutants[4], static: true, coveredBy: [] }];
    expect(blockingMutants(atLoad)[0]).toMatchObject({ atLoad: true, cases: expect.arrayContaining([five, six]) });
    expect(blockingMutants(atLoad)[0].cases).toHaveLength(8);
    const runTime = structuredClone(atLoad);
    runTime.config = report.config;
    expect(blockingMutants(runTime)[0]).toMatchObject({ atLoad: false, cases: [] });
  });

  it('runs the cases the cut keeps first', () => {
    expect(orderCases([five, six, three], new Set([six]))).toEqual([six, five, three]);
  });

  it('stops at the first case that hangs or fails alone and names it the killer', async () => {
    const { asked, runAlone } = verdicts({ [six]: { id: six, killed: true, how: 'hung' } });
    expect(await settle([five, six, three], runAlone)).toEqual({
      status: 'Killed',
      statusReason: 'hung alone; 1 covering cases passed alone before it, 1 not run alone',
      killedBy: [six],
    });
    expect(asked).toEqual([five, six]);
  });

  it('keeps a mutant blocking when no case fails or hangs alone, or a run alone gives no answer', async () => {
    expect(await settle([five, six], verdicts({}).runAlone)).toMatchObject({ status: 'RuntimeError', killedBy: [] });
    const broken = verdicts({ [five]: { id: five, error: 'vitest wrote no report' } });
    expect(await settle([five, six], broken.runAlone)).toMatchObject({
      status: 'RuntimeError',
      statusReason: `${five} alone: vitest wrote no report`,
    });
    expect(broken.asked).toEqual([five]);
    expect(await settle([], verdicts({}).runAlone)).toBeNull();
  });

  it('writes a report whose settled mutants replace the blocking ones when merged, so the matrix sees the killer', () => {
    const outcomes = new Map([
      ['src/store/a.ts|5', { status: 'Killed', statusReason: 'hung alone', killedBy: [six] }],
      ['src/store/a.ts|8', { status: 'Killed', statusReason: 'failed alone', killedBy: [three] }],
    ]);
    const settled = settledReport(report, outcomes);
    expect(Object.values(settled.files)[0].mutants.map((m) => [m.id, m.status, m.killedBy])).toEqual([
      ['5', 'Killed', [six]],
      ['8', 'Killed', [three]],
    ]);
    const before = killMatrix(mergeReports([report]), timing);
    const after = killMatrix(mergeReports([report, settled]), timing);
    expect(before.blocking).toHaveLength(2);
    expect(after).toMatchObject({ status: { Killed: 6, Survived: 1, NoCoverage: 1 }, blocking: [] });
    expect(after.cases.find((c) => c.key === six)?.kills).toBe(2);
  });
});
