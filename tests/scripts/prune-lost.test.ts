import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { MutationReport } from '../../scripts/prune/kill-matrix.mjs';
import { lostMutants } from '../../scripts/prune/lost.mjs';

const before: MutationReport = JSON.parse(readFileSync('tests/fixtures/prune/mutation.json', 'utf8'));

function afterWith(statuses: Record<string, string | null>) {
  const after = structuredClone(before);
  const [file] = Object.values(after.files);
  file.mutants = file.mutants
    .filter((m) => statuses[m.id] !== null)
    .map((m) => ({ ...m, status: statuses[m.id] ?? m.status }));
  return after;
}

const brief = (list: { key: string; from: string; to: string }[]) =>
  list.map((l) => [l.key.split(' ')[0], l.from, l.to]);

describe('scripts/prune/lost.mjs', () => {
  it('counts a mutant caught before and survived or uncovered after as lost, and one gone, ignored, timed out or crashed on either side and not caught after as unverified', () => {
    const result = lostMutants(
      before,
      afterWith({ '1': 'Ignored', '2': 'Survived', '3': null, '5': 'Killed', '6': 'NoCoverage', '8': 'Survived' }),
    );
    expect(brief(result.lost)).toEqual([
      ['src/store/a.ts@2:1-2:2', 'Killed', 'Survived'],
      ['src/store/a.ts@6:1-6:2', 'Killed', 'NoCoverage'],
    ]);
    expect(brief(result.unverified)).toEqual([
      ['src/store/a.ts@1:1-1:2', 'Killed', 'Ignored'],
      ['src/store/a.ts@3:1-3:2', 'Killed', 'missing'],
      ['src/store/a.ts@8:1-8:2', 'RuntimeError', 'Survived'],
    ]);
    expect(result.moves).toEqual({
      'Killed -> Ignored': 1,
      'Killed -> Survived': 1,
      'Killed -> missing': 1,
      'Killed -> NoCoverage': 1,
      'Survived -> Survived': 1,
      'Timeout -> Killed': 1,
      'NoCoverage -> NoCoverage': 1,
      'RuntimeError -> Survived': 1,
    });
  });

  it('counts a mutant caught before and timed out after as unverified, not as caught', () => {
    expect(brief(lostMutants(before, afterWith({ '2': 'Timeout', '5': 'Killed', '8': 'Killed' })).unverified)).toEqual([
      ['src/store/a.ts@2:1-2:2', 'Killed', 'Timeout'],
    ]);
  });

  it('keeps a mutant that timed out or crashed on both sides unverified until a rerun gives it a status', () => {
    expect(brief(lostMutants(before, afterWith({})).unverified)).toEqual([
      ['src/store/a.ts@5:1-5:2', 'Timeout', 'Timeout'],
      ['src/store/a.ts@8:1-8:2', 'RuntimeError', 'RuntimeError'],
    ]);
  });

  it('finds nothing lost or unverified when every mutant keeps its status and the blocking ones are caught after', () => {
    expect(lostMutants(before, afterWith({ '5': 'Killed', '8': 'Killed' }))).toMatchObject({
      lost: [],
      unverified: [],
    });
  });
});
