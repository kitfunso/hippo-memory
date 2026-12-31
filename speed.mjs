// Mark 8 of slice 1: the start hook of the new build against 3.46.0, 20 runs each in turn. Pass: the middle time is at most 10 ms longer.
// node speed.mjs <old bin/hippo.js> <new bin/hippo.js> <new folder> [rounds]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';

const [OLD, NEW, root, rounds = '20'] = process.argv.slice(2);
assert(!fs.existsSync(root), 'the folder must be new');
const home = join(root, 'home');
const global = join(home, '.hippo');
const PROJECTS = 20;
const RULES = 20;
fs.mkdirSync(home, { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), HIPPO_HOME: global,
  CLAUDE_CONFIG_DIR: join(home, '.claude'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
const work = (p) => join(root, 'code', `p${p}`);
for (let p = 0; p < PROJECTS; p++) {
  fs.mkdirSync(join(work(p), '.git'), { recursive: true });
  fs.writeFileSync(join(work(p), '.git/config'), '');
  fs.writeFileSync(join(work(p), '.hippo-project.json'), JSON.stringify({ id: `team-p${p}` }));
}
const hippo = (bin, args, input) => {
  const t = performance.now();
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: work(0), env, input, encoding: 'utf8', windowsHide: true });
  return { ms: performance.now() - t, ...r };
};
assert.equal(hippo(NEW, ['init', '--global', '--no-hooks', '--no-schedule', '--no-learn']).status, 0);
const at = new Date(Date.now() - 86_400_000).toISOString();
const rule = (p, n) => `Always run check ${n} of the p${p} tool before a commit, because the build needs it.`;
const page = (rows, project) => ({
  version: 1, readTo: at, nextId: rows.length + 1,
  notes: rows.map((text, i) => ({ id: i + 1, rule: text, applies: 'always', at, project, quote: text })),
  page: { builtAt: at, joinedTo: at, lines: rows.map((text, i) => ({ n: i + 1, text, project: null, from: [i + 1] })) },
  dropped: [],
});
const rows = (p) => Array.from({ length: RULES }, (_, n) => rule(p, n));
const all = Array.from({ length: PROJECTS }, (_, p) => p);
fs.writeFileSync(join(global, 'rule-page.json'), JSON.stringify(page(all.flatMap(rows).slice(0, 100), 'team-p0')));
let nextLine = 1;
const pages = Object.fromEntries(all.map((p) => {
  const one = page(rows(p), `team-p${p}`);
  one.page.lines = one.page.lines.map((l) => ({ ...l, n: nextLine++ }));
  return [`team-p${p}`, one];
}));
fs.writeFileSync(join(global, 'rule-pages.json'), JSON.stringify({ version: 2, pages, nextLine, readTo: at, builtAt: at }));

const input = JSON.stringify({ session_id: 's1', cwd: work(0), hook_event_name: 'SessionStart', source: 'startup' });
const ms = { old: [], new: [] };
for (let i = 0; i <= Number(rounds); i++) {
  for (const [name, bin] of i % 2 ? [['old', OLD], ['new', NEW]] : [['new', NEW], ['old', OLD]]) {
    const r = hippo(bin, ['session-rules'], input);
    assert.equal(r.status, 0, r.stderr);
    assert(r.stdout.includes(rule(0, 3)), `${name} printed no page`);
    assert.equal(r.stdout.includes(rule(1, 3)), name === 'old');
    if (i) ms[name].push(r.ms);
  }
}
const mid = (v) => { const s = [...v].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
const longer = mid(ms.new) - mid(ms.old);
console.log(JSON.stringify({ at: new Date().toISOString(), rounds: ms.new.length, old: Math.round(mid(ms.old)), new: Math.round(mid(ms.new)), longer: Number(longer.toFixed(1)), pass: longer <= 10 }));
