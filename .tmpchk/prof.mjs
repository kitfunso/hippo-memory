// prof.mjs <speed home> <package> : one Stop command with git's own trace: which git calls, their start and length. Made-up project only.
import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
const dir = path.resolve(process.argv[2]), start = path.join(path.resolve(process.argv[3]), 'bin/hippo.js'), home = path.join(dir, 'home'), work = path.join(dir, 'Alder');
const trace = path.join(dir, `trace-${Date.now()}.txt`);
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|HIPPO|ANTHROPIC|XDG_|Z0_)/i.test(k))), HOME: home, USERPROFILE: home, HIPPO_HOME: path.join(home, '.hippo'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_PROJECT_DIR: work, CLAUDE_CODE_ENTRYPOINT: 'cli', GIT_TRACE2_EVENT: trace };
const run = (extra = []) => { const t = Date.now(); const r = spawnSync(process.execPath, [...extra, start, 'guard-check'], { cwd: work, env, encoding: 'utf8', input: JSON.stringify({ session_id: 'prof', transcript_path: path.join(dir, 'turn.jsonl'), cwd: work, last_assistant_message: 'I tidied the module.' }) }); return [t, Date.now() - t, r.status]; };
run(); fs.writeFileSync(trace, ''); const [t0, ms, st] = run(); console.log('whole', ms, 'ms, status', st);
const ev = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); const by = Map.groupBy(ev, (e) => e.sid);
for (const [sid, es] of by) { const s = es.find((e) => e.event === 'start'), x = es.find((e) => e.event === 'atexit') ?? es.find((e) => e.event === 'exit'); console.log(String(Date.parse(s.time) - t0).padStart(5), 'ms', x ? (x.t_abs * 1000).toFixed(0).padStart(4) : '   ?', 'ms', sid.includes('/') ? 'child ' : '', s.argv.join(' ').slice(0, 170)); }
if (process.argv[4]) { run(['--cpu-prof', `--cpu-prof-dir=${dir}`]); }
