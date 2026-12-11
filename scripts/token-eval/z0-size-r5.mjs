#!/usr/bin/env node
/** Z0 round 5 size run (docs/evals/2026-12-10-z0-round5-prereg.md, Order item 4): each primary's smallest effect detectable at 80% power,
 * both codings, at its Holm-worst level and round 5's fixed 3 seeds, on round 4's layout and its S1, S2 and S4 spreads. */

import * as path from 'node:path';

import { seededRandom } from '../../dist/domain/eval/eval-stats.js';
import { writeFileAtomic } from './atomic-write.mjs';
import { parseFlags, runCommand, runMain } from './free-cli.mjs';
import { loadInputs } from './z0-analyze.mjs';
import { PRIMARIES } from './z0-analyze-r5.mjs';
import { inputHashes } from './z0-blind.mjs';
import { filterOpts, filteredInput } from './z0-filters.mjs';
import { CODINGS, armUnits, byCoding, firstApplyR, sum } from './z0-hypotheses.mjs';
import { naRate, repeatCalibration } from './z0-size-r4.mjs';
import { cellSeed, repeatRun, smallestPassing, spreadComponents } from './z0-size-sim.mjs';
import { expandReadSet } from './z0-size.mjs';
import { scoreTest } from './z0-verdict-r4.mjs';

export const R5_SEED = 20_261_210;
const SEEDS = 3;
// Holm-worst: any of the three primaries can hold the family's smallest p.
const LEVEL = 0.05 / 3;
const POWER = 0.8;
const STEP = 0.005;
const CAP = 100;
const SPREAD_BOUND = 0.8;
const ENTRY = 'scripts/token-eval/z0-size-r5.mjs';
const USAGE = 'usage: z0-size-r5.mjs --read-set FILE --grading FILE --drop-list FILE [--sims 2000] [--out FILE]  (round 4 records, read as design r4)';
// Round 4 has no S3 or S6 to S9: A2 reads S2 - S1 (S1 for S3), A1 reads S4 - S1 (S4's taught rules for S3's saved corrections), B1 reads S4 alone.
export const STAND_INS = { A2: ['S2', 'S1'], A1: ['S4', 'S1'], B1: ['S4'] };

/** B1 with each of S6 to S9 an independent S4: the contrast's spreads are then one arm's, an upper read, since shared family and sequence
 * parts cancel in a real contrast. A B1 cell needs all four arms, so a coding's loss is one arm's, four times over. */
export function oneArmCalibration(s, arm, keep, bound) {
  const units = byCoding((c) => armUnits(s, arm, c, keep));
  const per = byCoding((c) => spreadComponents(units[c], bound));
  if (CODINGS.some((c) => per[c] === null)) return { reason: `needs ${arm} units in a repository with 2 families and 2 seeds` };
  const na = naRate(s, arm, arm, keep);
  const sim = byCoding((c) => ({
    scale: c === 'violation' ? 1 - na : 1, loss: 1 - (units[c].length / units.violation.length) ** 4, family: per[c].family, sequence: per[c].sequence, noise: per[c].noise,
  }));
  return { naRate: na, sim, simUpper: byCoding((c) => ({ ...sim[c], ...per[c].upper })) };
}

/** Joint power under both codings at effect `d` on the primary's side. Every effect reuses one stream of draws, so power never falls as `d` grows. */
function jointPower(cal, layout, side, d, sims, label) {
  const rand = seededRandom(cellSeed(R5_SEED, 'size', label));
  let wins = 0;
  for (let i = 0; i < sims; i++) {
    const { stat } = repeatRun(cal, { layout, seeds: SEEDS }, side === 'below' ? -d : d, rand, null, { score: 'repeat' });
    wins += Number(CODINGS.every((c) => scoreTest(stat[c], { nullValue: 0, side, level: LEVEL }).win));
  }
  return wins / sims;
}

/** The smallest effect on a STEP grid with power of POWER or more, its power and binomial error, and the power one step below. */
export function smallestEffect(cal, layout, side, sims, label) {
  const at = (n) => jointPower(cal, layout, side, n * STEP, sims, label);
  const error = (p) => Math.sqrt((p * (1 - p)) / sims);
  const { n, result } = smallestPassing(at, (p) => p >= POWER, CAP);
  if (n === null) return { effect: null, cap: CAP * STEP, powerAtCap: result, error: error(result) };
  const below = n > 1 ? at(n - 1) : null;
  return { effect: n * STEP, power: result, error: error(result), below: below === null ? null : { effect: (n - 1) * STEP, power: below, error: error(below) } };
}

