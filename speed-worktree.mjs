// The start hook in the main checkout and in a linked worktree, old build against new, in turn. node speed-worktree.mjs <old> <new> <new folder> [rounds]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';

const [OLD, NEW, root, rounds = '60'] = process.argv.slice(2);
assert(!fs.existsSync(root), 'the folder must be new');
const home = join(root, 'home');
const main = join(root, 'code/app');
const tree = join(root, 'code/app-feature');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(main, { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), HIPPO_HOME: join(home, '.hippo'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: main, env }).status, 0, args.join(' '));
git('init', '-q');
git('commit', '-q', '--allow-empty', '-m', 'first');
git('worktree', 'add', '-q', tree);
const run = (bin, cwd, args, input = '') => {
  const t = performance.now();
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, env, input, encoding: 'utf8', windowsHide: true });
  const ms = performance.now() - t;
  assert.equal(r.status, 0, r.stderr);
  return { ms, out: r.stdout };
};
run(NEW, home, ['init', '--global', '--no-hooks', '--no-schedule', '--no-learn']);
run(NEW, main, ['init', '--no-hooks', '--no-schedule', '--no-learn']);
run(NEW, main, ['remember', 'Always run the linter before a commit', '--pin']);

const mid = (v) => { const s = [...v].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
for (const [place, cwd] of [['main checkout', main], ['worktree', tree]]) {
  const input = JSON.stringify({ session_id: 's1', cwd, hook_event_name: 'SessionStart', source: 'startup' });
  const ms = { old: [], new: [] };
  for (let i = 0; i <= Number(rounds); i++) {
    for (const [name, bin] of i % 2 ? [['old', OLD], ['new', NEW]] : [['new', NEW], ['old', OLD]]) {
      const r = run(bin, cwd, ['session-rules'], input);
      if (i) ms[name].push(r.ms);
    }
  }
  console.log(JSON.stringify({ place, rounds: ms.new.length, old: Math.round(mid(ms.old)), new: Math.round(mid(ms.new)), longer: Number((mid(ms.new) - mid(ms.old)).toFixed(1)) }));
}
