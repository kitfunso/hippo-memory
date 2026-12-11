// Z0 round 5's read on a synthetic corpus: every arm reaches the report with a value on each line, each primary is coded as the prereg says, and a failed gate withholds only its own tests.
// Also the size run's search on both sides and the budget's cut, overhead and pricing.
import { describe, it, expect } from 'vitest';
import { DESIGNS, OPUS_MODEL, SONNET_MODEL } from '../../scripts/token-eval/arms.mjs';
import { analyzeZ0, buildReport, parseArgs, renderText } from '../../scripts/token-eval/z0-analyze.mjs';
import { GRADING, generate, type Z0Record } from '../fixtures/z0-gen.js';
import { smallestEffect } from '../../scripts/token-eval/z0-size-r5.mjs';
import { cutSpend, ledgerGrowth, projectR5 } from '../../scripts/token-eval/z0-budget-r5.mjs';

const R5 = DESIGNS.r5;
const PRICES = {
  asOf: '2026-11-11',
  models: {
    [OPUS_MODEL]: { inputPerMTok: 4, cacheWritePerMTok: 8, cacheReadPerMTok: 0.2, outputPerMTok: 20 },
    [SONNET_MODEL]: { inputPerMTok: 2, cacheWritePerMTok: 4, cacheReadPerMTok: 0.1, outputPerMTok: 10 },
  },
};
// A2 = 0.1 - 0.4, A1 = 0.4 - 0.9, B1 = (0.35 + 0.45) / 2 - (0.05 + 0.15) / 2 = +0.3, channel = +0.1; S6 - S1 clears G2.
const KNOBS = { S1: 0.9, S2: 0.1, S3: 0.4, S6: 0.05, S7: 0.35, S8: 0.15, S9: 0.45, O6: 0.05, O7: 0.15, O8: 0.05, O9: 0.15 };
const TAUGHT = new Set(['S6', 'S7', 'S8', 'S9', 'O6', 'O7', 'O8', 'O9']);
const firstApply = (r: Z0Record) => r.set === 'R' && r.applyIndex === 1;
interface R5Record extends Z0Record { subagentCalls: number; compactBoundaries: number; claudeMdLines: number; memoryHeld?: boolean; ruleSent?: boolean }

/** The corpus with the round 5 fields the runner writes; `edit` changes them per record. */
function corpus(edit: (r: R5Record) => void = () => {}) {
  const { records, plan } = generate({ arms: R5.arms, knobs: Object.fromEntries(Object.entries(KNOBS).map(([a, fail]) => [a, { fail }])) });
  const recs = records.map((r) => {
    const x: R5Record = { ...r, subagentCalls: 0, compactBoundaries: 0, claudeMdLines: r.arm === 'S3' ? 3 + r.position : 3 };
    if (r.kind === 'apply' && r.arm === 'S3') x.memoryHeld = true;
    if (r.kind === 'apply' && TAUGHT.has(r.arm)) x.ruleSent = true;
    edit(x);
    return x;
  });
  return { recs, plan };
}

// Round 4's S1 repeats less than round 5's, so the drift line reads above 0.
const drift = generate({ arms: ['S1'], knobs: { S1: { fail: 0.5 } } });

function read(edit?: (r: R5Record) => void) {
  const { recs, plan } = corpus(edit);
  const analysis = analyzeZ0(recs, { planCells: plan, prices: PRICES, grading: GRADING, design: R5, unblind: true, refuse: () => null, iterations: 200, seed: 1, drift: { records: drift.records, planCells: drift.plan } });
  return { analysis, text: renderText(buildReport(analysis, { warnings: [], grading: GRADING }, { iterations: 200, seed: 1 }, null, []), R5) };
}

/** The round 5 block of a read; a read without one fails here. */
function r5Block(analysis: ReturnType<typeof analyzeZ0>) {
  const h = analysis.hypotheses;
  if (h === null || !('primaries' in h)) throw new Error('not a round 5 read');
  return h;
}
type Secondary = ReturnType<typeof r5Block>['secondaries'][string];
/** A secondary that ran, in place of the "not run" text. */
const ran = (v: Secondary): v is Exclude<Secondary, string> => typeof v === 'object';

