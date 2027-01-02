// Stand-in for `claude -p`. FAKE_CLAUDE_RECORD names a file that gets one JSON line per start;
// FAKE_CLAUDE_ANSWER names a JSON file: { stdout, stderr, exit, hang, readStdin }. A hang also starts one child.
// `join` overrides them for the join call, `hangAfter` hangs from that start on, `waitFile` delays the answer.
// `claude auth status` has an answer of its own, `auth`.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const file = process.env.FAKE_CLAUDE_ANSWER;
const given = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const system = process.argv[process.argv.indexOf('--system-prompt') + 1] ?? '';
const printed = system.includes('editor') ? { ...given, ...given.join } : given;
const answer = process.argv.includes('status') ? { ...given.auth } : printed;
const log = process.env.FAKE_CLAUDE_RECORD;
const before = log && existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0;
if (before >= (answer.hangAfter ?? Infinity)) answer.hang = true;
const stdin = answer.readStdin === false ? null : readFileSync(0, 'utf8');
if (answer.failOn && stdin?.includes(answer.failOn)) Object.assign(answer, { exit: 1, stderr: 'please log in' });
const says = (items) => JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(items) });
const found = (pattern) => [...(stdin ?? '').matchAll(pattern)];
// The question of a run: a line for each message, and "Forget line N" removes line N.
const ofRun = (text) => {
  const said = text.split('\nNEW MESSAGES\n')[1].split('\n\nAnswer with JSON only')[0];
  const changes = said.split(/\n\n(?=\[\d+\] )/).map((part) => {
    const quote = part.replace(/^\[\d+\] /, '');
    const gone = /^Forget line (\d+)/.exec(quote);
    if (gone) return { do: 'remove', line: Number(gone[1]), rule: '', quote };
    return { do: 'add', line: null, rule: quote, everywhere: false, quote };
  });
  return JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ private: [], changes }) });
};
if (answer.echo && !answer.exit && stdin?.includes('\nNEW MESSAGES\n')) {
  const garbled = answer.garbleOn && stdin.includes(answer.garbleOn);
  answer.stdout = garbled ? JSON.stringify({ type: 'result', is_error: false, result: 'no idea' }) : ofRun(stdin);
} else if (stdin?.startsWith("Below is one user's page") && !answer.exit) {
  // The rule page's check needs an answer for each note that its prompt numbers.
  const notes = found(/^\[(\d+)\] /gm).map((m) => Number(m[1]));
  // With `echo` the lines of the join stay as they are, and with `mute` no note gets an answer.
  answer.stdout = says(answer.mute ? [] : [answer.echo ? { notes, drop: 'one job' } : { notes, line: 1 }]);
} else if (answer.echo && !answer.exit) {
  // With `short` a line of the join is the first 5 words of its note.
  const cut = (rule) => (answer.short ? rule.split(' ').slice(0, 5).join(' ') : rule);
  const items = system.includes('editor')
    ? found(/^\[(\d+)\] \d{4}-\d\d-\d\d (.+) \(applies: /gm).map(([, n, rule]) => ({ rule: cut(rule), from: [Number(n)] }))
    : found(/^\[\d{4}-\d\d-\d\d [^\]]*\] (.+)$/gm).map(([, text]) => ({ rule: text, applies: 'always', quote: text }));
  answer.stdout = says(items);
}
// Both processes end by themselves, so a failed test leaves none behind.
const LIFE_MS = 20_000;
const child = answer.hang
  ? spawn(process.execPath, ['-e', `setTimeout(() => {}, ${LIFE_MS})`], { stdio: 'ignore' })
  : null;
const env = Object.fromEntries(
  ['CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'DISABLE_PROMPT_CACHING'].map((k) => [
    k,
    process.env[k],
  ]),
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
