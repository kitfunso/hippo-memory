// Runs guard code in a child process: no file, process or worker rights, and a bare vm context per guard.
import { spawn } from 'node:child_process';
import type { TurnWork } from '../../base/guards/turn-work.js';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../../base/util/json.js';
import { errorClassFields, log } from '../../base/util/log.js';

export type GuardFault = 'import' | 'throws' | 'not-a-list' | 'too-slow' | 'died' | 'no-time';

export type GuardOutcome =
  | { readonly messages: readonly string[] }
  | { readonly fault: GuardFault };

export interface GuardCode {
  readonly id: string;
  readonly code: string;
}

const GUARD_MS = 1000;
const RUN_MS = 8000;
// The question shows no more than this of the messages, so the child sends no more.
const MESSAGE_CAP = 1200;
// The last flag shuts `Function` in the runner's own realm, which a stack overflow can hand to a guard.
const FLAGS = [
  '--permission',
  '--max-old-space-size=512',
  '--no-warnings',
  '--disallow-code-generation-from-strings',
];
const IMPORT_CALL = /\bimport\b\s*(?:[(./]|<!--|-->)/;

// A string and not an entry file, so it starts the same from dist, dist/bundle and the TypeScript source.
// It never reads a value that guard code threw: a getter on one could walk `.caller` into this realm.
const RUNNER = String.raw`'use strict';
const vm = require('node:vm');
process.on('unhandledRejection', () => {});
// One turn of the event loop per line, so a refused promise is met between guards on every system.
const say = (line) => new Promise((done) => process.stdout.write(line + '\n', () => setImmediate(done)));
function run(code, input) {
  const started = performance.now();
  const spent = () => performance.now() - started;
  const limits = () => ({ timeout: Math.max(1, Math.ceil(${GUARD_MS} - spent())), displayErrors: false });
  try {
    const box = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: 'afterEvaluate',
    });
    box.__input = input;
    vm.runInContext(code, box, limits());
    const out = vm.runInContext('JSON.stringify(guard(JSON.parse(__input)))', box, limits());
    const list = typeof out === 'string' ? JSON.parse(out) : null;
    if (!Array.isArray(list) || !list.every((m) => typeof m === 'string')) return { fault: 'not-a-list' };
    return { messages: list.slice(0, ${MESSAGE_CAP}).map((m) => m.slice(0, ${MESSAGE_CAP})) };
  } catch {
    // The timer can fire a little early, and the error cannot be asked which it is.
    return { fault: spent() >= ${GUARD_MS} * 0.9 ? 'too-slow' : 'throws' };
  }
}
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', async () => {
  const { codes, input } = JSON.parse(text);
  for (const code of codes) await say(JSON.stringify(run(code, input)));
  process.exit(0);
});
say('');
`;

/** Why this code is never run, or `undefined` when nothing stops it. */
export function whyGuardCannotRun(code: string): GuardFault | undefined {
  return IMPORT_CALL.test(code) ? 'import' : undefined;
}

interface ChildRun {
  readonly started: boolean;
  readonly timedOut: boolean;
  /** One for each guard that finished, in the order given. */
  readonly outcomes: readonly GuardOutcome[];
}

/** What one line of the child says; a line that is no outcome counts as a child that died. */
function outcomeOf(line: string): GuardOutcome {
  const value = tryParseJson(line);
  if (isJsonObjectLiteral(value)) {
    const { messages, fault } = value;
    if (Array.isArray(messages) && messages.every(isJsonString)) return { messages };
    if (fault === 'throws' || fault === 'not-a-list' || fault === 'too-slow') return { fault };
  }
  return { fault: 'died' };
}

interface Prepared {
  readonly input: string;
  /** The time left for the run. */
  readonly ms: number;
}

/** `prepare` runs once the child is starting, so that the child boots while the work is read. */
function runChild(codes: readonly string[], prepare: () => Promise<Prepared>): Promise<ChildRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...FLAGS, '-e', RUNNER], {
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    let timedOut = false;
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      ended = true;
      clearTimeout(timer);
      // The first line says the child is up; what follows the last newline was cut off.
      const [up, ...lines] = out.split('\n').slice(0, -1);
      const outcomes = lines.slice(0, codes.length).map(outcomeOf);
      resolve({ started: up !== undefined, timedOut, outcomes });
    };
    child.on('error', (err) => {
      log.debug('guard sandbox: child error', errorClassFields(err));
      finish();
    });
    child.on('close', finish);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    // A child that died early closes the pipe; `close` reports that run.
    child.stdin.on('error', (err) =>
      log.debug('guard sandbox: input not read', errorClassFields(err)),
    );
    const feed = async (): Promise<void> => {
      const { input, ms } = await prepare();
      if (ended) return;
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, ms);
      child.stdin.end(JSON.stringify({ codes, input }));
    };
    feed().catch((err: Error) => {
      // Without the kill the child waits for its input and this process never ends.
      child.kill('SIGKILL');
      reject(err);
    });
  });
}

/** For each guard id, the messages it returned or why it gave none; a guard never stops the others.
 * `readWork` is not called when no guard can run. */
export async function runGuards(
  guards: readonly GuardCode[],
  readWork: () => TurnWork | Promise<TurnWork>,
): Promise<ReadonlyMap<string, GuardOutcome>> {
  const results = new Map<string, GuardOutcome>();
  const give = (guard: GuardCode, outcome: GuardOutcome): void =>
    void results.set(guard.id, outcome);
  let left = guards.filter((guard) => {
    const fault = whyGuardCannotRun(guard.code);
    if (fault !== undefined) give(guard, { fault });
    return fault === undefined;
  });
  let reading: Promise<string> | undefined;
  let deadline = Infinity;
  const readInput = async (): Promise<string> => JSON.stringify(await readWork());
  const prepare = async (): Promise<Prepared> => {
    const input = await (reading ??= readInput());
    if (deadline === Infinity) deadline = Date.now() + RUN_MS;
    return { input, ms: deadline - Date.now() };
  };
  let unrun: GuardFault = 'no-time';
  while (left.length > 0 && Date.now() < deadline) {
    const codes = left.map((guard) => guard.code);
    const run = await runChild(codes, prepare);
    run.outcomes.forEach((outcome, i) => give(left[i], outcome));
    left = left.slice(run.outcomes.length);
    if (run.timedOut) break;
    if (!run.started) {
      log.warn('guard sandbox: the child process did not start');
      unrun = 'died';
      break;
    }
    // The child ended by itself: the guard it was running is at fault, the rest get a new child.
    if (left.length > 0) give(left[0], { fault: 'died' });
    left = left.slice(1);
  }
  for (const guard of left) give(guard, { fault: unrun });
  return results;
}
