// node bar.mjs <path to hippo's bin/hippo.js>: times the whole Stop command, 100 runs, 30 checks, ~2 MB turn.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const start = path.resolve(process.argv[2]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-bar-'));
const home = path.join(dir, 'home');
const work = path.join(dir, 'Alder');
const global = path.join(home, '.hippo');
for (const d of [home, work, global]) fs.mkdirSync(d, { recursive: true });
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  HIPPO_HOME: global,
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  CLAUDE_PROJECT_DIR: work,
  HIPPO_SKIP_SCHEDULE: '1',
  HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  NODE_NO_WARNINGS: '1',
};
const hippo = (args, input) =>
  spawnSync(process.execPath, [start, ...args], { cwd: work, env, input, encoding: 'utf8' });
if (hippo(['init', '--no-learn']).status !== 0) throw new Error('hippo init failed');

const stat = (times) => { const t = [...times].sort((a, b) => a - b); return `middle ${t[Math.floor(t.length / 2) - 1].toFixed(0)} ms, 95th of 100 ${t[Math.ceil(t.length * 0.95) - 1].toFixed(0)} ms, slowest ${t.at(-1).toFixed(0)} ms`; };
// As Claude Code starts a hook: a shell line, the payload on stdin.
const hook = (verb, payload) => spawnSync(`"${process.execPath}" "${start}" ${verb}`, { shell: true, cwd: work, env, encoding: 'utf8', input: JSON.stringify(payload) });
const hundred = (verb, payloadOf) => { const times = []; let odd = 0; for (let i = 0; i < 100; i++) { const from = performance.now(); const r = hook(verb, payloadOf(i)); times.push(performance.now() - from); if (r.status !== 0) odd += 1; } return `${stat(times)}, bad exits ${odd}`; };
const sessionStart = (i) => ({ session_id: `s-${i}`, hook_event_name: 'SessionStart' });
const settingsFile = path.join(home, '.claude', 'settings.json');
const entries = () => (fs.readFileSync(settingsFile, 'utf8').match(/hippo guard-check/g) ?? []).length;
if (hippo(['hook', 'install', 'claude-code']).status !== 0) throw new Error('hook install failed');
console.log(`machine: ${process.env.ImageOS ?? os.platform()} ${process.env.ImageVersion ?? ''}, ${os.version()} ${os.release()}, ${os.cpus()[0].model} x${os.cpus().length}, node ${process.version}`);
console.log(`NO CHECK: guard-check entries in the settings after init and hook install: ${entries()}`);
fs.writeFileSync(path.join(dir, 'small.jsonl'), '');
const code = '\\.(js|jsx|ts|tsx|py)$';
const forms = [
  { in: 'lines', path: '(\\.(md|mdx|rst)$|^docs/)', find: '\u2014' },
  { in: 'commands', find: '^\\s*npm\\s+(test\\b|t\\b|run\\s+test)' },
  { in: 'commands', find: '^\\s*git\\s+(-C\\s+\\S+\\s+)?push\\b.*(\\s|:)(main|master)(\\s|$)' },
  { in: 'reply', find: '\\b(it|this)( is| has been) (now )?(done|fixed)\\b', when: [{ in: 'lines', path: code, find: '\\S' }], unless: [{ in: 'commands', find: '\\b(test|vitest|pytest)\\b' }] },
  { in: 'title', find: '^', but_not: ['^\\s*[A-Z][A-Z0-9]+-\\d+', '^(Merge|Revert)\\b'] },
  { in: 'lines', path: code, not_path: '(^|/)(scripts|tests?)/', find: '\\bconsole\\.log\\s*\\(', but_not: '^\\s*(//|\\*)' },
  { in: 'file', path: '(^|/)migrations?/.*\\.sql$', find: '\\b(CREATE|ALTER|DROP)\\b', but_not: '--\\s*down\\b' },
  { in: 'reply', find: '[£$€]\\s?\\d+(,\\d{3})*\\.\\d(?![\\d])' },
  { in: ['lines', 'commands'], find: "(\\bfrom\\s+['\"]lodash|\\brequire\\(\\s*['\"]lodash)" },
  { in: 'lines', path: '(^|/)generated/', find: '\\S', unless: [{ in: 'commands', find: '\\bcodegen\\b' }] },
];
const checks = Array.from({ length: 30 }, (_, i) => forms[i % forms.length]);
const typed = new Date(Date.now() - 86_400_000).toISOString();
const notes = checks.map((_, i) => ({ id: i + 1, rule: `Rule ${i + 1}.`, applies: 'always', at: typed, project: null, quote: `rule number ${i + 1} please` }));
const lines = checks.map((check, i) => ({ n: i + 1, text: `Rule ${i + 1}.`, project: null, from: [i + 1], check: [check] }));
fs.writeFileSync(path.join(global, 'rule-page.json'), JSON.stringify({ version: 1, readTo: typed, nextId: 31, notes, page: { builtAt: typed, joinedTo: typed, lines }, dropped: [] }));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Alder', '-c', 'user.email=alder@example.invalid', ...args], { cwd: work, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
};
git('init', '-q', '-b', 'topic');
const began = new Date(Date.now() - 60_000).toISOString();
const commitFile = (name, title) => {
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src', name), Array.from({ length: 200 }, (_, n) => `export const ${name.slice(0, -3)}_${n} = ${n};`).join('\n'));
  git('add', '-A');
  git('commit', '-q', '-m', title);
  return git('rev-parse', '--short=7', 'HEAD');
};
const now = () => new Date().toISOString();
const said = (role, content, extra = {}) => ({ type: role, timestamp: now(), cwd: work, message: { role, content }, ...extra });
function turn(name, command, title) {
  const rows = [said('user', 'tidy the Alder module', { timestamp: began })];
  // Two files that only the shell changes after the commit, so that hippo has to ask git.
  const sha = commitFile(`${name.slice(0, -6)}_a.ts`, title);
  commitFile(`${name.slice(0, -6)}_b.ts`, 'ALD-2 add a second file');
  const shelled = [`src/${name.slice(0, -6)}_a.ts`, `src/${name.slice(0, -6)}_b.ts`];
  for (const file of shelled) fs.appendFileSync(path.join(work, file), '\nexport const shelled = 1;\n');
  rows.push(said('assistant', [{ type: 'tool_use', id: 'c0', name: 'Bash', input: { command: `git commit -m "${title}"` } }]));
  rows.push(said('user', [{ type: 'tool_result', tool_use_id: 'c0', content: `[topic ${sha}] ${title}` }]));
  rows.push(said('assistant', [{ type: 'tool_use', id: 's0', name: 'Bash', input: { command: `sed -i s/offset/shift/ ${shelled.join(' ')}` } }]));
  for (let i = 0; rows.length < 398; i++) {
    const file = path.join(work, 'src', `birch${i}.ts`);
    const text = Array.from({ length: 420 }, (_, n) => `export const cedar${i}_${n} = ${n} + offset; // row`).join('\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    rows.push(said('assistant', [{ type: 'tool_use', id: `w${i}`, name: 'Write', input: { file_path: file } }]));
    rows.push(said('user', [{ type: 'tool_result', tool_use_id: `w${i}`, content: 'ok' }], { toolUseResult: { type: 'create', filePath: file, content: i < 100 ? text : text.slice(0, 200), originalFile: null, structuredPatch: [] } }));
    rows.push(said('assistant', [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `${command} && ls src | wc -l` } }]));
    rows.push(said('assistant', [{ type: 'text', text: 'Looking at the next file now.' }]));
  }
  rows.push(said('assistant', [{ type: 'text', text: 'I tidied the module.' }]));
  const target = path.join(dir, name);
  fs.writeFileSync(target, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return { target, rows: rows.length, bytes: fs.statSync(target).size };
}
const quiet0 = turn('early.jsonl', 'cat package.json', 'ALD-1 tidy the Alder module');
const pageFile = path.join(global, 'rule-page.json');
const held = JSON.parse(fs.readFileSync(pageFile, 'utf8'));
const write = (change) => fs.writeFileSync(pageFile, JSON.stringify({ ...held, page: { ...held.page, lines: held.page.lines.map(change) } }));
write(({ check, ...line }) => line);
console.log(`NO CHECK, chat start: ${hundred('session-rules', sessionStart)}`);
console.log(`NO CHECK, the Stop command started by hand all the same: ${hundred('guard-check', (i) => ({ session_id: `n-${i}`, transcript_path: quiet0.target, cwd: work, last_assistant_message: 'I tidied the module.' }))}`);
write((line) => line);
hippo(['guard', 'on']);
console.log(`30 CHECKS: guard-check entries after the sync: ${entries()}`);
const first = hook('session-rules', sessionStart('first'));
console.log(`30 CHECKS, first chat start says: ${JSON.parse(first.stdout).systemMessage}`);
console.log(`30 CHECKS, second chat start says: ${JSON.parse(hook('session-rules', sessionStart('second')).stdout).systemMessage}`);
console.log(`30 CHECKS, chat start: ${hundred('session-rules', sessionStart)}`);
// The whole Stop command through a shell, as Claude Code starts a hook.
const stop = (transcript, session) =>
  spawnSync(`"${process.execPath}" "${start}" guard-check`, { shell: true, cwd: work, env, encoding: 'utf8', input: JSON.stringify({ session_id: session, transcript_path: transcript, cwd: work, last_assistant_message: 'I tidied the module.' }) });

