// Temporary: times the Stop hook before and after, and the guard sandbox by file size. Synthetic data only.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [before, after] = process.argv.slice(2).map((p) => path.resolve(p));
const load = (root, file) => import(pathToFileURL(path.join(root, 'dist', file)).href);
const { guardFiles } = await load(after, 'infra/guards/guard-files.js');
const { runGuards } = await load(after, 'infra/guards/guard-sandbox.js');
const { claudeFolderName } = await load(after, 'base/util/claude-session.js');

const GUARD = `function guard(ctx) {
  const out = [];
  for (const f of ctx.files) {
    const code = String(f.after || '').replace(/"(?:\\\\.|[^"\\\\\\n])*"|#[^\\n]*/g, '');
    if (code.split('\\n').some((l) => /^zzz\\(/.test(l))) out.push('zzz');
  }
  return out;
}`;
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gd1-')));
const project = path.join(home, 'work');
const root = path.join(home, 'hippo');
const notes = path.join(home, '.claude', 'projects', claudeFolderName(project), 'memory');
for (const dir of [project, root, notes]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(notes, 'n.md'), '---\ntype: feedback\n---\nNever zzz.\n');
guardFiles(root).setEnabled(true);
guardFiles(root).save(path.join(notes, 'n.md'), GUARD);

const at = (s) => new Date(Date.now() + s * 1000).toISOString();
function transcript(name, lines) {
  const file = path.join(project, `${name}.py`);
  const text = 'x = 1\n'.repeat(lines);
  fs.writeFileSync(file, text);
  const whole = text.length <= 10_000;
  const rows = [
    { type: 'user', timestamp: at(5), message: { role: 'user', content: 'do it' } },
    { type: 'user', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
      toolUseResult: { filePath: file, originalFile: whole ? text : null, oldString: 'x = 1', newString: 'x = 1',
        structuredPatch: [{ lines: ['-x = 0', '+x = 1'] }] } },
    { type: 'assistant', timestamp: at(600), message: { content: [{ type: 'text', text: 'done' }] } },
  ];
  const out = path.join(home, `${name}.jsonl`);
  fs.writeFileSync(out, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  console.log(`${name}: ${text.length} characters`);
  return out;
}

const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, HIPPO_HOME: root, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
function hook(tree, file) {
  const input = JSON.stringify({ session_id: 's', transcript_path: file, cwd: project, last_assistant_message: 'done' });
  const start = performance.now();
  const done = spawnSync(process.execPath, [path.join(tree, 'bin/hippo.js'), 'guard-check'], { env, input, cwd: project, encoding: 'utf8' });
  if (done.status !== 0 || done.stdout !== '') throw new Error(`hook: ${done.status} ${done.stdout} ${done.stderr}`);
  return performance.now() - start;
}

for (const [name, lines] of [['short', 200], ['long', 8_000]]) {
  const file = transcript(name, lines);
  const times = { before: [], after: [] };
  for (let i = 0; i < 30; i++) {
    times.before.push(hook(before, file));
    times.after.push(hook(after, file));
  }
  console.log(`HOOK ${name}: median before ${median(times.before).toFixed(0)} ms, after ${median(times.after).toFixed(0)} ms (30 runs each, in turn)`);
}

for (const size of [400_000, 2_000_000, 8_000_000, 32_000_000, 128_000_000]) {
  for (const count of [1, 20]) {
    const text = 'x = "a" # b\n'.repeat(size / 12);
    const guards = Array.from({ length: count }, (_, i) => ({ id: `g${i}`, code: GUARD }));
    const work = { files: [{ path: 'f.py', status: 'M', added: [], removed: [], before: null, after: text }], commands: [], commits: [], reply: '' };
    const start = performance.now();
    let result;
    try {
      const outcomes = await runGuards(guards, () => work);
      const faults = [...outcomes.values()].flatMap((o) => ('fault' in o ? [o.fault] : []));
      result = `${faults.length} of ${count} guards could not look ${[...new Set(faults)].join(',')}`;
    } catch (err) {
      result = `error ${err.name}`;
    }
    console.log(`LIMIT ${size} characters, ${count} guards: ${(performance.now() - start).toFixed(0)} ms, ${result}`);
  }
}
