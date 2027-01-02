// The guard: 333 made-up chat messages through `hippo capture --stdin`, switch off and on, then 40 questions by recall and by the prompt hook.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const build = process.argv[2], here = import.meta.dirname, read = (f) => JSON.parse(fs.readFileSync(`${here}/${f}`, 'utf8'));
const chats = read('chats.json'), asked = read('asked.json'), day = (i) => new Date(Date.UTC(2026, 7, 1) + i * 8 * 36e5).toISOString();
const rows = [];
for (const on of [false, true]) {
  const root = `/tmp/short-${on}`, work = `${root}/work`; for (const d of ['home', 'work']) fs.mkdirSync(`${root}/${d}`, { recursive: true });
  const hippo = (args, { now = '2026-12-20T10:00:00.000Z', input = '', readOnly } = {}) => {
    const r = spawnSync('node', [`${build}/bin/hippo.js`, ...args], { cwd: work, input, encoding: 'utf8', maxBuffer: 1e8, env: { PATH: process.env.PATH, HOME: `${root}/home`, HIPPO_HOME: `${root}/home/.hippo`, HIPPO_SKIP_SCHEDULE: '1', HIPPO_MODEL_CACHE: process.env.HIPPO_MODEL_CACHE, TZ: 'UTC', HIPPO_FAKE_NOW: now, ...(readOnly && { HIPPO_READ_ONLY: '1' }) } });
    if (r.status) throw new Error(`hippo ${args[0]} ${r.status}: ${r.stderr.slice(-400)}`); return r.stdout;
  };
  spawnSync('git', ['init', '-q'], { cwd: work }); hippo(['init', '--no-hooks', '--no-schedule', '--no-learn'], { now: day(0) });
  const config = `${work}/.hippo/config.json`, have = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')) : {};
  fs.writeFileSync(config, JSON.stringify({ ...have, extraction: { enabled: false }, keySentences: { enabled: on } }));
  chats.forEach((c, i) => hippo(['capture', '--stdin'], { now: day(i), input: c.text }));
  hippo(['embed']); hippo(['export', `/tmp/out/store-${on}.json`]); const all = fs.readFileSync(`/tmp/out/store-${on}.json`, 'utf8');
  console.log(on ? 'on' : 'off', hippo(['embed', '--status']).trim(), 'asked lines saved:', asked.filter((a) => all.includes(JSON.stringify(chats.find((c) => c.key === a.id).line).slice(1, 60))).length);
  for (const a of asked) {
    const row = { id: a.id, on }; for (const budget of ['4000', '1500']) row[`t${budget}`] = hippo(['recall', a.question, '--budget', budget], { readOnly: true });
    const body = { session_id: `h-${a.id}`, transcript_path: '/tmp/none', cwd: work, hook_event_name: 'UserPromptSubmit', prompt: a.question };
    const out = hippo(['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'], { readOnly: true, input: JSON.stringify(body) });
    row.hook = out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : ''; rows.push(row);
  }
}
fs.writeFileSync('/tmp/out/short.jsonl', rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
