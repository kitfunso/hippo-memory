// node speed.mjs <runs> <name=package folder>... : the whole Stop command as Claude Code starts it, packages in turn. Nothing is deleted; the home stays in r2/speed/<name>.
// Cases: none = no check on the page, the command started by hand; text = 30 checks without files or commits; all = the 30 checks of bar2.mjs (git is asked).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const runs = Number(process.argv[2]); const pk = process.argv.slice(3).map((a) => a.split('='));
const code = '\\.(js|jsx|ts|tsx|py)$';
const FORMS = [
  { in: 'lines', path: '(\\.(md|mdx|rst)$|^docs/)', find: '\u2014' }, { in: 'commands', find: '^\\s*npm\\s+(test\\b|t\\b|run\\s+test)' },
  { in: 'commands', find: '^\\s*git\\s+(-C\\s+\\S+\\s+)?push\\b.*(\\s|:)(main|master)(\\s|$)' },
  { in: 'reply', find: '\\b(it|this)( is| has been) (now )?(done|fixed)\\b', when: [{ in: 'lines', path: code, find: '\\S' }], unless: [{ in: 'commands', find: '\\b(test|vitest|pytest)\\b' }] },
  { in: 'title', find: '^', but_not: ['^\\s*[A-Z][A-Z0-9]+-\\d+', '^(Merge|Revert)\\b'] }, { in: 'lines', path: code, not_path: '(^|/)(scripts|tests?)/', find: '\\bconsole\\.log\\s*\\(', but_not: '^\\s*(//|\\*)' },
  { in: 'file', path: '(^|/)migrations?/.*\\.sql$', find: '\\b(CREATE|ALTER|DROP)\\b', but_not: '--\\s*down\\b' }, { in: 'reply', find: '[£$€]\\s?\\d+(,\\d{3})*\\.\\d(?![\\d])' },
  { in: ['lines', 'commands'], find: "(\\bfrom\\s+['\"]lodash|\\brequire\\(\\s*['\"]lodash)" }, { in: 'lines', path: '(^|/)generated/', find: '\\S', unless: [{ in: 'commands', find: '\\bcodegen\\b' }] } ];
const TEXT = FORMS.filter((f) => [f.in].flat().every((k) => k === 'commands' || k === 'reply') && !f.when);
const typedAt = new Date(Date.now() - 86_400_000).toISOString();
function pageOf(forms) { const checks = forms.length ? Array.from({ length: 30 }, (_, i) => forms[i % forms.length]) : Array(30).fill(undefined);
  return { version: 1, readTo: typedAt, nextId: 31, notes: checks.map((_, i) => ({ id: i + 1, rule: `Rule ${i + 1}.`, applies: 'always', at: typedAt, project: null, quote: `rule number ${i + 1} please` })),
    page: { builtAt: typedAt, joinedTo: typedAt, lines: checks.map((check, i) => ({ n: i + 1, text: `Rule ${i + 1}.`, project: null, from: [i + 1], ...(check && { check: [check] }) })) }, dropped: [] }; }
