// The seven lines of marks.md from out/*.json. node report.mjs [out dir]
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? 'out';
const read = (name) => {
  const file = path.join(dir, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};
const sum = (rows, arm, field) => rows.reduce((n, r) => n + r[arm][field], 0);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const ids = (rows) => (rows.length ? rows.map((r) => r.id).join(', ') : 'none');
const better = (rows) => rows.filter((r) => r.N.place !== null && r.T.place === null);
const worse = (rows) => rows.filter((r) => r.T.place !== null && r.N.place === null);

const stores = Object.fromEntries(['A', 'B', 'G', 'H'].map((p) => [p, read(p)?.rows ?? null]));
const results = [];

/** One line of marks.md: held only when every item of it was measured and held. */
function line(number, title, items) {
  const held = items.every((i) => i.ok);
  results.push({ number, held });
  console.log(`\nLine ${number}, ${title}: ${held ? 'held' : 'MISSED'}`);
  for (const i of items) console.log(`  ${i.ok ? 'ok  ' : 'MISS'} ${i.text}`);
}

/** The check of one store's rows of a kind, or a miss when the part did not run. */
function onStore(store, kind, check) {
  if (!stores[store]) return { ok: false, text: `store ${store}: not run` };
  const rows = stores[store].filter((r) => r.kind === kind);
  if (!rows.length) return { ok: false, text: `store ${store}: no ${kind} question` };
  return check(rows);
}

const compare = (store, rows) =>
  `store ${store}: ${better(rows).length} better, ${worse(rows).length} worse of ${rows.length}\n` +
  `       better: ${ids(better(rows))}\n       worse: ${ids(worse(rows))}`;

line(1, 'reworded questions', ['A', 'B'].map((s) => onStore(s, 'R', (rows) => {
  const b = better(rows).length;
  const w = worse(rows).length;
  const need = Math.ceil(rows.length / 4);
  return { ok: b - w >= need && w * 10 <= b, text: `${compare(s, rows)}\n       better minus worse ${b - w}, needed ${need}; worse at most a tenth of better: ${w * 10 <= b}` };
})));

line(2, 'exact searches', ['A', 'B'].map((s) => onStore(s, 'X', (rows) => ({ ok: worse(rows).length === 0, text: compare(s, rows) }))));

line(3, 'right note without a vector', ['G', 'H'].map((s) => onStore(s, 'V', (rows) => ({ ok: worse(rows).length <= better(rows).length, text: compare(s, rows) }))));

line(4, 'no note helps: notes shown, summed', ['A', 'B', 'G', 'H'].map((s) => onStore(s, 'Z', (rows) => {
  const [rt, rn, ht, hn] = [sum(rows, 'T', 'shown'), sum(rows, 'N', 'shown'), sum(rows, 'T', 'hook'), sum(rows, 'N', 'hook')];
  return { ok: rn <= rt && hn <= ht, text: `store ${s}: recall T ${rt}, N ${rn}; prompt hook T ${ht}, N ${hn} (${rows.length} questions)` };
})));

function timing(store) {
  const slices = [`cost-${store}1`, `cost-${store}2`].map(read);
  if (slices.some((s) => !s)) return { ok: false, text: `store ${store} time: not measured (a slice did not run)` };
  const pooled = { T: [], N: [] };
  const own = [];
  for (const slice of slices) {
    const all = (arm, passes) => slice.turns.filter((t) => t.arm === arm && passes.includes(t.pass)).flatMap((t) => t.ms);
    const passes = [...new Set(slice.turns.map((t) => t.pass))];
    own.push(median(all('T', passes.filter((p) => p % 2 === 0))) / median(all('T', passes.filter((p) => p % 2 === 1))));
    // each slice has its own machine, so its times count against its own median of T
    const base = median(all('T', passes));
    for (const arm of ['T', 'N']) pooled[arm].push(...all(arm, passes).map((ms) => ms / base));
  }
  const spread = own.map((r) => r.toFixed(3)).join(', ');
  if (own.some((r) => r < 0.95 || r > 1.05)) return { ok: false, text: `store ${store} time: not measured (T against T per slice ${spread})` };
  const ratio = median(pooled.N) / median(pooled.T);
  return { ok: ratio <= 1.05, text: `store ${store} median time of a recall N/T ${ratio.toFixed(3)} (T against T per slice ${spread})` };
}

function characters(store) {
  const rows = stores[store];
  if (!rows) return { ok: false, text: `store ${store} characters: not run` };
  const r = sum(rows, 'N', 'shown_chars') / sum(rows, 'T', 'shown_chars');
  const h = sum(rows, 'N', 'hook_chars') / sum(rows, 'T', 'hook_chars');
  return { ok: r <= 1.05 && h <= 1.05, text: `store ${store} characters, sums over ${rows.length} questions, N/T: recall ${r.toFixed(3)}, prompt hook ${h.toFixed(3)}` };
}

line(5, 'cost', ['A', 'G'].flatMap((s) => [timing(s), characters(s)]));

const snapshot = read('snapshot');
line(6, 'ten snapshot queries', snapshot
  ? snapshot.rows.map((r) => {
    const gone = r.right.filter((n) => r.T.top5.includes(n) && !r.N.top5.includes(n));
    return { ok: gone.length === 0, text: `${r.id}: ${gone.length ? `outside the first five of N: ${gone.join(' | ')}` : 'no right note lost'}` };
  })
  : [{ ok: false, text: 'not run' }]);

const lme = read('lme');
line(7, 'LongMemEval, right session in the first ten', lme
  ? (() => {
    const t = lme.rows.filter((r) => r.T.hit).length;
    const n = lme.rows.filter((r) => r.N.hit).length;
    const rows = [{ ok: n >= t, text: `T ${t}, N ${n} of ${lme.rows.length}\n       better: ${ids(lme.rows.filter((r) => r.N.hit && !r.T.hit))}\n       worse: ${ids(lme.rows.filter((r) => r.T.hit && !r.N.hit))}` }];
    if (!lme.real) rows.push({ ok: false, text: 'the data is a local file, not the 500 LongMemEval questions' });
    else if (t !== lme.expected_T) rows.push({ ok: false, text: `T gave ${t}, not ${lme.expected_T}: the set-up is wrong` });
    return rows;
  })()
  : [{ ok: false, text: 'not run' }]);

const missed = results.filter((r) => !r.held).map((r) => r.number);
console.log(`\n${missed.length ? `The form fails: line ${missed.join(', ')} MISSED` : 'All seven lines held'}`);
process.exitCode = missed.length ? 1 : 0;