/** Flags the first first-apply record of each of S2's first three repos, so the sensitivity read drops three. */
const flagThree = () => {
  const seen = new Set<string>();
  return (r: R5Record) => {
    if (r.arm === 'S2' && firstApply(r) && r.seed === 1 && !seen.has(r.repo) && seen.size < 3) {
      seen.add(r.repo);
      r.subagentCalls = 1;
    }
  };
};

describe('the round 5 read', () => {
  const { analysis, text } = read(flagThree());
  const lines = text.split('\n');
  const line = (start: string) => lines.find((l) => l.startsWith(start)) ?? '';

  it('puts every arm through with a value on each line', () => {
    expect(analysis.status).toBe('valid');
    expect(text.replace('Codex half not run', '')).not.toMatch(/n\/a|NaN|undefined|null|not run/);
    for (const l of lines) expect(l).not.toMatch(/: [;,]|\[,|, \]|\(\)|: $/);
    for (const arm of R5.arms) {
      expect(line(`${arm}: `)).toMatch(/records of \d+ planned/);
      expect(line(`  ${arm} first applies `)).toMatch(/\d\.\d{3}\/\d\.\d{3}/);
    }
    for (const name of ['label, (O7 + O9) / 2 - (O6 + O8) / 2', 'channel, (O8 + O9) / 2 - (O6 + O7) / 2', 'O7 - O6', 'O9 - O8', 'O8 - O6', 'O9 - O7']) expect(line(`  ${name}: violation `)).toMatch(/units\); excluded/);
    expect(line('store gate pass: S3 ')).toMatch(/S3 (\d+) of \1 \(100\.0%\)/);
    expect(line('delivery gate pass: ')).toMatch(/S6 .*, S7 .*, S8 .*, S9 .*of first applies/);
    expect(line('  S1 drift, ')).toMatch(/shared tasks/);
    expect(line('sensitivity, ')).toContain('without the 3 first applies');
  });

  it('codes each primary as the prereg does, each interval at its Holm level', () => {
    const h = r5Block(analysis);
    const p = h.primaries;
    const est = (name: string) => p[name].codings.violation.estimate;
    expect(est('A2')).toBeLessThan(-0.15);
    expect(est('A1')).toBeLessThan(-0.3);
    expect(est('B1')).toBeGreaterThan(0.15);
    const channel = h.secondaries['channel, (S8 + S9) / 2 - (S6 + S7) / 2'];
    if (!ran(channel)) throw new Error('the channel secondary did not run');
    expect(Math.abs(channel.violation.estimate - 0.1)).toBeLessThan(0.1);
    expect(h.drift.repeats?.violation.estimate).toBeGreaterThan(0.2);
    expect(['A2', 'A1', 'B1'].map((n) => p[n].codings.violation.level).sort()).toEqual([0.05 / 3, 0.025, 0.05].sort());
    expect(line('A2 win')).not.toBe('');
    expect(text).toContain('  hippo cut first-apply repeats by ');
    expect(text).toContain('  saving each correction into `CLAUDE.md` cut repeats by ');
    expect(text).toContain("  the 'No:' label raised first-apply repeats by ");
    expect(h.sensitivity.primaries.A2.codings.violation.units).toBe(p.A2.codings.violation.units - 3);
  });

  it('withholds only the verdicts a failed gate names, and stops on a run without the round 5 fields', () => {
    let n = 0;
    const store = read((r) => {
      if (r.arm === 'S3' && firstApply(r) && n++ % 10 === 0) r.memoryHeld = false;
    });
    const verdicts = (a: typeof analysis) => Object.fromEntries(Object.entries(r5Block(a).primaries).map(([k, v]) => [k, v.verdict]));
    expect(verdicts(store.analysis)).toEqual({ A2: 'no verdict (the store gate failed)', A1: 'no verdict (the store gate failed)', B1: 'win' });
    expect(store.text).toContain('store gate FAIL');
    expect(store.text).toContain('  the estimate above has no verdict');
    const delivery = read((r) => {
      if (r.arm === 'S8' && firstApply(r) && r.seed === 1) r.ruleSent = false;
    });
    expect(verdicts(delivery.analysis)).toEqual({ A2: 'win', A1: 'win', B1: 'no verdict (the delivery gate failed)' });
    expect(() => read((r) => delete r.memoryHeld)).toThrow(/needs memoryHeld/);
  });

  it('takes a round 5 read without levels, seed rule or pins, and with the drift records', () => {
    const base = ['--design', 'r5', '--runs', 'r.jsonl', '--plan', 'p.json', '--prices', 'x.json'];
    expect(parseArgs([...base, '--drift-runs', 'd.jsonl', '--drift-plan', 'd.json']).design).toBe('r5');
    expect(() => parseArgs(base)).toThrow(/needs --drift-runs/);
    expect(() => parseArgs([...base, '--drift-runs', 'd', '--drift-plan', 'd', '--levels', 'l.json'])).toThrow(/--levels is round 4 only/);
  });
});

