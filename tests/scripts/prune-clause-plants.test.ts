import { describe, expect, it } from 'vitest';
import {
  buildReport,
  caseResults,
  judgeAlone,
  judgePlant,
  plantsOf,
  readDiscovery,
  reusedPlants,
  splitVerdict,
} from '../../scripts/prune/clause-plants.mjs';
import { killMatrix } from '../../scripts/prune/kill-matrix.mjs';
import { mergeReports } from '../../scripts/prune/report.mjs';

const SQL = 'SELECT id FROM cards WHERE tenant_id = ? AND status = ?';
const seen = (sites: string[], cases: string[], invalid: Record<string, string> = {}) =>
  JSON.stringify({ sql: SQL, sites, cases, invalid });
const statements = readDiscovery([
  seen(['src/store/sqlite/records/cards.ts:20'], ['tests/a.test.ts#a > one']),
  seen(['src/store/sqlite/records/cards.ts:12'], ['tests/b.test.ts#'], { 3: 'no such column' }),
]);
const baseline = new Map([
  ['tests/a.test.ts#a > one', 'passed'],
  ['tests/a.test.ts#a > two', 'passed'],
  ['tests/b.test.ts#b > three', 'passed'],
  ['tests/c.test.ts#c > four', 'passed'],
]);
const files = new Set(['tests/a.test.ts', 'tests/b.test.ts']);
const run = (results: [string, string][] | null, extra = {}) => ({
  timedOut: false,
  limitMs: 1000,
  applied: true,
  results: results && new Map(results),
  ...extra,
});

