// How many git calls the guard turn reader makes, and in how much time.
import { mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStarter } from '../../src/base/ports/git.js';
import { log } from '../../src/base/util/log.js';
import { withRepoWork } from '../../src/surface/capture/turn-reader.js';
import { clock, commandLine, replyLine, userLine } from '../_helpers/guard-transcript.js';
import { folder, git, patient, read, removeFolders, repo, save, write } from '../_helpers/guard-turn.js';

afterAll(removeFolders);
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));

/** Writes a file with a modified time inside the turn. */
function touch(dir: string, name: string, text: string): void {
  write(dir, name, text);
  utimesSync(join(dir, name), new Date(clock(20)), new Date(clock(20)));
}

describe('the git calls of a turn', () => {
  it('asks for the commits and for the files of the shell at once', async () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'first');
    touch(dir, 'f.txt', 'g\n');
    let open = 0;
    let most = 0;
    const counted: GitStarter = {
      async start(args, call) {
        most = Math.max(most, (open += 1));
        const done = await patient.start(args, call);
        open -= 1;
        return done;
      },
    };
    const turn = read([userLine(0, 'go'), commandLine(1, 'git commit -m x f.txt', dir), replyLine(100, sha)]);
    const work = await withRepoWork(turn, counted);
    expect([work.commits, work.files.map((f) => f.after)]).toEqual([['first'], ['g\n']]);
    expect(most).toBe(2);
  });

  it('makes no more calls when the time for all calls is spent', async () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'first');
    touch(dir, 'new.txt', 'n\n');
    const asked: string[] = [];
    const slow: GitStarter = {
      async start(args, call) {
        asked.push(args.find((word) => ['log', 'diff', 'ls-files'].includes(word)) ?? '');
        const done = await patient.start(args, call);
        vi.advanceTimersByTime(6_000);
        return done;
      },
    };
    const turn = read([userLine(0, 'go'), commandLine(1, 'git commit -m x; cat new.txt', dir), replyLine(100, sha)]);
    expect((await withRepoWork(turn, slow)).commits).toEqual(['first']);
    expect(asked).toEqual(['log', 'diff']);
  });

  it('counts the worktrees of one repo once, with no git call for a folder', async () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'one repo');
    const tree = `${folder()}/tree`;
    git(dir, 'worktree', 'add', '-b', 'other', tree);
    const folders = [dir, tree].flatMap((top) => Array.from({ length: 15 }, (_, i) => `${top}/d${i}`));
    folders.forEach((f) => mkdirSync(f));
    const turn = read([
      userLine(0, 'go'),
      ...folders.map((f, i) => commandLine(i + 1, 'git commit -m x', f)),
      replyLine(100, sha),
    ]);
    const calls: (string | undefined)[] = [];
    const counted: GitStarter = {
      start(args, call) {
        calls.push(args.find((word) => !word.startsWith('-') && !word.includes('=')));
        return patient.start(args, call);
      },
    };
    expect((await withRepoWork(turn, counted)).commits).toEqual(['one repo']);
    expect(calls).toEqual(['log']);
  });

  it('reads each repo with one git log, and applies the commits of all repos oldest first', async () => {
    const one = repo('one');
    const two = repo('two');
    const shas = [
      [one, 10, 'first'],
      [two, 20, 'middle'],
      [one, 30, 'last'],
    ].map(([dir, at, message]) => {
      write(String(dir), `${message}.txt`, 'x\n');
      return save(String(dir), Number(at), String(message));
    });
    const turn = read([
      userLine(0, 'go'),
      commandLine(1, 'git commit -m x', one),
      commandLine(2, 'git commit -m x', two),
      replyLine(100, shas.join(' ')),
    ]);
    let logs = 0;
    const counted: GitStarter = {
      start(args, call) {
        if (args.includes('log')) logs += 1;
        // A `log.showSignature` setting of the user must not reach the output.
        expect(args).toContain('--no-show-signature');
        return patient.start(args, call);
      },
    };
    expect((await withRepoWork(turn, counted)).commits).toEqual(['first', 'middle', 'last']);
    expect(logs).toBe(2);
  });

  it('warns once when git used up the time of the check', async () => {
    const dir = repo();
    touch(dir, 'f.txt', 'x\n');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const start = vi.fn(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(6_000);
      return { ok: false, status: null, error: new Error() } as const;
    });
    const turn = read([
      userLine(0, 'go'),
      commandLine(1, 'git commit -m x && cat f.txt', dir),
      replyLine(50, 'abcdef1'),
    ]);
    await withRepoWork(turn, { start });
    expect(start).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('were not read')]]);
    warn.mockRestore();
  });
});
