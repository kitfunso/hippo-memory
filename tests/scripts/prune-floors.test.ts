import { describe, expect, it } from 'vitest';
import { checkFloors } from '../../scripts/prune/floors.mjs';

const thresholds = { lines: 90, branches: 82, functions: 95, statements: 89 };
const summary = {
  total: { lines: { pct: 90 }, branches: { pct: 81.99 }, functions: { pct: 96 }, statements: { pct: 89 } },
};

describe('scripts/prune/floors.mjs', () => {
  it('passes each of the four coverage floors the kept suite meets and fails one it falls below', () => {
    expect(checkFloors(summary, thresholds).map((r) => [r.metric, r.ok])).toEqual([
      ['lines', true],
      ['branches', false],
      ['functions', true],
      ['statements', true],
    ]);
  });

  it('refuses a summary or a config that lacks one of the four', () => {
    expect(() => checkFloors({ total: {} }, thresholds)).toThrow(/no lines percentage/);
    expect(() => checkFloors(summary, { lines: 90 })).toThrow(/no branches floor/);
  });
});
