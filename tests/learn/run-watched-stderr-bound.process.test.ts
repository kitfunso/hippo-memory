import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryList } from '../../src/api/memories/memories.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import { handleWatch } from '../../src/surface/cli/learn.js';
import { makeEnv } from '../_helpers/cli-env.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { childEnv } from '../_helpers/with-fake-home.js';
import { runWatched, RunWatchedTimeoutError } from '../../src/surface/cli/run-watched.js';

/** Runs argv under runWatched with stderr captured, so the child's stderr is the result and the terminal stays quiet. */
async function stderrOf(argv: readonly string[]): Promise<{ exitCode: number; output: string }> {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    return await runWatched(argv);
  } finally {
    spy.mockRestore();
  }
}

const SHELL_META = ['a;b', 'c&d', '$(echo pwned)', '`id`', '|x', '%PATH%', 'two words'];

describe('runWatched', () => {
  it('returns only the last 64 KiB of stderr while the terminal gets all of it', async () => {
    const written: number[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(Buffer.byteLength(chunk));
      return true;
    });
    try {
      const script = "process.stderr.write('A'.repeat(200000)); process.stderr.write('END')";
      const { exitCode, output } = await runWatched([process.execPath, '-e', script]);
      expect(exitCode).toBe(0);
      expect(Buffer.byteLength(output)).toBe(64 * 1024);
      expect(output.endsWith('END')).toBe(true);
      expect(written.reduce((a, b) => a + b, 0)).toBe(200003);
    } finally {
      spy.mockRestore();
    }
  });

  it('kills a command that passes its deadline and rejects with a typed error', async () => {
    // A child that never exits on its own, so only the deadline can end it.
    const forever = 'setInterval(() => {}, 1 << 30)';
    const err = await runWatched([process.execPath, '-e', forever], 300).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RunWatchedTimeoutError);
    expect(err).toMatchObject({ deadlineMs: 300 });
  });

  it('lets a command with no deadline run for as long as it takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = runWatched([process.execPath, '-e', 'setTimeout(() => {}, 200)']);
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect((await run).exitCode).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hippo watch keeps the last error a tool printed on stdout', async () => {
    const root = makeRoot('watch-stdout');
    const script =
      "console.log('warning\\n'.repeat(100)); console.log('error TS2322: not a number'); process.exitCode = 2";
    const args = [process.execPath, '-e', script];
    const run = await runInProcess(() => handleWatch({ hippoRoot: root, tenantId: 'default', args, flags: {} }));
    expect([run.status, run.stderr]).toEqual([
      2,
      expect.stringMatching(/learned from failure: "[^"]*TS2322: not a number"/),
    ]);
    const [row] = await memoryList(cliApiContext(root, 'default'));
    expect(row?.content.endsWith('error TS2322: not a number')).toBe(true);
  });

  it.each([[['stdout']], [['stdout', 'stderr']]] as const)(
    'hippo watch saves the failure of a tool when the reader of %s leaves early',
    async (closed) => {
      const { cwd, hippoRoot, globalRoot } = makeEnv('watch-head');
      const script =
        "for (let i = 0; i < 20000; i++) console.log('line', i); console.log('error TS2322: not a number'); process.exitCode = 3";
      const child = spawn(process.execPath, [HIPPO_BIN, 'watch', '--', process.execPath, '-e', script], {
        cwd,
        env: childEnv({ ...process.env, HIPPO_HOME: globalRoot }),
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
      child.stdout.once('data', () => closed.forEach((name) => child[name].destroy()));

      expect((await once(child, 'close'))[0], stderr).toBe(3);
      const [row] = await memoryList(cliApiContext(hippoRoot, 'default'));
      expect(row?.content.endsWith('error TS2322: not a number')).toBe(true);
    },
  );

  it('a command runs on when its reader leaves, also with the code that macOS gives', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const run = runWatched([process.execPath, '-e', 'process.exitCode = 3']);
      const fail = (code: string) => process.stdout.emit('error', Object.assign(new Error(`write ${code}`), { code }));
      expect(() => fail('EPIPE')).not.toThrow();
      expect(() => fail('ECONNRESET')).not.toThrow();
      expect(() => fail('EIO')).toThrow('write EIO');
      expect((await run).exitCode).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('hippo watch keeps the message of a Node crash, not its stack and version', async () => {
    const root = makeRoot('watch-crash');
    const args = [process.execPath, join(root, 'no-such-script.js')];
    const run = await runInProcess(() => handleWatch({ hippoRoot: root, tenantId: 'default', args, flags: {} }));
    expect(run.stderr).toContain('learned from failure: "Error: Cannot find module');
    const [row] = await memoryList(cliApiContext(root, 'default'));
    expect(row?.content).toContain('Error: Cannot find module');
    expect(row?.content.match(/^ +at /gm)).toHaveLength(1);
  });

  it('hippo watch keeps the reason a test runner printed before its long summary', async () => {
    const root = makeRoot('watch-summary');
    const script =
      "console.log('\\x1b[31mAssertionError\\x1b[39m: expected 200 to be 401'); console.log('a.ts | 100 |\\n'.repeat(60)); " +
      "console.log('Tests  1 failed'); process.exitCode = 1";
    const args = [process.execPath, '-e', script];
    await runInProcess(() => handleWatch({ hippoRoot: root, tenantId: 'default', args, flags: {} }));
    const [row] = await memoryList(cliApiContext(root, 'default'));
    expect(row?.content).toContain('AssertionError: expected 200 to be 401');
    expect(row?.content.endsWith('Tests  1 failed')).toBe(true);
  });

  it('hands every argument to the program literally, with no shell to read ; & or $()', async () => {
    const { exitCode, output } = await stderrOf([
      process.execPath,
      '-e',
      'process.stderr.write(JSON.stringify(process.argv.slice(1)))',
      ...SHELL_META,
    ]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(output)).toEqual(SHELL_META);
  });

  it('reports a program that is not on PATH as a failed run, not a throw', async () => {
    const { exitCode, output } = await stderrOf(['hippo-no-such-program-for-watch']);
    expect(exitCode).toBe(1);
    expect(output).toContain('ENOENT');
  });

  it.runIf(process.platform === 'win32')('runs a .cmd shim with the same literal arguments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hippo-run-watched-'));
    try {
      const echo = join(dir, 'echo-args.js');
      writeFileSync(echo, 'process.stderr.write(JSON.stringify(process.argv.slice(2)))');
      const shim = join(dir, 'shim.cmd');
      writeFileSync(shim, `@"${process.execPath}" "${echo}" %*\r\n`);
      const { exitCode, output } = await stderrOf([shim, ...SHELL_META]);
      expect(exitCode).toBe(0);
      expect(JSON.parse(output)).toEqual(SHELL_META);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
