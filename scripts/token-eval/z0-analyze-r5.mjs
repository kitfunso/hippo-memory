/** Z0 round 5's read (docs/evals/2026-12-10-z0-round5-prereg.md): A2, A1 and B1 in one Holm family, the store and delivery gates that withhold
 * their verdicts, the subagent and compaction sensitivity read, the secondaries with no verdict, the S1 drift and the publish list. */

import { holmAdjust } from '../../dist/domain/eval/eval-stats.js';
import { fixedRepositoryT } from '../../dist/domain/eval/repository-t.js';
import { CODINGS, NOT_RUN, byCoding, driftR4, firstApplyR, mean, publishR4, repeatMistakeUnits, staleFollowRate } from './z0-hypotheses.mjs';
import { cellKey } from './z0-records.mjs';
import { NO_VERDICT, onSide, scoreTest } from './z0-verdict-r4.mjs';

const ALPHA = 0.05;
const GATE_SHARE = 0.95;
// Round 4's T2 (c) margin: below it on the high side, A2 may say the two memories match.
const MATCH_MARGIN = 0.15;

/** Each contrast is a weighted sum of paired arm differences, [weight, treat, control]; B1 pools the label over both channels. */
export const PRIMARIES = {
  A2: { parts: [[1, 'S2', 'S3']], side: 'below', gate: 'store' },
  A1: { parts: [[1, 'S3', 'S1']], side: 'below', gate: 'store' },
  B1: { parts: [[0.5, 'S7', 'S6'], [0.5, 'S9', 'S8']], side: 'above', gate: 'delivery' },
};
const SONNET = {
  'channel, (S8 + S9) / 2 - (S6 + S7) / 2': [[0.5, 'S8', 'S6'], [0.5, 'S9', 'S7']],
  'S7 - S6': [[1, 'S7', 'S6']],
  'S9 - S8': [[1, 'S9', 'S8']],
  'S8 - S6': [[1, 'S8', 'S6']],
  'S9 - S7': [[1, 'S9', 'S7']],
};
const opus = (text) => text.replaceAll('S', 'O');
const onOpus = (parts) => parts.map(([w, t, c]) => [w, opus(t), opus(c)]);
export const SECONDARIES = {
  ...SONNET,
  'label, (O7 + O9) / 2 - (O6 + O8) / 2': onOpus(PRIMARIES.B1.parts),
  ...Object.fromEntries(Object.entries(SONNET).map(([name, parts]) => [opus(name), onOpus(parts)])),
};
export const STORE_ARMS = ['S3'];
export const DELIVERY_ARMS = ['S6', 'S7', 'S8', 'S9'];
const STALE_ARMS = ['S1', 'S2', 'S3'];
const LINES_ARMS = ['S1', 'S3'];

/** One unit per (repo, family, seed) that every part holds, valued at the weighted sum of the parts' paired differences. */
export function contrastUnits(scored, parts, coding, keep) {
  const cells = new Map();
  for (const [weight, armT, armC] of parts) {
    for (const u of repeatMistakeUnits(scored, armT, armC, coding, keep).units) {
      const key = JSON.stringify([u.repo, u.family, u.seed]);
      const cell = cells.get(key) ?? { repo: u.repo, family: u.family, seed: u.seed, value: 0, parts: 0 };
      cell.value += weight * u.value;
      cell.parts++;
      cells.set(key, cell);
    }
  }
  return [...cells.values()].filter((c) => c.parts === parts.length).map(({ repo, family, seed, value }) => ({ repo, family, seed, value }));
}

const firstApplyT = (scored, parts, coding) => {
  const units = contrastUnits(scored, parts, coding, firstApplyR);
  return { ...fixedRepositoryT(units, 0), units: units.length };
};
const points = (x) => (100 * x).toFixed(1);
const holdsZero = (vs) => vs.some((v) => v.low <= 0 && 0 <= v.high);
const smallest = (vs, sign) => points(Math.min(...vs.map((v) => sign * v.estimate)));

/** The prereg's result sentence for a test its gate leaves open; null where it gives none (A1 with no win, B1 wholly below 0, Holm stopping a test whose interval clears 0). */
const SENTENCES = {
  A2: (vs, win) => {
    if (win) return `hippo cut first-apply repeats by ${smallest(vs, -1)} points more than a plain memory that saved each correction`;
    if (vs.every((v) => v.low > 0)) return `the plain memory had ${smallest(vs, 1)} points fewer first-apply repeats than hippo`;
    if (!holdsZero(vs)) return null;
    return `no difference shown between hippo and the plain memory${vs.every((v) => v.high < MATCH_MARGIN) ? '; hippo matches the plain memory' : ''}`;
  },
  A1: (vs, win) => (win ? `saving each correction into \`CLAUDE.md\` cut repeats by ${smallest(vs, -1)} points against built-in memory` : null),
  B1: (vs, win) => {
    if (win) return `the 'No:' label raised first-apply repeats by ${smallest(vs, 1)} points with the rule text held fixed`;
    return holdsZero(vs) ? 'no label effect shown' : null;
  },
};

/** Holm once per coding over the three; each interval at its rank's level, a rejection on the win side. A win needs both codings and the test's gate;
 * a gated test stays in the family, so a failed gate never makes the other two easier to win. */