/** Each primary's calibration from round 4's scored records, and its smallest effect at the point spreads and at their upper bounds. */
export function sizeR5(scored, layout, sims) {
  return Object.fromEntries(Object.entries(STAND_INS).map(([name, arms]) => {
    const cal = arms.length === 2 ? repeatCalibration(scored, ...arms, firstApplyR, SPREAD_BOUND) : oneArmCalibration(scored, arms[0], firstApplyR, SPREAD_BOUND);
    if (cal.reason !== undefined) throw new Error(`${name}: ${cal.reason}`);
    const { side } = PRIMARIES[name];
    const point = smallestEffect(cal.sim, layout, side, sims, `${name} point`);
    const upper = smallestEffect(cal.simUpper, layout, side, sims, `${name} upper`);
    return [name, { standIn: arms, side, sim: cal.sim, simUpper: cal.simUpper, point, upper }];
  }));
}

const f3 = (x) => x.toFixed(3);
const pts = (d) => `${(100 * d).toFixed(1)} points`;
const found = (r) => (r.effect === null
  ? `none up to ${pts(r.cap)} (power there ${f3(r.powerAtCap)} +/- ${f3(r.error)})`
  : `${pts(r.effect)}, power ${f3(r.power)} +/- ${f3(r.error)}${r.below === null ? '' : `; at ${pts(r.below.effect)} ${f3(r.below.power)} +/- ${f3(r.below.error)}`}`);

/** The report lines: the layout, then per primary its stand-in and both figures; a B1 figure above 15 points goes to the founder (prereg Size stage). */
export function r5SizeLines(sized, layout, sims) {
  const lines = [
    `round 5 size: ${layout.length} repositories, ${sum(layout.map((e) => e.k))} families, ${SEEDS} seeds, ${sims} sims, level ${LEVEL.toFixed(4)} (Holm-worst of 3), a win needs both codings`,
    `smallest effect at ${POWER} power on a ${pts(STEP)} grid, at round 4's point spreads, then at their one-sided ${SPREAD_BOUND} upper bounds`,
  ];
  for (const [name, r] of Object.entries(sized)) {
    lines.push(`${name} (round 4 stand-in ${r.standIn.join(' - ')}): ${found(r.point)}`, `  at upper-bound spreads: ${found(r.upper)}`);
  }
  const b1 = sized.B1.point.effect;
  if (b1 === null || b1 > 0.15) lines.push('B1 is above 15 points: the founder chooses to run B1 as a primary or drop it (prereg Size stage)');
  lines.push('B1 treats S6 to S9 as independent copies of S4: shared parts cancel in the real contrast (this figure is high there), while arms above S4\'s rate add spread (low there)');
  return lines;
}

/** @param {string[]} argv @param {string} [cwd] */
export function runCli(argv, cwd = process.cwd()) {
  return runCommand(() => {
    const flags = parseFlags(argv, { values: ['--read-set', '--grading', '--drop-list', '--sims', '--out'], required: ['--read-set', '--grading', '--drop-list'] }, USAGE);
    const sims = flags.sims === null ? 2_000 : Number(flags.sims);
    if (!Number.isInteger(sims) || sims < 1) throw new Error(`--sims must be a positive integer, got ${flags.sims}`);
    const args = { runs: [], plan: [], offPin: [], mergeManifest: [], prices: null, grading: flags.grading, dropList: flags.dropList, out: flags.out, design: 'r4', readSet: flags.readSet };
    expandReadSet(args, cwd);
    const inputs = loadInputs(args, cwd);
    const { filtered } = filteredInput(inputs.records, inputs.planCells, filterOpts(inputs), { dropAbandoned: true });
    // Round 5 runs round 4's families with round 4's drops (the G5 round 2 list removes q12-f1); S1 holds a first apply in each of them.
    const families = new Map();
    for (const r of filtered.scored) if (r.arm === 'S1' && firstApplyR(r)) families.set(r.repo, (families.get(r.repo) ?? new Set()).add(r.familyId));
    const layout = [...families].sort(([a], [b]) => (a < b ? -1 : 1)).map(([repo, f]) => ({ repo, k: f.size }));
    const sized = sizeR5(filtered.scored, layout, sims);
    const lines = r5SizeLines(sized, layout, sims);
    if (flags.out !== null) {
      const settings = { sims, seed: R5_SEED, seeds: SEEDS, level: LEVEL, power: POWER, step: STEP, spreadBound: SPREAD_BOUND };
      const file = { schema: 'z0-size-r5/1', settings, inputs: inputHashes(args, cwd, { entry: ENTRY, extra: [['read-set', args.readSet]] }), layout, primaries: sized, lines };
      writeFileAtomic(path.resolve(cwd, flags.out), `${JSON.stringify(file, null, 2)}\n`);
    }
    return `${lines.join('\n')}\n`;
  });
}

runMain(import.meta.url, runCli);
