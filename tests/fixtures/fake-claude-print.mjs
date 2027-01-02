// Stand-in for `claude -p`. FAKE_CLAUDE_RECORD names a file that gets one JSON line per start;
// FAKE_CLAUDE_ANSWER names a JSON file: { stdout, stderr, exit, hang, readStdin }. A hang also starts one child.
// `join` overrides them for the join call, `noteCheck` for the note check, `checks` for the check writer, `hangAfter` hangs from that start on, `waitFile` delays the answer.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const file = process.env.FAKE_CLAUDE_ANSWER;
const given = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const system = process.argv[process.argv.indexOf('--system-prompt') + 1] ?? '';
let answer = system.includes('editor') ? { ...given, ...given.join } : given;
const log = process.env.FAKE_CLAUDE_RECORD;
const before = log && existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0;
if (before >= (answer.hangAfter ?? Infinity)) answer.hang = true;
const stdin = answer.readStdin === false ? null : readFileSync(0, 'utf8');
// The rule page's check needs an answer for each note that its prompt numbers.
if (stdin?.startsWith("Below is one user's page") && answer.noteCheck) {
  answer = { ...answer, ...answer.noteCheck };
} else if (stdin?.startsWith("Below is one user's page") && !answer.exit) {
  const notes = [...stdin.matchAll(/^\[(\d+)\] /gm)].map((m) => Number(m[1]));
  const result = JSON.stringify([{ notes, line: 1 }]);
  answer.stdout = JSON.stringify({ type: 'result', is_error: false, result });
}
// The check writer asks for one row for each numbered rule; `checks` says them, else none has a check.
if (stdin?.startsWith('You write small text checks')) {
  const rows = [...stdin.matchAll(/^\[(\d+)\] /gm)].map((m) => ({ n: Number(m[1]), check: null }));
  const result = JSON.stringify(rows);
  const none = { stdout: JSON.stringify({ type: 'result', is_error: false, result }) };
  answer = { ...answer, ...(answer.checks ?? (answer.exit ? {} : none)) };
}
// Both processes end by themselves, so a failed test leaves none behind.
const LIFE_MS = 20_000;
const child = answer.hang
  ? spawn(process.execPath, ['-e', `setTimeout(() => {}, ${LIFE_MS})`], { stdio: 'ignore' })
  : null;
const env = Object.fromEntries(
  ['CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY'].map((k) => [k, process.env[k]]),
);
const record = { argv: process.argv.slice(2), env, stdin, cwd: process.cwd(), pid: process.pid, childPid: child?.pid };
if (process.env.FAKE_CLAUDE_RECORD) {
  appendFileSync(process.env.FAKE_CLAUDE_RECORD, `${JSON.stringify(record)}\n`);
}
const giveUpAt = Date.now() + LIFE_MS;
while (answer.waitFile && !existsSync(answer.waitFile) && Date.now() < giveUpAt) {
  await new Promise((done) => setTimeout(done, 20));
}
process.stderr.write(answer.stderr ?? '');
process.stdout.write(answer.stdout ?? '');
process.exitCode = answer.exit ?? 0;
if (answer.hang) setTimeout(() => {}, LIFE_MS);