function setup(name, pkg) {
  const dir = path.join(import.meta.dirname, 'speed', `${name}-${Date.now()}`), home = path.join(dir, 'home'), work = path.join(dir, 'Alder'), store = path.join(home, '.hippo'), start = path.join(path.resolve(pkg), 'bin/hippo.js');
  for (const d of [home, work, store]) fs.mkdirSync(d, { recursive: true });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|HIPPO|ANTHROPIC|XDG_|Z0_)/i.test(k))), HOME: home, USERPROFILE: home, HIPPO_HOME: store, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PROJECT_DIR: work, CLAUDE_CODE_ENTRYPOINT: 'cli', HIPPO_SKIP_SCHEDULE: '1', HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const hippo = (...a) => { const r = spawnSync(process.execPath, [start, ...a], { cwd: work, env, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(a + ' ' + r.stderr); return r.stdout; };
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=Alder', '-c', 'user.email=alder@example.invalid', ...a], { cwd: work, env, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(a + r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'topic'); hippo('init', '--no-learn'); hippo('hook', 'install', 'claude-code');
  const stamp = new Date().toISOString(); const said = (role, content, extra = {}) => ({ type: role, timestamp: new Date().toISOString(), cwd: work, message: { role, content }, ...extra });
  const rows = [said('user', 'tidy the Alder module', { timestamp: new Date(Date.now() - 60_000).toISOString() })];
  fs.mkdirSync(path.join(work, 'src'), { recursive: true }); const title = 'ALD-1 tidy the Alder module';
  fs.writeFileSync(path.join(work, 'src/a.ts'), Array.from({ length: 200 }, (_, n) => `export const a_${n} = ${n};`).join('\n')); git('add', '-A'); git('commit', '-q', '-m', title); const sha = git('rev-parse', '--short=7', 'HEAD');
  fs.appendFileSync(path.join(work, 'src/a.ts'), '\nexport const shelled = 1;\n');
  rows.push(said('assistant', [{ type: 'tool_use', id: 'c0', name: 'Bash', input: { command: `git commit -m "${title}"` } }]), said('user', [{ type: 'tool_result', tool_use_id: 'c0', content: `[topic ${sha}] ${title}` }]), said('assistant', [{ type: 'tool_use', id: 's0', name: 'Bash', input: { command: 'sed -i s/offset/shift/ src/a.ts' } }]));
  for (let i = 0; rows.length < 398; i++) { const file = path.join(work, 'src', `birch${i}.ts`), text = Array.from({ length: 420 }, (_, n) => `export const cedar${i}_${n} = ${n} + offset; // row`).join('\n'); fs.writeFileSync(file, text);
    rows.push(said('assistant', [{ type: 'tool_use', id: `w${i}`, name: 'Write', input: { file_path: file } }]), said('user', [{ type: 'tool_result', tool_use_id: `w${i}`, content: 'ok' }], { toolUseResult: { type: 'create', filePath: file, content: i < 100 ? text : text.slice(0, 200), originalFile: null, structuredPatch: [] } }), said('assistant', [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: 'cat package.json && ls src | wc -l' } }]), said('assistant', [{ type: 'text', text: 'Looking at the next file now.' }])); }
  rows.push(said('assistant', [{ type: 'text', text: 'I tidied the module.' }]));
  const transcript = path.join(dir, 'turn.jsonl'); fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  const pageFile = path.join(store, 'rule-page.json'); const set = (forms) => fs.writeFileSync(pageFile, JSON.stringify(pageOf(forms)));
  set(FORMS); hippo('guard', 'on');
  let n = 0; const stop = () => { const from = performance.now(); const r = spawnSync(`"${process.execPath}" "${start}" guard-check`, { shell: true, cwd: work, env, encoding: 'utf8', windowsHide: true, input: JSON.stringify({ session_id: `run-${n++}`, transcript_path: transcript, cwd: work, last_assistant_message: 'I tidied the module.' }) }); const ms = performance.now() - from; if (r.status !== 0 || r.stdout) console.log('odd', name, r.status, r.stdout.slice(0, 200), r.stderr.slice(0, 200)); return ms; };
  return { name, set, stop, times: {}, store };
}
const homes = pk.map(([n, p]) => setup(n, p));
const load = () => { const c = os.cpus().map((x) => x.times); const b = c.reduce((s, t) => s + t.user + t.sys + t.irq, 0), a = b + c.reduce((s, t) => s + t.idle, 0); return [b, a]; };
const l0 = load();
for (const [name, forms] of [['none', []], ['text', TEXT], ['all', FORMS]]) { for (const h of homes) { h.set(forms); h.times[name] = []; h.stop(); } for (let i = 0; i < runs; i++) for (const h of i % 2 ? [...homes].reverse() : homes) h.times[name].push(h.stop()); }
const l1 = load();
const q = (t, p) => [...t].sort((a, b) => a - b)[Math.max(0, Math.ceil(t.length * p) - 1)].toFixed(0);
console.log(`${new Date().toISOString()} runs ${runs}, ${os.cpus()[0].model.trim()}, node ${process.version}, load of the whole PC during the runs ${((100 * (l1[0] - l0[0])) / (l1[1] - l0[1])).toFixed(0)}%`);
for (const h of homes) for (const [k, t] of Object.entries(h.times)) console.log(`${h.name.padEnd(8)} ${k.padEnd(5)} fastest ${q(t, 0)} middle ${q(t, 0.5)} 95th ${q(t, 0.95)} slowest ${q(t, 1)} ms`);
for (const h of homes) { const l = path.join(h.store, 'guards/log.jsonl'); console.log(h.name, 'cut or failed in the log:', fs.existsSync(l) ? fs.readFileSync(l, 'utf8').split('\n').filter((x) => /"(failed|unread)"/.test(x)).length : 0); }
