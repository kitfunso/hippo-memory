// Runs a command with its output streamed live and the end of it kept.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { errorCode, errorFields, errorMessage, log, readerLeft } from '../../base/util/log.js';
import { killTree } from '../../host/kill-tree.js';
import { spawnArgv } from '../../host/spawn-argv.js';

/** The most output `runWatched` returns; the terminal still gets all of it. */
const OUTPUT_TAIL_BYTES = 64 * 1024;

/** The command passed its deadline and was killed. */
export class RunWatchedTimeoutError extends Error {
  constructor(
    readonly deadlineMs: number,
    readonly output: string,
  ) {
    super(`the command did not exit within ${deadlineMs} ms and was killed`);
    this.name = 'RunWatchedTimeoutError';
  }
}

/** Runs until the command ends: only the caller knows whether a long one is hung. */
export function runWatched(
  argv: readonly string[],
  deadlineMs?: number,
  kill: (pid: number) => Promise<void> = killTree,
): Promise<{ exitCode: number; output: string }> {
  let child: ChildProcess;
  try {
    child = spawnArgv(argv, WATCHED_SPAWN_OPTIONS);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
    return Promise.resolve({ exitCode: 1, output: errorMessage(err) });
  }
  return watchChild(child, deadlineMs, kill);
}

const WATCHED_SPAWN_OPTIONS: SpawnOptions = {
  // Both piped: tsc, eslint and pytest print their errors on stdout.
  stdio: ['inherit', 'pipe', 'pipe'],
  windowsHide: true,
};

function watchChild(
  child: ChildProcess,
  deadlineMs: number | undefined,
  kill: (pid: number) => Promise<void>,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    let tail = Buffer.alloc(0);

    const passOn = (out: NodeJS.WriteStream) => {
      let open = true;
      // A reader such as `head` may leave early: the command runs on, and its failure still counts.
      out.on('error', (err) => {
        if (!readerLeft(err)) throw err;
        open = false;
      });
      return (chunk: Buffer) => {
        tail = Buffer.concat([tail, chunk]);
        if (tail.length > OUTPUT_TAIL_BYTES) tail = tail.subarray(tail.length - OUTPUT_TAIL_BYTES);
        if (open) out.write(chunk);
      };
    };
    child.stdout?.on('data', passOn(process.stdout));
    child.stderr?.on('data', passOn(process.stderr));

    // Rejects first so the caller sees the timeout at once; the tree kill is not awaited.
    const stop = (limitMs: number): void => {
      reject(new RunWatchedTimeoutError(limitMs, tail.toString('utf8')));
      // Node reaped an exited child, so its pid may now name another process.
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      kill(child.pid).catch((err) => {
        log.warn(
          `run-watched: could not kill the tree of ${child.pid}: ${errorMessage(err)}`,
          errorFields(err),
        );
      });
    };
    const timer =
      deadlineMs === undefined ? undefined : setTimeout(() => stop(deadlineMs), deadlineMs);

    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, output: tail.toString('utf8') });
    });

    child.on('error', (err: Error) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, output: err.message });
    });
  });
}
