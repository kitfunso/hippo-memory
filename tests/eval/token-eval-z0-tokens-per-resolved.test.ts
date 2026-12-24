// The Z0 report gives each arm's tokens per resolved task beside its dollars (reading 15).
import { expect, it } from 'vitest';
import { GRADING, PRICES, generate, type Z0Record } from '../fixtures/z0-gen.js';
import { analyzeZ0, buildReport, parseArgs, renderText } from '../../scripts/token-eval/z0-analyze.mjs';

const tokensOf = (r: Z0Record): number => [r.usage?.firstSession, r.usage?.extra]
  .flatMap((u) => (u ? [u.inputTokens, u.cacheWriteTokens, u.cacheReadTokens, u.outputTokens] : []))
  .reduce((a, b) => a + b, 0);

it('divides every scored token of an arm by its resolved tasks, and prints n/a when none resolved', () => {
  const { records, plan } = generate({ arms: ['A0', 'A1', 'A2', 'A4'], knobs: { A0: { resolve: 0 }, A2: { cost: 1.5 } } });
  const inputs = { planCells: plan, prices: PRICES, grading: GRADING, warnings: [] };
  const args = parseArgs(['--runs', 'r', '--plan', 'p', '--prices', 'c', '--iterations', '50']);
  const analysis = analyzeZ0(records, { ...inputs, iterations: 50, unblind: true, refuse: () => null });
  const text = renderText(buildReport(analysis, inputs, args, null, []));
  for (const arm of ['A1', 'A2']) {
    const mine = analysis.filtered.scored.filter((r: Z0Record) => r.arm === arm);
    const expected = mine.map(tokensOf).reduce((a: number, b: number) => a + b, 0) / mine.filter((r: Z0Record) => r.resolved).length;
    expect(analysis.reported?.perArm[arm].tokensPerResolved.estimate).toBeCloseTo(expected, 6);
    expect(text).toMatch(new RegExp(`  ${arm}: .*, tokens per resolved ${expected.toFixed(0)} \\[\\d+, \\d+\\], stale-follow`));
  }
  expect(text).toMatch(/  A0: .*, tokens per resolved n\/a \[n\/a, n\/a\], stale-follow/);
});