describe('scripts/prune/clause-plants.mjs', () => {
  it('merges what each worker saw of a statement and plants each variant that compiles at its first site', () => {
    const [s] = statements.values();
    expect([...s.sites]).toHaveLength(2);
    expect([...s.cases]).toEqual(['tests/a.test.ts#a > one', 'tests/b.test.ts#']);
    const plants = plantsOf(statements);
    expect(plants.map((p) => p.replacement.replace(/ \[sql \w+\]$/, ''))).toEqual([
      'drop WHERE AND term: tenant_id = ?',
      'flip = to != in WHERE: tenant_id = ?',
      'drop WHERE AND term: status = ?',
    ]);
    expect(plants[0]).toMatchObject({ file: 'src/store/sqlite/records/cards.ts', location: { start: { line: 12 } } });
  });

  it('numbers a variant whose clause and change repeat in one statement', () => {
    const sql = 'SELECT id FROM cards WHERE id = ? AND tenant_id IN (SELECT tenant_id FROM cards WHERE id = ?)';
    const twice = readDiscovery([JSON.stringify({ sql, sites: ['src/x.ts:1'], cases: [], invalid: {} })]);
    const dropped = plantsOf(twice)
      .map((p) => p.replacement.replace(/ \[sql \w+\]$/, ''))
      .filter((r) => r.startsWith('drop WHERE AND term: id = ?'));
    expect(dropped).toEqual(['drop WHERE AND term: id = ?', 'drop WHERE AND term: id = ? (2)']);
  });

  it('counts as killers the cases of the run files that passed with no plant and did not pass with it', () => {
    const results: [string, string][] = [
      ['tests/a.test.ts#a > one', 'failed'],
      ['tests/a.test.ts#a > two', 'passed'],
    ];
    expect(judgePlant(run(results), baseline, files)).toEqual({
      status: 'Killed',
      killedBy: ['tests/a.test.ts#a > one', 'tests/b.test.ts#b > three'],
    });
    const passing: [string, string][] = [...baseline.keys()].map((id) => [id, 'passed']);
    expect(judgePlant(run(passing), baseline, files)).toEqual({ status: 'Survived', killedBy: [] });
  });

  it('gives a plant that timed out, wrote no report or never ran no kill and a blocking status', () => {
    expect(judgePlant(run([], { timedOut: true }), baseline, files)).toMatchObject({ status: 'Timeout', killedBy: [] });
    expect(judgePlant(run(null), baseline, files)).toMatchObject({
      status: 'RuntimeError',
      statusReason: 'vitest wrote no report',
    });
    expect(judgePlant(run([], { applied: false }), baseline, files)).toMatchObject({
      status: 'RuntimeError',
      statusReason: expect.stringMatching(/never ran/),
    });
  });

  it('settles a timed-out plant case by case: a case that hangs or fails alone kills it, and anything less stays blocking', () => {
    const one = 'tests/a.test.ts#a > one';
    const two = 'tests/a.test.ts#a > two';
    const hung = judgeAlone(run(null, { timedOut: true }), one);
    const passed = judgeAlone(run([[two, 'passed']]), two);
    const failed = judgeAlone(run([[two, 'failed']]), two);
    expect(hung).toEqual({ id: one, killed: true, how: 'hung' });
    expect(passed).toEqual({ id: two, killed: false });
    expect(splitVerdict([hung, passed])).toMatchObject({ status: 'Killed', killedBy: [one] });
    expect(splitVerdict([failed, hung])).toMatchObject({ status: 'Killed', killedBy: [one, two] });
    expect(splitVerdict([passed])).toMatchObject({ status: 'RuntimeError', killedBy: [] });
    expect(judgeAlone(run([[two, 'skipped']]), two)).toMatchObject({
      error: expect.stringMatching(/did not run alone/),
    });
    expect(judgeAlone(run([]), two)).toMatchObject({ error: expect.stringMatching(/missing/) });
    expect(judgeAlone(run([[two, 'failed']], { applied: false }), two)).toMatchObject({
      error: 'it failed alone without reaching the plant',
    });
    expect(judgeAlone(run([[two, 'passed']], { applied: false }), two)).toEqual({ id: two, killed: false });
    expect(judgeAlone(run([[two, 'pending']], { applied: false }), two)).toEqual({
      id: two,
      killed: true,
      how: 'crashed',
    });
    expect(splitVerdict([hung, judgeAlone(run(null), two)])).toMatchObject({
      status: 'RuntimeError',
      statusReason: `${two} alone: vitest wrote no report`,
    });
  });

  it('reruns only the plants an earlier report left without a definite status when asked', () => {
    const plants = plantsOf(statements);
    const statuses = ['Killed', 'Timeout', 'Survived'];
    const outcomes = plants.map((_, i) => ({ status: statuses[i], killedBy: [], coveredBy: [] }));
    const earlier = buildReport({ root: 'C:/w', plants, outcomes, baseline, area: ['src/'], testFiles: [...files] });
    expect(reusedPlants(earlier, false).map((p) => p.replacement)).toEqual(plants.map((p) => p.replacement));
    expect(reusedPlants(earlier, true)).toEqual([
      {
        file: plants[1].file,
        location: plants[1].location,
        replacement: plants[1].replacement,
        plant: plants[1].plant,
      },
    ]);
  });

  it('writes a report the kill matrix merges, with each plant a mutant of its own', () => {
    const plants = plantsOf(statements);
    const outcomes = plants.map((_, i) =>
      i === 0
        ? { status: 'Killed', killedBy: ['tests/a.test.ts#a > one'], coveredBy: ['tests/a.test.ts#a > one'] }
        : { status: 'Survived', killedBy: [], coveredBy: ['tests/a.test.ts#a > one'] },
    );
    const report = buildReport({ root: 'C:/w', plants, outcomes, baseline, area: ['src/'], testFiles: [...files] });
    const results = caseResults(
      {
        testResults: [
          {
            name: 'C:/w/tests/a.test.ts',
            assertionResults: [{ ancestorTitles: ['a'], title: 'one', status: 'passed' }],
          },
        ],
      },
      'C:/w',
    );
    expect([...results]).toEqual([['tests/a.test.ts#a > one', 'passed']]);
    const times = Object.fromEntries([...baseline.keys()].map((id) => [id, 1]));
    const matrix = killMatrix(mergeReports([report]), { times });
    expect(matrix).toMatchObject({ status: { Killed: 1, Survived: 2 }, killed: 1, uncovered: 0, blocking: [] });
    expect(matrix.cases.find((c) => c.key === 'tests/a.test.ts#a > one')).toMatchObject({ unique: 1, reason: 'cover' });
  });
});
