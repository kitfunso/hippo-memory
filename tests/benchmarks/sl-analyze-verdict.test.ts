// tests/benchmarks/sl-analyze-verdict.test.ts
import { describe, it, expect } from 'vitest';
import { computeVerdict } from '../../benchmarks/sequential-learning/analyze-v1.7.7.mjs';

describe('computeVerdict', () => {
  it.each([
    [
      'returns SUPPORTED when delta >= 0.10 AND ciLow > 0 AND sanity passes AND tiePass',
      0.05,
      0.13,
      0.04,
      0.22,
      0,
      'SUPPORTED',
    ],
    ['returns NOT_SUPPORTED when delta < 0.10', 0.13, 0.05, 0.01, 0.09, 0, 'NOT_SUPPORTED'],
    ['returns HOOK_FAIL when sanity passes but hook failures > 0', 0.05, 0.13, 0.04, 0.22, 1, 'HOOK_FAIL'],
  ] as const)('%s', (_title, p1, p2, p3, p4, p5, p7) => {
    expect(
      computeVerdict({
        c2Late: 0.18,
        c3Late: p1,
        delta: p2,
        ciLow: p3,
        ciHigh: p4,
        hookFailures: { push: p5, complete: 0 },
        sanityPass: true,
        tiePass: true,
      }),
    ).toBe(p7);
  });

  it('returns NOT_SUPPORTED when ciLow <= 0 even if delta >= 0.10', () => {
    expect(
      computeVerdict({
        c2Late: 0.18,
        c3Late: 0.05,
        delta: 0.13,
        ciLow: -0.02,
        ciHigh: 0.28,
        hookFailures: { push: 0, complete: 0 },
        sanityPass: true,
        tiePass: true,
      }),
    ).toBe('NOT_SUPPORTED');
  });

  it('returns SANITY_FAIL when sanityPass is false (overrides everything)', () => {
    expect(
      computeVerdict({
        c2Late: 0.0,
        c3Late: 0.0,
        delta: 0.0,
        ciLow: 0.0,
        ciHigh: 0.0,
        hookFailures: { push: 0, complete: 0 },
        sanityPass: false,
        tiePass: true,
      }),
    ).toBe('SANITY_FAIL');
  });

  // Post-review P1-2 — tie-degeneracy guard
  it('returns NOT_SUPPORTED when tiePass=false even if delta >= 0.10 AND ciLow > 0', () => {
    expect(
      computeVerdict({
        c2Late: 0.18,
        c3Late: 0.05,
        delta: 0.13,
        ciLow: 0.04,
        ciHigh: 0.22,
        hookFailures: { push: 0, complete: 0 },
        sanityPass: true,
        tiePass: false, // degenerate
      }),
    ).toBe('NOT_SUPPORTED');
  });

  // POST-AUDIT P1-2 (v1.7.8) — verdict-precedence chain locked.
  // sanityPass=false MUST win over hookFailures, tiePass, AND a SUPPORTED-shaped
  // delta+ciLow. SANITY_FAIL is the highest-precedence outcome.
  it('precedence: sanityPass=false wins over hook+tie+SUPPORTED-shaped numbers', () => {
    expect(
      computeVerdict({
        c2Late: 0.18,
        c3Late: 0.05,
        delta: 0.13,
        ciLow: 0.04,
        ciHigh: 0.22,
        hookFailures: { push: 1, complete: 0 }, // would normally trigger HOOK_FAIL
        sanityPass: false, // overrides everything
        tiePass: false, // would normally trigger NOT_SUPPORTED
      }),
    ).toBe('SANITY_FAIL');
  });

  // POST-AUDIT P1-2 (v1.7.8) — hookFailures wins over tiePass + SUPPORTED-shaped
  // numbers when sanityPass is true. HOOK_FAIL is precedence rank 2.
  it('precedence: hookFailures wins over tiePass+SUPPORTED-shaped numbers when sanity passes', () => {
    expect(
      computeVerdict({
        c2Late: 0.18,
        c3Late: 0.05,
        delta: 0.13,
        ciLow: 0.04,
        ciHigh: 0.22,
        hookFailures: { push: 0, complete: 1 }, // single complete failure -> HOOK_FAIL
        sanityPass: true,
        tiePass: false,
      }),
    ).toBe('HOOK_FAIL');
  });
});
