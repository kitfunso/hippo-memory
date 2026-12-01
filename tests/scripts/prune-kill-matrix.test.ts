import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { killMatrix, ownerRules, readCaseTimes, type MutationReport } from '../../scripts/prune/kill-matrix.mjs';

const report = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));
const timing = readCaseTimes(
  JSON.parse(readFileSync('tests/fixtures/prune/vitest-times.json', 'utf8')),
  report.projectRoot,
);

const decisions = (result: ReturnType<typeof killMatrix>) =>
  Object.fromEntries(result.cases.map((c) => [c.key.split('#')[1], c.reason]));

describe('scripts/prune/kill-matrix.mjs', () => {
  it('keeps the fewest cases that kill every killed mutant, the faster case on a tie, and one case per file, and cuts the rest', () => {
    const result = killMatrix(report, timing);
    expect(result.status).toEqual({ Killed: 4, Survived: 1, Timeout: 1, NoCoverage: 1, RuntimeError: 1 });
    expect(result.killed).toBe(4);
    expect(result.uncovered).toBe(0);
    expect(decisions(result)).toEqual({
      'a > one': 'redundant',
      'a > two': 'cover',
      'b > three': 'redundant',
      'b > four': 'cover',
      'b > five': 'redundant',
      'b > six': 'cover',
      'b > seven': 'no-area-coverage',
      'c > eight': 'last-in-file',
    });
  });

  it('lists each covered mutant that timed out or crashed, so no cut is authorized until a rerun gives it a definite status', () => {
    expect(killMatrix(report, timing).blocking).toEqual([
      { key: 'src/store/a.ts@5:1-5:2 ConditionalExpression ', status: 'Timeout', reason: '' },
      { key: 'src/store/a.ts@8:1-8:2 BlockStatement ', status: 'RuntimeError', reason: '' },
    ]);
  });

  it('keeps the owner of a planted defect and the proof of a catalogued invariant', () => {
    const owners = ownerRules({
      plants: [{ owner: 'tests/store/a.test.ts', assertion: 'one' }],
      catalogue: [{ proof: 'tests/api/b.test.ts > b > five' }, { proof: 'tests/store/c.test.ts' }, {}],
    });
    expect(owners).toEqual(['tests/store/a.test.ts#one', 'tests/api/b.test.ts#b > five', 'tests/store/c.test.ts']);
    const kept = decisions(killMatrix(report, { ...timing, owners }));
    expect([kept['a > one'], kept['b > five'], kept['c > eight']]).toEqual(['owner', 'owner', 'owner']);
  });

  it('counts kills and unique kills per case and marks a case whose file reaches the area only through others', () => {
    const rows = Object.fromEntries(killMatrix(report, timing).cases.map((c) => [c.key, c]));
    expect(rows['tests/store/a.test.ts#a > two']).toMatchObject({
      kills: 2,
      unique: 1,
      covers: 2,
      direct: true,
      keep: true,
    });
    expect(rows['tests/api/b.test.ts#b > four']).toMatchObject({
      kills: 1,
      unique: 0,
      ms: 10,
      direct: false,
      keep: true,
    });
    expect(rows['tests/api/b.test.ts#b > five']).toMatchObject({ kills: 0, covers: 2, keep: false });
    const narrow = killMatrix(report, { ...timing, area: 'src/store/sqlite/' }).cases;
    expect(narrow.find((c) => c.key === 'tests/store/a.test.ts#a > two')?.direct).toBe(false);
  });

  it('keeps the cases under a path prefix or with a title a rule names, and a case whose name is not unique in its file', () => {
    const named = decisions(killMatrix(report, { ...timing, keep: ['tests/store/a.test.ts#one', 'tests/store/c'] }));
    expect(named['a > one']).toBe('rule');
    expect(named['c > eight']).toBe('rule');
    expect(decisions(killMatrix(report, { ...timing, keep: ['tests/store/a.test.ts#ne'] }))['a > one']).toBe(
      'redundant',
    );
    expect(timing.duplicates).toEqual(['tests/api/b.test.ts#b > seven']);
    const twin = killMatrix(report, { times: timing.times, duplicates: ['tests/api/b.test.ts#b > five'] });
    expect(decisions(twin)['b > five']).toBe('duplicate-name');
  });

  it('drops a greedy pick that later picks made redundant', () => {
    const at = (line: number) => ({ start: { line, column: 1 }, end: { line, column: 2 } });
    const killedBy = [['a', 'b'], ['a', 'b'], ['a', 'c'], ['a', 'c'], ['b'], ['c']];
    const three: MutationReport = {
      projectRoot: 'C:/w',
      files: {
        'C:/w/src/x.ts': {
          mutants: killedBy.map((by, i) => ({
            id: String(i),
            mutatorName: 'StringLiteral',
            status: 'Killed',
            location: at(i + 1),
            coveredBy: by,
            killedBy: by,
          })),
        },
      },
      testFiles: {
        'C:/w/tests/x.test.ts': {
          tests: ['a', 'b', 'c'].map((id) => ({ id, name: `x > ${id}` })),
        },
      },
    };
    const times = { 'tests/x.test.ts#x > a': 1, 'tests/x.test.ts#x > b': 1, 'tests/x.test.ts#x > c': 1 };
    const result = killMatrix(three, { times });
    expect(decisions(result)).toEqual({ 'x > a': 'redundant', 'x > b': 'cover', 'x > c': 'cover' });
    expect(result.uncovered).toBe(0);
  });

  it('refuses to decide without the vitest run times of every case', () => {
    const partial = Object.fromEntries(Object.entries(timing.times).filter(([key]) => !key.endsWith('#a > one')));
    expect(() => killMatrix(report, { times: partial })).toThrow(
      /1 cases of the mutation report are not in the vitest report/,
    );
  });
});