const loud = turn('loud.jsonl', 'git push origin main', 'ALD-1 tidy the Alder module');
const pushed = stop(loud.target, 'alive').stdout.includes('git push origin main');
const untitled = turn('untitled.jsonl', 'cat package.json', 'tidy stuff');
const committed = stop(untitled.target, 'alive-2').stdout.includes('tidy stuff');
const quiet = turn('quiet.jsonl', 'cat package.json', 'ALD-1 tidy the Alder module');
const times = [];
let odd = 0;
for (let i = 0; i < 100; i++) {
  const from = performance.now();
  const done = stop(quiet.target, `run-${i}`);
  times.push(performance.now() - from);
  if (done.status !== 0 || done.stdout !== '') odd += 1;
}
times.sort((a, b) => a - b);
const log = path.join(global, 'guards', 'log.jsonl');
const cut = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => /"(failed|unread)"/.test(l)).length : 0;
console.log(`transcript: ${quiet.rows} rows, ${(quiet.bytes / 1e6).toFixed(2)} MB, ${checks.length} checks`);
console.log(`checks alive: a pushing turn is asked: ${pushed ? 'yes' : 'NO'}, a commit read by git is asked: ${committed ? 'yes' : 'NO'}`);
console.log(`30 CHECKS, end of a reply, runs: 100, runs with output or a bad exit: ${odd}, cut or failed checks logged: ${cut}`);
console.log(`middle ${times[49].toFixed(0)} ms, 95th of 100 ${times[94].toFixed(0)} ms, slowest ${times[99].toFixed(0)} ms`);
fs.rmSync(dir, { recursive: true, force: true });