export function primaries(scored, gates) {
  const names = Object.keys(PRIMARIES);
  const raw = Object.fromEntries(names.map((n) => [n, byCoding((c) => firstApplyT(scored, PRIMARIES[n].parts, c))]));
  const per = byCoding((c) => {
    const ps = names.map((n) => scoreTest(raw[n][c], { nullValue: 0, side: PRIMARIES[n].side, level: ALPHA }).p);
    const adjusted = holmAdjust(ps);
    const rank = names.map((_, i) => i).sort((a, b) => (Number.isNaN(ps[a]) ? 1 : ps[a]) - (Number.isNaN(ps[b]) ? 1 : ps[b]) || a - b);
    return names.map((n, i) => {
      const level = ALPHA / (names.length - rank.indexOf(i));
      const { low, high } = scoreTest(raw[n][c], { nullValue: 0, side: PRIMARIES[n].side, level });
      const { estimate, df, units } = raw[n][c];
      return { estimate, df, units, p: ps[i], adjustedP: adjusted[i], level, low, high, reject: adjusted[i] < ALPHA && onSide(estimate, 0, PRIMARIES[n].side) };
    });
  });
  return Object.fromEntries(names.map((n, i) => {
    const codings = byCoding((c) => per[c][i]);
    const vs = CODINGS.map((c) => codings[c]);
    const gate = gates[PRIMARIES[n].gate];
    const ran = vs.every((v) => Number.isFinite(v.estimate) && Number.isFinite(v.low));
    const win = ran && vs.every((v) => v.reject);
    let verdict = win ? 'win' : 'no win';
    if (!ran) verdict = `${NO_VERDICT} (no estimate)`;
    else if (!gate.pass) verdict = `${NO_VERDICT} (the ${gate.name} gate failed)`;
    return [n, { codings, verdict, sentence: ran && gate.pass ? SENTENCES[n](vs, win) : null }];
  }));
}

/** A gate's share for one arm: its scored first applies whose record holds `field` true. A first apply without the field stops the read, since its run predates round 5. */
function gateShare(scored, arm, field) {
  const firsts = scored.filter((r) => r.arm === arm && firstApplyR(r));
  const bare = firsts.find((r) => r[field] !== true && r[field] !== false);
  if (bare !== undefined) throw new Error(`${cellKey(bare)}: a round 5 first apply needs ${field}; its run predates the round 5 record fields`);
  const held = firsts.filter((r) => r[field]).length;
  return { arm, held, n: firsts.length, share: firsts.length === 0 ? Number.NaN : held / firsts.length };
}

/** The store gate (S3) and the delivery gate (S6 to S9): each arm at 95% or more; an arm not planned fails its gate. */
export function roundFiveGates(filtered) {
  const shareGate = (name, arms, field) => {
    const shares = arms.map((a) => (filtered.arms.includes(a) ? gateShare(filtered.scored, a, field) : { arm: a, held: 0, n: 0, share: Number.NaN }));
    return { name, pass: shares.every((x) => x.share >= GATE_SHARE), arms: shares };
  };
  return { store: shareGate('store', STORE_ARMS, 'memoryHeld'), delivery: shareGate('delivery', DELIVERY_ARMS, 'ruleSent') };
}

/** A record that called a subagent or compacted; a scored record without the counts stops the read. */
function flagged(r) {
  if (!Number.isInteger(r.subagentCalls) || !Number.isInteger(r.compactBoundaries)) throw new Error(`${cellKey(r)}: a round 5 record needs subagentCalls and compactBoundaries`);
  return r.subagentCalls > 0 || r.compactBoundaries > 0;
}

/** CLAUDE.md's size at the start of each set N task: mean and largest line count over the arm's scored set N records. */
function claudeMdLines(scored, arm) {
  const lines = scored.filter((r) => r.arm === arm && r.set === 'N').map((r) => {
    if (!Number.isInteger(r.claudeMdLines)) throw new Error(`${cellKey(r)}: a round 5 record needs claudeMdLines`);
    return r.claudeMdLines;
  });
  return lines.length === 0 ? NOT_RUN : { n: lines.length, mean: mean(lines), max: Math.max(...lines) };
}

/** Round 5's block in place of the hypothesis family. `opts.raw` is the kept records before any regrade, which the drift reads. */
export function roundFive({ filtered, planCells }, opts, stat) {
  if (!opts.drift) throw new Error('a round 5 read needs --drift-runs and --drift-plan');
  const { design } = stat;
  const s = filtered.scored;
  const ran = (arms) => arms.every((a) => filtered.arms.includes(a));
  const gates = roundFiveGates(filtered);
  const secondary = (parts) => (ran(parts.flatMap(([, t, c]) => [t, c])) ? byCoding((c) => {
    const e = firstApplyT(s, parts, c);
    return { ...e, ...scoreTest(e, { nullValue: 0, side: 'below', level: ALPHA }) };
  }) : NOT_RUN);
  return {
    gates, hookVoided: filtered.hookVoided,
    primaries: primaries(s, gates),
    sensitivity: { dropped: s.filter((r) => flagged(r) && firstApplyR(r)).length, primaries: primaries(s.filter((r) => !flagged(r)), gates) },
    secondaries: Object.fromEntries(Object.entries(SECONDARIES).map(([name, parts]) => [name, secondary(parts)])),
    stale: Object.fromEntries(STALE_ARMS.map((a) => [a, ran([a]) ? staleFollowRate(s, a, stat) : NOT_RUN])),
    claudeMdLines: Object.fromEntries(LINES_ARMS.map((a) => [a, ran([a]) ? claudeMdLines(s, a) : NOT_RUN])),
    drift: driftR4(opts.raw, planCells, opts.drift, opts.prices, { design, maxSeed: opts.maxSeed ?? null, voids: opts.voids ?? [] }),
    publish: publishR4(filtered, opts.prices, { design }),
  };
}
