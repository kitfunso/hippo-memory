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

describe('scripts/prune/lost.mjs', () => {
  it('counts a mutant caught, timed out or crashed before and survived or uncovered after as lost, and one gone from the second report as missing', () => {
    const result = lostMutants(
      before,
      afterWith({ '2': 'Survived', '3': null, '5': 'Killed', '6': 'NoCoverage', '8': 'Survived' }),
    );
    expect(result.lost.map((l) => [l.key.split(' ')[0], l.from, l.to])).toEqual([
      ['src/store/a.ts@2:1-2:2', 'Killed', 'Survived'],
      ['src/store/a.ts@6:1-6:2', 'Killed', 'NoCoverage'],
      ['src/store/a.ts@8:1-8:2', 'RuntimeError', 'Survived'],
    ]);
    expect(result.missing).toEqual(['src/store/a.ts@3:1-3:2 StringLiteral ']);
    expect(result.moves).toEqual({
      'Killed -> Killed': 1,
      'Killed -> Survived': 1,
      'Killed -> NoCoverage': 1,
      'Survived -> Survived': 1,
      'Timeout -> Killed': 1,
      'NoCoverage -> NoCoverage': 1,
      'RuntimeError -> Survived': 1,
    });
  });

  it('finds nothing lost when every mutant keeps its status', () => {
    expect(lostMutants(before, afterWith({}))).toMatchObject({ lost: [], missing: [] });
  });
});
