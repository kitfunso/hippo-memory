#!/usr/bin/env node
/** Z0 round 5 budget (docs/evals/2026-12-10-z0-round5-prereg.md, Order item 5): the spend projection from round 4's recorded spend per arm,
 * cut at each (sequence, seed)'s last first apply of a taught lesson (the runner's cut), with a launch-width cap and the cut order. */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { ARM_TABLE, DESIGNS } from './arms.mjs';
import { writeFileAtomic } from './atomic-write.mjs';
import { linesOf, parseFlags, runCommand, runMain } from './free-cli.mjs';
import { GATE_MARGIN, money } from './z0-budget.mjs';
import { parseZ0Records } from './z0-records.mjs';

const USAGE = 'usage: z0-budget-r5.mjs --r4-inputs FILE --r4-report FILE --r3-inputs FILE [--out FILE]\n'
  + '  --r4-inputs and --r3-inputs hold one "--runs FILE ..." line per runs file (a read set); --r4-report is z0-budget report\'s output';
// Each round 5 arm priced at a measured arm: Run A at S1 and S2 (S3 at S1), the Sonnet B cells at S4, the Opus cells at round 3's A4.
export const PRICED_AT = { S1: 'S1', S2: 'S2', S3: 'S1', S6: 'S4', S7: 'S4', S8: 'S4', S9: 'S4', O6: 'A4', O7: 'A4', O8: 'A4', O9: 'A4' };
export const GROUPS = { 'Run A': ['S1', 'S2', 'S3'], 'Sonnet B cells': ['S6', 'S7', 'S8', 'S9'], 'Opus cells': ['O6', 'O7', 'O8', 'O9'] };
// The steps whose units wrote the round 4 read set's records; the smoke and pilot runs are outside it.
const RUN_STEPS = ['batch-1', 'batch-2', 'seeds'];
const WIDTH = 3;

/** The runs files a read-set style file names, one per `--runs` flag. */
export function runsFiles(file) {
  return linesOf(fs.readFileSync(file, 'utf8')).flatMap((line) => {
    const tokens = line.trim().split(/\s+/);
    return tokens.flatMap((t, i) => (t === '--runs' ? [tokens[i + 1]] : []));
  });
}

/** Per arm, the mean recorded spend of a (sequence, seed) up to the first apply of its last-applied lesson, as `cutAtLastFirstApply` cuts, and over the whole cell.
 * The cut position is shared by every arm, as the order is. */
export function cutSpend(records) {
  const at = (r) => `${r.sequence}|${r.seed}`;
  const firsts = new Map();
  for (const r of records) {
    if (r.kind !== 'apply') continue;
    for (const { lessonId } of r.lessons) {
      const key = `${at(r)}|${lessonId}`;
      if (r.position < (firsts.get(key)?.position ?? Infinity)) firsts.set(key, { cell: at(r), position: r.position });
    }
  }
  const cut = new Map();
  for (const { cell, position } of firsts.values()) cut.set(cell, Math.max(cut.get(cell) ?? -1, position));
  const arms = new Map();
  let unpriced = 0;
  for (const r of records) {
    if (!Number.isFinite(r.costUsd)) {
      unpriced++;
      continue;
    }
    const a = arms.get(r.arm) ?? { cells: new Set(), whole: 0, cut: 0, sequences: new Set() };
    a.cells.add(at(r));
    a.sequences.add(r.sequence);
    a.whole += r.costUsd;
    if (r.position <= (cut.get(at(r)) ?? -1)) a.cut += r.costUsd;
    arms.set(r.arm, a);
  }
  const perArm = Object.fromEntries([...arms].map(([arm, a]) => [arm, { cells: a.cells.size, sequences: a.sequences.size, whole: a.whole / a.cells.size, cut: a.cut / a.cells.size, total: a.whole }]));
  return { perArm, unpriced };
}

/** The ledger growth of the steps that wrote the read set, from `z0-budget report` lines such as "batch-1 attempt 1: projected $329.26, ledger grew $400.21". */
export function ledgerGrowth(text) {
  let usd = 0;
  const found = new Set();
  for (const line of linesOf(text)) {
    const m = /^(\S+) attempt \d+: projected \$[\d.]+, ledger grew \$([\d.]+)/.exec(line);
    if (m === null || !RUN_STEPS.includes(m[1])) continue;
    usd += Number(m[2]);
    found.add(m[1]);
  }
  const missing = RUN_STEPS.filter((s) => !found.has(s));
  if (missing.length > 0) throw new Error(`--r4-report holds no ledger line for ${missing.join(', ')}`);
  return usd;
}

/** Each round 5 arm's projection: its seeds, round 4's sequences, its priced arm's cut spend a cell, times the ledger's overhead over the records. */
export function projectR5({ r4, r3, overhead, sequences }) {
  const basis = { ...r4.perArm, A4: r3.perArm.A4 };
  const arms = Object.fromEntries(DESIGNS.r5.arms.map((arm) => {
    const at = PRICED_AT[arm];
    if (basis[at] === undefined) throw new Error(`${arm}: no recorded spend for ${at}, the arm it is priced at`);
    const { seeds } = ARM_TABLE[arm];
    return [arm, { pricedAt: at, seeds, usd: basis[at].cut * sequences * seeds * overhead }];
  }));
  const groups = Object.fromEntries(Object.entries(GROUPS).map(([name, list]) => [name, list.reduce((s, a) => s + arms[a].usd, 0)]));
  return { arms, groups, total: Object.values(groups).reduce((s, x) => s + x, 0) };
}

