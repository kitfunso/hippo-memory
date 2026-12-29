#!/usr/bin/env node
// Checks each bar of the two home figures against its number: node scripts/check-bars.mjs [built html]. The scale comes from the drawn ticks, never from the component's own sums.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(process.argv[2] ?? join(SITE, 'dist', 'index.html'), 'utf8');
const board = JSON.parse(readFileSync(join(SITE, 'src', 'data', 'all-benchmarks.json'), 'utf8'));
const TOLERANCE = 0.02; // px
const fails = [];
const near = (what, got, want) => { if (!(Math.abs(got - want) <= TOLERANCE)) fails.push(`${what}: drawn at ${got} px, want ${want.toFixed(2)} px`); };
const attr = (tag, name) => (tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`)) ?? [])[1]?.replaceAll('&#39;', "'").replaceAll('&amp;', '&');
const tags = (s, name) => s.match(new RegExp(`<${name}\\b[^>]*>`, 'g')) ?? [];

/** @param {string} part one drawing @returns the pixel height of one unit and the pixel row of 0, from its tick labels */
function scaleOf(part, label) {
  const ticks = tags(part, 'text').filter((t) => attr(t, 'data-tick') !== undefined).map((t) => ({ v: Number(attr(t, 'data-tick')), y: Number(attr(t, 'y')) }));
  const zero = ticks.find((t) => t.v === 0);
  const top = ticks.reduce((a, b) => (b.v > a.v ? b : a));
  if (!zero) { fails.push(`${label}: the y axis does not start at 0`); return null; }
  const px = (zero.y - top.y) / top.v;
  ticks.forEach((t) => near(`${label}, tick ${t.v}`, t.y, zero.y - t.v * px));
  return { px, zero: zero.y, max: top.v };
}
const barsOf = (part) => tags(part, 'rect').filter((t) => attr(t, 'data-bar')).map((t) => ({ name: attr(t, 'data-bar'), y: Number(attr(t, 'y')), h: Number(attr(t, 'height')), x: parseFloat(attr(t, 'x')), w: parseFloat(attr(t, 'width')) }));
function checkBars(label, part, want) {
  const s = scaleOf(part, label);
  const bars = barsOf(part);
  if (!s) return 0;
  if (bars.length !== want.length) fails.push(`${label}: ${bars.length} bars, want ${want.length}`);
  want.forEach(({ name, v }) => {
    const b = bars.find((x) => x.name === name);
    if (!b) { fails.push(`${label}: no bar for ${name}`); return; }
    if (v > s.max) fails.push(`${label}, ${name}: ${v} is above the axis`);
    near(`${label}, ${name}, height`, b.h, v * s.px);
    near(`${label}, ${name}, foot`, b.y + b.h, s.zero);
  });
  return bars.length;
}

// Figure 1: the rates and intervals as published (docs/evals round 3 to 5 results; AI-PsychosisBench README, round 3 table).
const ROUNDS = [
  ['Round 3|No memory', 84, [76.4, 91.5]], ["Round 3|Claude Code's built-in memory", 26, [17.5, 35.4]], ['Round 3|Built-in memory plus hippo', 12, [6.8, 16.4]],
  ['Round 4|Built-in memory', 81], ['Round 4|Hippo', 42],
  ['Round 5|Built-in memory', 83], ['Round 5|Hand-written perfect rules', 12.6], ['Round 5|Hippo', 10.9],
];
const fig1 = html.slice(html.indexOf('id="figure-1"'), html.indexOf('id="figure-2"'));
let n = checkBars('Figure 1', fig1, ROUNDS.map(([name, v]) => ({ name, v })));
const s1 = scaleOf(fig1, 'Figure 1');
const errs = tags(fig1, 'path').filter((t) => attr(t, 'data-err'));
const halves = ROUNDS.filter((r) => r[2]).length * 2;
if (errs.length !== halves) fails.push(`Figure 1: ${errs.length} halves of error bars, want ${halves}`);
errs.forEach((t) => {
  const row = ROUNDS.find(([name]) => name === attr(t, 'data-err'));
  const [, from, end, cap] = attr(t, 'd').match(/^M0 ([\d.]+)V([\d.]+)M-6 ([\d.]+)H6$/).map(Number);
  near(`Figure 1, ${row[0]}, error bar start`, from, s1.zero - row[1] * s1.px);
  [end, cap].forEach((at) => near(`Figure 1, ${row[0]}, interval end ${attr(t, 'data-end')}`, at, s1.zero - row[2][attr(t, 'data-end')] * s1.px));
});

// Figure 2: each group names the setups behind it, so its three bars are worked out again from the data file.
const drawn = (t, name) => Number((t.match(new RegExp(`${name}:([\\d.]+)`)) ?? [])[1]);
const text = (s, cls) => [...s.matchAll(new RegExp(`class="${cls}[^"]*"[^>]*>([^<]*)<`, 'g'))].map((m) => m[1].replaceAll('&#39;', "'").replaceAll('&amp;', '&'));
const same = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) fails.push(`${what}: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); };
const rows = new Map([...board.official, ...board.published].filter((r) => r.hippo.num !== null && !r.hippo.status)
  .map((r) => [r.name, new Map([['hippo', r.hippo.num], ...r.rivals.map((x) => [x.system ?? x.name, x.num])])]));
const high = ([a, x], [b, y]) => y - x || a.toLowerCase().localeCompare(b.toLowerCase());
const fig2 = html.slice(html.indexOf('id="figure-2"'), html.indexOf('</figure>', html.indexOf('id="figure-2"')));
const groups = fig2.split('data-from="').slice(1);
const used = new Set();
const order = [];
groups.forEach((g) => {
  const from = JSON.parse(g.slice(0, g.indexOf('"')).replaceAll('&#34;', '"').replaceAll('&quot;', '"'));
  const means = [...rows.get(from[0]).keys()].filter((s) => from.every((f) => rows.get(f).has(s))).map((s) => [s, Number((from.reduce((a, f) => a + rows.get(f).get(s), 0) / from.length).toFixed(6))]);
  const want = [means.find(([s]) => s === 'hippo'), ...means.filter(([s]) => s !== 'hippo').sort(high).slice(0, 2)];
  const top = g.slice(0, g.indexOf('class="tp"'));
  same(`Figure 2, ${from[0]}, names`, text(top, 'sn'), want.map(([s]) => s));
  same(`Figure 2, ${from[0]}, heights`, (top.match(/style="--k[^"]*"/g) ?? []).map((t) => drawn(t, '--v')), want.map(([, v]) => v));
  same(`Figure 2, ${from[0]}, values`, text(top, 'tf-v'), want.map(([, v]) => v.toFixed(1)));
  n += want.length;
  const charts = g.split('data-chart="').slice(1);
  const names = charts.map((c) => c.slice(0, c.indexOf('"')));
  const rank = (m) => 1 + [...m].filter(([, v]) => v > m.get('hippo')).length;
  // The setup where hippo ranks highest stands for a test with several published comparisons; of two equal ranks, the one with more systems.
  if (from.length === 1 && names.length > 1) same(`Figure 2, ${from[0]}, chosen setup`, from[0], [...names].sort((a, b) => rank(rows.get(a)) - rank(rows.get(b)) || rows.get(b).size - rows.get(a).size)[0]);
  order.push({ test: from[0].match(/^(LongMemEval-S|[A-Za-z]+)/)[0], rank: rank(new Map(means)), size: means.length, lead: want[0][1] - want[1][1] });
  from.filter((s) => !names.includes(s)).forEach((s) => fails.push(`Figure 2: ${s} has no chart behind its group`));
  charts.forEach((c, i) => {
    used.add(names[i]);
    const list = [...rows.get(names[i])].sort(high);
    const max = Number(attr(c, 'data-max') ?? c.match(/data-max="(\d+)"/)[1]);
    if (list[0][1] > max) fails.push(`${names[i]}: a score is above the axis`);
    same(`${names[i]}, systems`, text(c, 'n'), list.map(([s]) => s));
    same(`${names[i]}, values`, text(c, 'tf-v'), list.map(([, v]) => v.toFixed(1)));
    same(`${names[i]}, lengths`, (c.match(/style="--w[^"]*"/g) ?? []).map((t) => drawn(t, '--w')), list.map(([, v]) => Number(((v / max) * 100).toFixed(4))));
    n += list.length;
  });
});
// The tests that hippo leads come first, the biggest lead before the others; then by rank, and of two equal ranks the one with more systems. The two groups of InMind count as one, at the lower rank.
const at = (t) => Math.max(...order.filter((o) => o.test === t).map((o) => o.rank));
const place = (a, b) => (at(a.test) > 1) - (at(b.test) > 1) || (at(a.test) === 1 ? b.lead - a.lead : at(a.test) - at(b.test) || (a.test === b.test ? 0 : b.size - a.size));
same('Figure 2, order', order.map((o) => o.test), [...order].sort(place).map((o) => o.test));
const first = fig2.slice(fig2.indexOf('>hippo leads<'), fig2.indexOf('>Other tests<')).split('data-from="').length - 1;
same('Figure 2, tests under "hippo leads"', first, order.filter((o) => at(o.test) === 1).length);
same('Figure 2, setups', [...used].sort(), [...rows.keys()].sort());

fails.forEach((f) => console.error(`[check-bars] FAIL ${f}`));
if (fails.length) process.exit(1);
console.log(`[check-bars] OK: ${n} bars match their numbers in Figure 1, ${groups.length} groups and ${used.size} full charts; ${errs.length / 2} error bars match.`);
console.log(`[check-bars] order: ${order.map((o) => `${o.test} (${o.rank} of ${o.size})`).join(', ')}`);
