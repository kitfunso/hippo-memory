// Stand-in for `claude -p`. FAKE_CLAUDE_RECORD names a file that gets one JSON line per start;
// FAKE_CLAUDE_ANSWER is JSON: { stdout, stderr, exit, hang, readStdin }. A hang also starts one child.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const answer = JSON.parse(process.env.FAKE_CLAUDE_ANSWER ?? '{}');
const stdin = answer.readStdin === false ? null : readFileSync(0, 'utf8');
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
process.stderr.write(answer.stderr ?? '');
process.stdout.write(answer.stdout ?? '');
process.exitCode = answer.exit ?? 0;
if (answer.hang) setTimeout(() => {}, LIFE_MS);
