import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import type { TurnWork } from '../../src/base/guards/turn-work.js';
import { runGuards, type GuardOutcome } from '../../src/infra/guards/guard-sandbox.js';
import { distUrl } from '../_helpers/agent-memories-world.js';

const WORK: TurnWork = { user: 'ship it', files: [], commands: ['git push'], commits: [], reply: 'done' };

const GOOD = 'function guard(ctx) { return ["saw " + ctx.commands[0]]; }';
const ALARM: GuardOutcome = { messages: ['saw git push'] };
const NOTHING: GuardOutcome = { messages: ['nothing'] };

/** Runs each code as one guard, in the order given. */
async function run(codes: readonly string[], work: TurnWork = WORK): Promise<(GuardOutcome | undefined)[]> {
  const guards = codes.map((code, i) => ({ id: `g${i}`, code }));
  const results = await runGuards(guards, () => work);
  return guards.map((guard) => results.get(guard.id));
}

const body = (text: string): string => `function guard(ctx) { ${text} }`;

// Guard-side probe: walks `.caller` from a function and tries each one's constructor on `process`.
const REACH = `function reach(from) {
  const seen = [];
  try { for (let f = from; f; f = f.caller) seen.push(f); } catch (e) {}
  for (const f of seen) { try { return typeof f.constructor('return process')(); } catch (e) {} }
  return 'nothing';
}
`;

// A probe that says 'nothing' only when `expression` throws or gives no object.
const tries = (expression: string): string =>
  body(`try { const got = ${expression}; return [typeof got === 'undefined' ? 'nothing' : typeof got]; }
    catch (e) { return ['nothing']; }`);

const SPIN = 'for (;;) {}';

// At the stack limit, `new Error().stack` can throw an error that belongs to the runner's own realm.
const STACK_LIMIT = body(`let F0 = null;
  function deep() {
    try { deep(); } catch (e) {}
    if (F0) return;
    try { void new Error('x').stack; } catch (e) {
      try { const F = e.constructor.constructor; if (F !== Function) F0 = F; } catch (x) {} } }
  deep();
  try { return [typeof F0('return process')()]; } catch (e) { return ['nothing']; }`);