const per = (x) => `$${x.toFixed(3)}`;

/** The report lines: the bases, the overhead, each group, the total with the admit margin, the scale check, the width cap and the cut order. */
export function budgetLines({ r4, r3, growth, overhead, sequences, projection }) {
  const recorded = Object.values(r4.perArm).reduce((s, a) => s + a.total, 0);
  const basis = (arm, b) => `${arm} ${per(b.cut)} (whole ${per(b.whole)}, ${b.cells} cells)`;
  // A unit runs every arm of one sequence in turn, as in round 4; the Opus cells run last, so a Sonnet unit is the one in flight.
  const unit = (projection.groups['Run A'] + projection.groups['Sonnet B cells']) / sequences;
  return [
    `round 5 spend projection: ${sequences} sequences, each (sequence, seed) cut after its last first apply of a taught lesson, reversals included`,
    `cut spend a cell, round 4 records: ${['S1', 'S2', 'S4'].map((a) => basis(a, r4.perArm[a])).join('; ')}`,
    `cut spend a cell, round 3 records (Opus): ${basis('A4', r3.perArm.A4)}`,
    `overhead: round 4's ledger grew $${money(growth)} over ${RUN_STEPS.join(', ')} against $${money(recorded)} in its records, x${overhead.toFixed(3)} (retries, warm-ups, swept sessions); ${r4.unpriced} records had no costUsd`,
    ...Object.entries(GROUPS).map(([name, list]) => `${name} (${list.map((a) => `${a} at ${projection.arms[a].pricedAt}`).join(', ')}; ${ARM_TABLE[list[0]].seeds} seeds): $${money(projection.groups[name])}`),
    `total: $${money(projection.total)}; with the admit margin ${GATE_MARGIN}: $${money(projection.total * GATE_MARGIN)}. The prereg names no round 5 approved figure, so the founder sets it`,
    `scale check: round 3 A1 ${per(r3.perArm.A1.whole)} a cell against round 4 O1 ${per(r4.perArm.O1.whole)}, the same memory on Opus, so round 3's Opus dollars read on round 4's scale`,
    `launch-width cap: ${WIDTH}, round 4's default; about $${money(WIDTH * unit)} in flight at that width, a unit being one sequence's Sonnet arms at 3 seeds. `
      + 'Round 4 ran 6 under Amendment G at 39% CPU; its two box stops (Amendment J) came at 407 MB free. Go past 3 only with free memory checked',
    'cut order if the figure is short: O6 to O9 seed 2, then O6 to O9 seed 1. Run A and the Sonnet B cells hold the three primaries and are not cut',
  ];
}

const readRecords = (files) => files.flatMap((f) => parseZ0Records(fs.readFileSync(f, 'utf8'), f).records);

/** @param {string[]} argv @param {string} [cwd] */
export function runCli(argv, cwd = process.cwd()) {
  return runCommand(() => {
    const flags = parseFlags(argv, { values: ['--r4-inputs', '--r4-report', '--r3-inputs', '--out'], required: ['--r4-inputs', '--r4-report', '--r3-inputs'] }, USAGE);
    const at = (f) => path.resolve(cwd, f);
    const r4Records = readRecords(runsFiles(at(flags.r4Inputs)));
    const r4 = cutSpend(r4Records);
    const r3 = cutSpend(readRecords(runsFiles(at(flags.r3Inputs))).filter((r) => r.tool !== 'codex'));
    for (const arm of ['S1', 'S2', 'S4', 'O1']) if (r4.perArm[arm] === undefined) throw new Error(`--r4-inputs holds no ${arm} record with a costUsd`);
    for (const arm of ['A1', 'A4']) if (r3.perArm[arm] === undefined) throw new Error(`--r3-inputs holds no ${arm} record with a costUsd`);
    const growth = ledgerGrowth(fs.readFileSync(at(flags.r4Report), 'utf8'));
    const overhead = growth / Object.values(r4.perArm).reduce((s, a) => s + a.total, 0);
    const sequences = new Set(r4Records.map((r) => r.sequence)).size;
    const projection = projectR5({ r4, r3, overhead, sequences });
    const lines = budgetLines({ r4, r3, growth, overhead, sequences, projection });
    if (flags.out !== null) {
      const file = { schema: 'z0-budget-r5/1', inputs: { r4Inputs: flags.r4Inputs, r4Report: flags.r4Report, r3Inputs: flags.r3Inputs }, basis: { r4: r4.perArm, r3: r3.perArm }, growth, overhead, sequences, width: WIDTH, projection, lines };
      writeFileAtomic(at(flags.out), `${JSON.stringify(file, null, 2)}\n`);
    }
    return `${lines.join('\n')}\n`;
  });
}

runMain(import.meta.url, runCli);