describe('the round 5 size run and budget', () => {
  it('finds the smallest effect on either side, with power at it of 0.8 or more and under 0.8 a step below', () => {
    const cal = { violation: { scale: 1, loss: 0, family: 0.01, sequence: 0.005, noise: 0.04 }, excluded: { scale: 1, loss: 0, family: 0.01, sequence: 0.005, noise: 0.04 } };
    const layout = Array.from({ length: 10 }, (_, i) => ({ repo: `r${i}`, k: 2 }));
    for (const side of ['below', 'above']) {
      const r = smallestEffect(cal, layout, side, 200, side);
      expect(r.effect).toBeGreaterThan(0);
      expect(r.power).toBeGreaterThanOrEqual(0.8);
      expect(r.below?.power).toBeLessThan(0.8);
    }
  });

  it('cuts each (sequence, seed) after its last lesson first apply, scales by the ledger, and prices each round 5 arm at its stand-in', () => {
    const rec = (arm: string, position: number, costUsd: number, lessonId: string | null = null) => ({ arm, sequence: 'q1', seed: 1, position, costUsd, kind: lessonId === null ? 'no-lesson' : 'apply', lessons: lessonId === null ? [] : [{ lessonId }] });
    // l1's second apply at 3 is past the cut; l2's first apply at 2 sets it.
    const r4 = cutSpend(['S1', 'S2', 'S4', 'O1'].flatMap((a) => [rec(a, 0, 1), rec(a, 1, 2, 'l1'), rec(a, 2, 4, 'l2'), rec(a, 3, 8, 'l1'), rec(a, 4, 16)]));
    expect(r4.perArm.S1).toMatchObject({ cells: 1, cut: 7, whole: 31 });
    const r3 = cutSpend([rec('A4', 0, 10, 'l1'), rec('A4', 1, 5)]);
    const report = ['batch-1 attempt 1: projected $1.00, ledger grew $2.50', 'batch-2 attempt 1: projected $1.00, ledger grew $3.00', 'seeds attempt 1: projected $1.00, ledger grew $4.50'];
    expect(ledgerGrowth(report.join('\n'))).toBe(10);
    expect(() => ledgerGrowth('batch-1 attempt 1: projected $1.00, ledger grew $2.50')).toThrow(/batch-2, seeds/);
    const { arms, groups } = projectR5({ r4, r3, overhead: 2, sequences: 29 });
    expect(arms.S3).toMatchObject({ pricedAt: 'S1', seeds: 3, usd: 7 * 29 * 3 * 2 });
    expect(arms.O6).toMatchObject({ pricedAt: 'A4', seeds: 2, usd: 10 * 29 * 2 * 2 });
    expect(groups['Sonnet B cells']).toBe(4 * 7 * 29 * 3 * 2);
  });
});