describe('guard sandbox', () => {
  it.each([
    'import("x")',
    'import ("x")',
    'import\n("x")',
    'import/**/("x")',
    'import//a\n("x")',
    'import<!--a\n("x")',
    'import\n-->a\n("x")',
    'import.meta',
    'import.source("x")',
    'import\u2028("x")',
    'import\ufeff("x")',
  ])('never runs code that holds %j', async (form) => {
    expect(await run([body(`const f = () => ${form}\n; return [];`), GOOD])).toEqual([{ fault: 'import' }, ALARM]);
  });

  it.each([
    [
      'process, require and fetch',
      body(`const t = [typeof process, typeof require, typeof fetch];
      return t.every((x) => x === 'undefined') ? ['nothing'] : t;`),
    ],
    ['the global object constructor', tries("this.constructor.constructor('return process')()")],
    ['the ctx constructor', tries("ctx.constructor.constructor('return process')()")],
    [
      "an error's constructor",
      body(`try { null.x } catch (error) {
      try { return [typeof error.constructor.constructor('return process')()]; } catch (e) { return ['nothing']; } }`),
    ],
    [
      'the frames of a stack trace',
      `${REACH}${body(`Error.prepareStackTrace = (e, frames) => frames;
      const found = new Error().stack.map((frame) => frame.getFunction()).filter(Boolean).map(reach);
      return [found.find((x) => x !== 'nothing') || 'nothing'];`)}`,
    ],
    [
      'a getter on the result',
      `${REACH}${body(`const list = [];
      Object.defineProperty(list, 0, { enumerable: true, get: function get() { return reach(get); } });
      return list;`)}`,
    ],
    ['an error made at the stack limit', STACK_LIMIT],
    ['a toJSON on the result', `${REACH}${body(`return { toJSON: function json() { return [reach(json)]; } };`)}`],
  ])('gives a guard nothing through %s', async (_name, code) => {
    expect(await run([code])).toEqual([NOTHING]);
  });

  // Each trap spins outside the guard's time limit, so a read by the runner would not end as `throws`.
  it.each([
    ['a message getter that walks .caller', `${REACH}${body(`throw { get message() { reach(guard); ${SPIN} } };`)}`],
    [
      'a stack getter',
      body(`const error = new Error('x');
      Object.defineProperty(error, 'stack', { get() { ${SPIN} } }); throw error;`),
    ],
    ['a proxy', body(`throw new Proxy({}, new Proxy({}, { get: () => () => { ${SPIN} } }));`)],
    ['a toString on the result', body(`return { toJSON() { throw { toString() { ${SPIN} } }; } };`)],
  ])('reads nothing of a thrown value with %s', async (_name, code) => {
    expect(await run([code, GOOD])).toEqual([{ fault: 'throws' }, ALARM]);
  });

  it('keeps what a guard changes inside its own context', async () => {
    const changes = body(`Array.prototype.every = () => true; JSON.stringify = () => ({ length: 1 }); return [1];`);
    const reads = body(`return JSON.stringify([1].every((x) => x === 2)) === 'false' ? ['nothing'] : ['changed'];`);
    expect(await run([changes, reads])).toEqual([{ fault: 'not-a-list' }, NOTHING]);
  });

  it.each([
    ['throws', 'throws', body(`throw new Error('secret');`)],
    ['has no function named guard', 'throws', 'const x = 1;'],
    ['returns a string', 'not-a-list', body(`return 'alarm';`)],
    ['returns a list with a number', 'not-a-list', body(`return ['a', 1];`)],
    ['returns nothing', 'not-a-list', body('')],
    ['is async', 'not-a-list', 'async function guard(ctx) { return []; }'],
    ['loops for ever', 'too-slow', body(SPIN)],
    ['loops for ever in a promise job', 'too-slow', body(`Promise.resolve().then(() => { ${SPIN} }); return [];`)],
  ])('names the fault of a guard that %s and runs the next one', async (_name, fault, code) => {
    expect(await run([code, GOOD])).toEqual([{ fault }, ALARM]);
  });

  it('ends a guard that uses up the memory and runs the next one', async () => {
    // Flat strings fill the heap at once; the collector walks many arrays past the time limit.
    const fill = body(`const all = []; for (;;) { const s = 'x'.repeat(5e8); all.push(s, s.charCodeAt(0)); }`);
    const [first, next] = await run([fill, GOOD]);
    // A slow machine can reach the time limit before the heap is full.
    expect([{ fault: 'died' }, { fault: 'too-slow' }]).toContainEqual(first);
    expect(next).toEqual(ALARM);
  });

  it('goes on after a promise that is refused with no handler', async () => {
    const refused = body(`Promise.reject({ get message() { ${SPIN} } }); return [];`);
    expect(await run([refused, GOOD])).toEqual([{ messages: [] }, ALARM]);
  });

  it('keeps only as much of a huge result as a question can show', async () => {
    const many = body(`return ['y'.repeat(5000), ...new Array(1e6).fill('z')];`);
    const [first, second] = await run([many, GOOD]);
    expect(first).toEqual({ messages: ['y'.repeat(1200), ...Array.from({ length: 1199 }, () => 'z')] });
    expect(second).toEqual(ALARM);
  });

  it('gives no-time to the guards that do not fit in the run', async () => {
    const results = await run([...Array.from({ length: 9 }, () => body(SPIN)), GOOD]);
    expect(results[0]).toEqual({ fault: 'too-slow' });
    expect(results.slice(8)).toEqual([{ fault: 'no-time' }, { fault: 'no-time' }]);
  });

  it('takes 16 MB of work', async () => {
    const half = 'x'.repeat(8 * 1024 * 1024);
    const file = { path: 'a.ts', status: 'M', added: [], removed: [], before: half, after: half } as const;
    const size = body('return [String(ctx.files[0].before.length + ctx.files[0].after.length)];');
    expect(await run([size], { ...WORK, files: [file] })).toEqual([{ messages: [String(16 * 1024 * 1024)] }]);
  });

  it('gives died for a line of the child that is no outcome, and reads the next one', async () => {
    // The real spawn with another script, which prints what the runner never would.
    const printed = `${['', 'not json', '{"messages":[1]}', '{"messages":["ok"]}'].join('\n')}\n`;
    const script = `process.stdin.resume(); process.stdout.write(${JSON.stringify(printed)});`;
    const real = childProcess.spawn;
    const swapped = vi
      .spyOn(childProcess, 'spawn')
      .mockImplementation((command) => real(command, ['-e', script], { stdio: 'pipe' }));
    syncBuiltinESMExports();
    try {
      expect(await run([GOOD, GOOD, GOOD])).toEqual([{ fault: 'died' }, { fault: 'died' }, { messages: ['ok'] }]);
    } finally {
      swapped.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('starts the child with no rights and no variables', async () => {
    const spawned = vi.spyOn(childProcess, 'spawn');
    syncBuiltinESMExports();
    try {
      expect(await run([GOOD])).toEqual([ALARM]);
      const [, args, options] = spawned.mock.calls[0];
      expect(args).toContain('--permission');
      expect(options?.env).toEqual({});
    } finally {
      spawned.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('gives died, not an error, when the child cannot start', async () => {
    const warned = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const node = process.execPath;
    process.execPath = `${node}-missing`;
    try {
      expect(await run([GOOD, GOOD])).toEqual([{ fault: 'died' }, { fault: 'died' }]);
      expect(warned.mock.calls.join('')).toContain('did not start');
    } finally {
      process.execPath = node;
      warned.mockRestore();
    }
  });

  it.each([
    ['at once', "() => { throw new Error('unread'); }"],
    ['after a wait', "async () => { await null; throw new Error('unread'); }"],
  ])('rejects when the work cannot be read %s, and leaves no child behind', (_when, fail) => {
    const script = `import { runGuards } from ${JSON.stringify(distUrl('infra/guards/guard-sandbox.js'))};
      await runGuards([{ id: 'g', code: '' }], ${fail}).catch((err) => process.stdout.write(err.message));`;
    // A child left waiting for its input keeps this process alive until the timeout throws.
    const args = ['--input-type=module', '-e', script];
    expect(execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000 })).toBe('unread');
  });

  it('does not read the work when every guard is refused', async () => {
    const readWork = vi.fn(() => WORK);
    const results = await runGuards([{ id: 'g', code: "import('node:fs')" }], readWork);
    expect(results.get('g')).toEqual({ fault: 'import' });
    expect(readWork).not.toHaveBeenCalled();
  });
});
