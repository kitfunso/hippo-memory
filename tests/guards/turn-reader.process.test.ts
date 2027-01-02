import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, utimesSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnWork } from '../../src/base/guards/turn-work.js';
import { log } from '../../src/base/util/log.js';
import { processGit } from '../../src/infra/git-runner.js';
import { readTurn, withRepoWork, type Turn } from '../../src/surface/capture/turn-reader.js';
import { commit } from '../_helpers/churn-git-repo.js';
import {
  clock,
  commandLine,
  createResult,
  editResult,
  errorResult,
  replyLine,
  userLine,
  writeTranscript,
} from '../_helpers/guard-transcript.js';
import { folder, git, patient, read, removeFolders, repo, save, write } from '../_helpers/guard-turn.js';

afterAll(removeFolders);
// The reader's git budget must not depend on how busy the test machine is.
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));

/** A turn that ran `command` in `cwd` and then showed `words` in its reply. */
function commitTurn(cwd: string, command: string, ...words: string[]): TurnWork {
  const turn = read([
    userLine(0, 'commit it'),
    commandLine(1, command, cwd),
    replyLine(100, `Committed ${words.join(' and ')}.`),
  ]);
  return withRepoWork(turn, patient);
}

const paths = (work: TurnWork): string[] => work.files.map((f) => f.path).sort();

describe('the start of a turn', () => {
  it.each([
    ['a tool result', [{ type: 'tool_result', content: 'ok' }], {}],
    ['a meta line', 'Stop hook feedback: fix it', { isMeta: true }],
    ['a sub-agent line', 'sub task', { isSidechain: true }],
    ['a compact summary', 'summary', { isCompactSummary: true }],
    ['a slash command', '<command-name>/x</command-name>', {}],
    ['a shell line', '<bash-input>ls</bash-input>', {}],
  ])('does not move for %s', (_name, content, extra) => {
    const turn = read([
      userLine(0, 'go'),
      commandLine(1, 'first', '/'),
      userLine(2, content, extra),
      replyLine(3, 'a'),
    ]);
    expect(turn.start).toBe(clock(0));
    expect(turn.work.commands).toEqual(['first']);
  });

  it.each([
    ['a task notice', '<task-notification>done</task-notification>', {}],
    ['another chat', 'Another Claude session sent a message: hi', { isMeta: true, origin: { kind: 'peer' } }],
    ['a scheduled prompt', 'Run the nightly check.', { isMeta: true }],
  ])('moves for %s', (_name, content, extra) => {
    const notice = userLine(2, content, { promptSource: 'system', ...extra });
    expect(read([userLine(0, 'go'), notice, replyLine(3, 'a')]).start).toBe(clock(2));
  });

  it('is the newest user line when a compaction wrote older lines again at the end', () => {
    const turn = read([userLine(0, 'old'), userLine(10, 'new'), replyLine(11, 'b'), userLine(0, 'old')]);
    expect(turn.start).toBe(clock(10));
    expect(turn.work.reply).toBe('b');
  });

  it('is found further back than the first read', () => {
    const long = 'x'.repeat(100_000);
    const lines = [userLine(0, 'old'), userLine(1, 'go'), commandLine(2, 'first', '/')];
    const turn = read([...lines, ...[3, 4, 5, 6].map((at) => replyLine(at, long))]);
    expect(turn.start).toBe(clock(1));
    expect(turn.work.commands).toEqual(['first']);
  });

  it('says that a program wrote it', () => {
    expect(read([userLine(0, 'go', { entrypoint: 'sdk-cli' })]).isScripted).toBe(true);
    expect(read([userLine(0, 'go', { entrypoint: 'cli' })]).isScripted).toBe(false);
  });

  it('gives nothing for a transcript that cannot be read or holds no start', () => {
    expect(readTurn(join(folder(), 'none.jsonl'))).toBeUndefined();
    expect(readTurn(writeTranscript(join(folder(), 't.jsonl'), [replyLine(0, 'a')]))).toBeUndefined();
  });
});

describe('the files the file tools wrote', () => {
  it('gives one entry for each file, from its first text to its last', () => {
    const turn = read([
      userLine(0, 'go'),
      createResult(1, '/r/new.ts', 'n\n'),
      editResult(2, '/r/one.ts', 'a\n', 'a', 'b'),
      editResult(3, '/r/two.ts', 'a\n', 'a', 'b'),
      editResult(4, '/r/two.ts', 'b\n', 'b', 'c'),
    ]);
    expect(turn.work.files).toEqual([
      { path: '/r/new.ts', status: 'A', added: ['n'], removed: [], before: null, after: 'n\n' },
      { path: '/r/one.ts', status: 'M', added: ['b'], removed: ['a'], before: 'a\n', after: 'b\n' },
      { path: '/r/two.ts', status: 'M', added: ['c'], removed: ['a'], before: 'a\n', after: 'c\n' },
    ]);
  });

  const filesOf = (...lines: Parameters<typeof writeTranscript>[1]): TurnWork['files'] =>
    read([userLine(0, 'go'), ...lines]).work.files;

  it('gives no full text of a big file that was edited, and keeps that of an overwrite', () => {
    const over = { filePath: '/r/w.ts', content: 'new\n', originalFile: null, structuredPatch: [{ lines: ['+new'] }] };
    const cut = { filePath: '/r/x.ts', originalFile: 'a\n', oldString: 'a', structuredPatch: [{ lines: ['-a'] }] };
    const [wrote, cutting] = [over, cut].map((r, i) => userLine(2 + i, 'w', { toolUseResult: r, isMeta: true }));
    expect(filesOf(editResult(1, '/r/big.ts', null, 'a', 'b'), wrote, cutting)).toEqual([
      { path: '/r/big.ts', status: 'M', added: ['b'], removed: ['a'], before: null, after: null },
      { path: '/r/w.ts', status: 'M', added: ['new'], removed: [], before: null, after: 'new\n' },
      { path: '/r/x.ts', status: 'M', added: [], removed: ['a'], before: 'a\n', after: null },
    ]);
  });

  it('drops a line that one edit added and a later edit removed', () => {
    const edits = [editResult(1, '/r/f.ts', 'a\n', 'a', 'b'), editResult(2, '/r/f.ts', 'b\n', 'b', 'a')];
    expect(filesOf(...edits)).toEqual([]);
  });

  it.each([
    ['a refused command', 'The user refused this tool use.', []],
    ['a refused command with a list result', [{ type: 'text', text: 'Hook denied it' }], []],
    ['a failed command', 'Exit code 1\nnothing to commit', ['git commit -m x']],
  ])('counts %s only if it ran', (_name, content, commands) => {
    const lines = [commandLine(1, 'git commit -m x', '/', 'one'), errorResult(2, 'one', content)];
    expect(read([userLine(0, 'go'), ...lines]).work.commands).toEqual(commands);
  });

  it('looks up no commit for a refused git commit', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'not mine');
    const lines = [commandLine(1, 'git commit -m x', dir, 'one'), errorResult(2, 'one', 'Denied')];
    const turn = read([userLine(0, 'go'), ...lines, replyLine(100, sha)]);
    expect(withRepoWork(turn, patient).commits).toEqual([]);
  });

  // Off Windows `//host/x` is an ordinary local path.
  it.runIf(process.platform === 'win32')('leaves a folder on a share out of the folders', () => {
    const share = '//hippo.invalid/s';
    const turn = read([userLine(0, 'go', { cwd: share }), commandLine(1, 'cd sub && ls', share)]);
    expect(turn.folders).toEqual([]);
  });
});

describe('the commits of the turn', () => {
  it('gives the message and the files of a commit, not of an older one or of another session', () => {
    const dir = repo();
    write(dir, 'old.txt', 'old\n');
    const older = save(dir, -50, 'older work');
    write(dir, 'under.txt', 'under\n');
    save(dir, 5, 'their work under mine');
    write(dir, 'mine.txt', 'mine\n');
    const mine = save(dir, 10, 'my work');
    write(dir, 'theirs.txt', 'theirs\n');
    save(dir, 20, 'their work');
    write(dir, 'late.txt', 'late\n');
    const late = save(dir, 200, 'made after the turn');
    const work = commitTurn(dir, 'git commit -m "my work"', mine, older, late);
    expect(work.commits).toEqual(['my work']);
    const file = { path: `${dir}/mine.txt`, status: 'A', added: ['mine'], removed: [], before: null, after: 'mine\n' };
    expect(work.files).toEqual([file]);
  });

  it('gives the text file that follows a PNG', () => {
    const dir = repo();
    write(dir, 'a.png', Buffer.from([0x89, 0x50, 0, 0, 1]));
    write(dir, 'b.txt', 'no newline at the end');
    const both = save(dir, 10, 'add both');
    const work = commitTurn(dir, 'git commit -m "add both"', both);
    expect(work.files.map((f) => [f.path, f.after])).toEqual([[`${dir}/b.txt`, 'no newline at the end']]);
  });

  it('gives one entry for an edit and its commit, and a later edit wins', () => {
    const dir = repo();
    write(dir, 'f.txt', 'a\n');
    commit(dir, clock(-50), 'base');
    write(dir, 'f.txt', 'b\n');
    const changed = save(dir, 10, 'change f');
    const lines = [
      userLine(0, 'go'),
      editResult(5, `${dir}/f.txt`, 'a\n', 'a', 'b'),
      commandLine(9, 'git commit -am "change f"', dir),
      replyLine(100, changed),
    ];
    const committed = withRepoWork(read(lines), patient).files;
    expect(committed.map((f) => [f.added, f.before, f.after])).toEqual([[['b'], 'a\n', 'b\n']]);
    const later = [...lines, editResult(101, `${dir}/f.txt`, 'b\n', 'b', 'c'), replyLine(102, 'ok')];
    const edited = withRepoWork(read(later), patient).files;
    expect(edited.map((f) => [f.added, f.before, f.after])).toEqual([[['c'], 'a\n', 'c\n']]);
  });

  it('adds up two commits of one file, without the line the second took out again', () => {
    const dir = repo();
    write(dir, 'f.txt', 'a\n');
    save(dir, -50, 'base');
    write(dir, 'f.txt', 'a\nkept\nshort-lived\n');
    const first = save(dir, 10, 'first');
    write(dir, 'f.txt', 'a\nkept\nlast\n');
    const second = save(dir, 20, 'second');
    const [added, after] = [['kept', 'last'], 'a\nkept\nlast\n'];
    expect(commitTurn(dir, 'git commit -am x', first, second).files).toEqual([
      { path: `${dir}/f.txt`, status: 'M', added, removed: [], before: 'a\n', after },
    ]);
  });

  it('gives nothing for a file that one commit adds and the next deletes', () => {
    const dir = repo();
    write(dir, 'base.txt', 'base\n');
    save(dir, -50, 'base');
    write(dir, 'f.txt', 'f\n');
    const first = save(dir, 10, 'add');
    git(dir, 'rm', '-q', 'f.txt');
    const second = save(dir, 20, 'delete');
    expect(commitTurn(dir, 'git commit -am x', first, second).files).toEqual([]);
  });

  it('keeps the file of a commit after a switch to another branch', () => {
    const dir = repo();
    write(dir, 'base.txt', 'base\n');
    save(dir, -50, 'base');
    git(dir, 'checkout', '-b', 'side');
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'on side');
    git(dir, 'checkout', '-');
    const work = commitTurn(dir, 'git commit -m x && git checkout -', sha);
    expect(paths(work)).toEqual([`${dir}/f.txt`]);
  });

  it('counts a commit made in the second the turn started', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'same second');
    const lines = [userLine(10.5, 'go'), commandLine(11, 'git commit -m x', dir), replyLine(100, sha)];
    expect(withRepoWork(read(lines), patient).commits).toEqual(['same second']);
  });

  it.each([20, 10])('gives the newest text of a file that two commits wrote, the second at %i s', (seconds) => {
    const dir = repo();
    write(dir, 'f.txt', 'one\n');
    const first = save(dir, 10, 'first pass');
    write(dir, 'f.txt', 'two\n');
    const second = save(dir, seconds, 'second pass');
    const work = commitTurn(dir, 'git commit -am x', first, second);
    expect(work.commits).toEqual(['first pass', 'second pass']);
    expect(work.files.map((f) => f.after)).toEqual(['two\n']);
  });

  it('leaves out a commit that an amend replaced', () => {
    const dir = repo();
    write(dir, 'base.txt', 'base\n');
    commit(dir, clock(-50), 'base');
    write(dir, 'f.txt', 'one\n');
    const wrong = save(dir, 10, 'wrong words');
    execFileSync('git', ['commit', '--amend', '-m', 'right words'], {
      cwd: dir,
      stdio: 'ignore',
      env: { ...process.env, GIT_COMMITTER_DATE: clock(20) },
    });
    const right = git(dir, 'rev-parse', '--short', 'HEAD');
    expect(commitTurn(dir, 'git commit --amend', wrong, right).commits).toEqual(['right words']);
  });

  it('keeps two files with one name apart, each with an absolute path', () => {
    const dir = repo();
    write(dir, 'src/index.ts', 'inner\n');
    write(dir, 'index.ts', 'outer\n');
    const both = save(dir, 10, 'two indexes');
    const turn = read([
      userLine(0, 'go'),
      createResult(1, `${dir}/src/index.ts`, 'inner\n'),
      commandLine(2, 'git commit -m "two indexes"', dir),
      replyLine(100, both),
    ]);
    expect(paths(withRepoWork(turn, patient))).toEqual([`${dir}/index.ts`, `${dir}/src/index.ts`]);
  });

  const gitBash = (p: string): string => p.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
  const forms: [string, (dir: string) => string][] = [
    ['git -C with a full path', (dir) => `git -C "${dir}" commit -m x`],
    ['cd with a quoted path', (dir) => `cd "${dir}" && git commit -m x`],
    ['cd with a relative path', () => `cd 'my work' && git commit -m x`],
    ['git -C with a relative path', () => `git -C "my work" commit -m x`],
    ['two cd in a row', (dir) => `cd .. && cd "${basename(dirname(dir))}/my work" && git commit -m x`],
  ];
  if (process.platform === 'win32') {
    forms.push(['cd with a Git Bash path', (dir) => `cd "${gitBash(dir)}" && git commit -m x`]);
    forms.push(['cd with backslashes', (dir) => `cd "${dir.replaceAll('/', '\\')}" ; git commit -m x`]);
  }

  it.each(forms)('finds the commit after %s', (_name, command) => {
    const dir = repo('my work');
    write(dir, 'f.txt', 'f\n');
    const found = save(dir, 10, 'found it');
    expect(commitTurn(dirname(dir), command(dir), found).commits).toEqual(['found it']);
  });

  it('stops calling git when its time for all calls is spent', () => {
    const [one, two] = [repo('one'), repo('two')];
    const shas = [one, two].map((dir) => {
      write(dir, 'f.txt', 'f\n');
      return save(dir, 10, basename(dir));
    });
    const turn = read([
      userLine(0, 'go'),
      commandLine(1, 'git commit -m one', one),
      commandLine(2, 'git commit -m two', two),
      replyLine(100, shas.join(' ')),
    ]);
    let calls = 0;
    const slow: typeof processGit = {
      run(args, call) {
        calls += 1;
        const done = processGit.run(args, call);
        vi.advanceTimersByTime(6_000);
        return done;
      },
    };
    expect(withRepoWork(turn, slow).commits).toEqual(['one']);
    expect(calls).toBe(1);
  });

  it('keeps the edits when there is no git', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'unread');
    const turn = read([
      userLine(0, 'go'),
      createResult(1, '/r/new.ts', 'n\n'),
      commandLine(2, 'git commit -m x', dir),
      replyLine(3, 'x'),
      replyLine(100, sha),
    ]);
    const none = { run: () => ({ ok: false, status: null, error: new Error('spawnSync git ENOENT') }) as const };
    expect(withRepoWork(turn, none)).toEqual(turn.work);
  });

  it('finds a commit whose sha follows an escaped newline in the raw line', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'after a newline');
    expect(commitTurn(dir, 'git commit -m x', `\n${sha}`).commits).toEqual(['after a newline']);
  });

  it('finds a commit on a branch that was deleted afterwards', () => {
    const dir = repo();
    write(dir, 'base.txt', 'base\n');
    save(dir, -50, 'base');
    git(dir, 'checkout', '-b', 'side');
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'on a side branch');
    git(dir, 'checkout', '-');
    git(dir, 'branch', '-D', 'side');
    expect(commitTurn(dir, 'git commit -m x', sha).commits).toEqual(['on a side branch']);
  });

  it('finds the commit when the text also holds ids that are not commits', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const sha = save(dir, 10, 'the commit');
    const others = [git(dir, 'rev-parse', 'HEAD^{tree}'), git(dir, 'rev-parse', 'HEAD:f.txt'), 'deadbeefdead'];
    expect(commitTurn(dir, 'git commit -m x', ...others, sha).commits).toEqual(['the commit']);
  });

  it('does not take a commit that the text names only by its subject', () => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    save(dir, 10, 'only a subject');
    expect(commitTurn(dir, 'git commit -q -m "only a subject"', 'only a subject').commits).toEqual([]);
  });

  it('counts the worktrees of one repo once, with no git call for a folder', () => {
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
    const counted: typeof processGit = {
      run(args, call) {
        calls.push(args.find((word) => !word.startsWith('-') && !word.includes('=')));
        return patient.run(args, call);
      },
    };
    expect(withRepoWork(turn, counted).commits).toEqual(['one repo']);
    expect(calls).toEqual(['log']);
  });

  it('reads each repo with one git log, and applies the commits of all repos oldest first', () => {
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
    const counted: typeof processGit = {
      run(args, call) {
        if (args.includes('log')) logs += 1;
        // A `log.showSignature` setting of the user must not reach the output.
        expect(args).toContain('--no-show-signature');
        return patient.run(args, call);
      },
    };
    expect(withRepoWork(turn, counted).commits).toEqual(['first', 'middle', 'last']);
    expect(logs).toBe(2);
  });

  it('does not cut a commit at a file line that looks like a header', () => {
    const dir = repo();
    // git calls a file binary only for a NUL near its start.
    const text = `${'x'.repeat(9000)}\na\0${'0'.repeat(40)}\0b\n`;
    write(dir, 'f.txt', text);
    const sha = save(dir, 10, 'with NUL');
    expect(commitTurn(dir, 'git commit -m x', sha).files.map((f) => f.after)).toEqual([text]);
  });

  it.each([
    [40, ['long names']],
    [16, []],
  ])('looks up a name of %i hex characters only if git prints that length', (length, commits) => {
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    save(dir, 10, 'long names');
    const name = git(dir, 'rev-parse', 'HEAD').slice(0, length);
    expect(commitTurn(dir, 'git commit -m x', name).commits).toEqual(commits);
  });
});

/** Writes a file and gives it the modified time `seconds` on the transcript's clock. */
function touch(dir: string, name: string, text: string | Buffer, seconds = 10): void {
  write(dir, name, text);
  utimesSync(join(dir, name), new Date(clock(seconds)), new Date(clock(seconds)));
}

/** Watches the reader's lookups until the call of the result, which gives the paths looked up. */
function watchLookups(): () => string[] {
  const spies = [vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'existsSync')];
  // The reader imports `node:fs` by name; this points those names at the spies.
  syncBuiltinESMExports();
  return () => {
    const seen = spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
    spies.forEach((spy) => spy.mockRestore());
    syncBuiltinESMExports();
    return seen;
  };
}

describe('the files only the shell wrote', () => {
  /** A turn that ran `command` in `cwd`, then the `more` lines. */
  const shellTurn = (cwd: string, command: string, ...more: Parameters<typeof writeTranscript>[1]): Turn =>
    read([userLine(0, 'go'), commandLine(1, command, cwd), ...more, replyLine(100, 'done')]);
  const filesOf = (turn: Turn): TurnWork['files'] => withRepoWork(turn, patient).files;

  /** A repo with `f.txt` committed before the turn. */
  function based(text: string): string {
    const dir = repo();
    write(dir, 'f.txt', text);
    commit(dir, clock(-50), 'base');
    return dir;
  }

  it('misses a staged shell write before the first commit', () => {
    const dir = repo();
    touch(dir, 'first.txt', 'new\n');
    git(dir, 'add', 'first.txt');
    expect(filesOf(shellTurn(dir, 'git add first.txt'))).toEqual([]);
  });

  it('gives a new file that a heredoc wrote', () => {
    const dir = repo();
    touch(dir, 'src/a.py', 'x = 1\r\n');
    expect(filesOf(shellTurn(dir, "cat > src/a.py <<'EOF'\nx = 1\nEOF"))).toEqual([
      { path: `${dir}/src/a.py`, status: 'A', added: ['x = 1'], removed: [], before: null, after: 'x = 1\r\n' },
    ]);
  });

  it('gives a tracked file that the shell changed, against the last commit', () => {
    const dir = based('one\ntwo\n');
    touch(dir, 'f.txt', 'one\n2\n');
    expect(filesOf(shellTurn(dir, 'sed -i s/two/2/ f.txt'))).toEqual([
      { path: `${dir}/f.txt`, status: 'M', added: ['2'], removed: ['two'], before: 'one\ntwo\n', after: 'one\n2\n' },
    ]);
  });

  it.each([
    ['not for a file that the diff shows', 'sed -i s/two/2/ f.txt', []],
    ['only for the new file beside a changed one', 'sed -i s/two/2/ f.txt; cat new.txt', [['new.txt']]],
  ])('asks git for untracked files %s', (_name, command, asked) => {
    const dir = repo();
    write(dir, 'f.txt', 'one\ntwo\n');
    save(dir, -10, 'first');
    touch(dir, 'f.txt', 'one\n2\n');
    touch(dir, 'new.txt', 'n\n');
    const calls: (readonly string[])[] = [];
    const watched: typeof processGit = { run: (args, call) => (calls.push(args), patient.run(args, call)) };

    const work = withRepoWork(shellTurn(dir, command), watched);
    expect(paths(work)).toEqual([`${dir}/f.txt`, ...asked.map(([name]) => `${dir}/${name}`)]);
    const listed = calls.filter((args) => args.includes('ls-files'));
    expect(listed.map((args) => args.slice(args.indexOf('--') + 1))).toEqual(asked);
  });

  it('gives a new file that is staged', () => {
    const dir = based('base\n');
    touch(dir, 'new.txt', 'n\n');
    git(dir, 'add', 'new.txt');
    expect(filesOf(shellTurn(dir, 'git add new.txt'))).toEqual([
      { path: `${dir}/new.txt`, status: 'A', added: ['n'], removed: [], before: null, after: 'n\n' },
    ]);
  });

  it.each<[string, (dir: string) => string, (() => string)?]>([
    ['ignored by git', (dir) => (write(dir, '.gitignore', 'f.txt\n'), touch(dir, 'f.txt', 'x\n'), 'cat f.txt')],
    ['modified before the turn', (dir) => (touch(dir, 'f.txt', 'x\n', -1), 'cat f.txt')],
    ['modified after the turn', (dir) => (touch(dir, 'f.txt', 'x\n', 101), 'cat f.txt')],
    ['changed but named in no command', (dir) => (touch(dir, 'f.txt', 'x\n'), 'cat other.txt')],
    ['binary', (dir) => (touch(dir, 'f.bin', 'a\0b'), 'cat f.bin')],
    ['too long', (dir) => (touch(dir, 'f.txt', 'x'.repeat(400_001)), 'cat f.txt')],
    ['outside a repo', (dir) => (touch(dir, 'f.txt', 'x\n'), 'cat f.txt'), folder],
  ])('does not take a file %s', (_name, arrange, make = repo) => {
    const dir = make();
    expect(filesOf(shellTurn(dir, arrange(dir)))).toEqual([]);
  });

  it('leaves the index of a repo as it was', () => {
    const dir = based('base\n');
    touch(dir, 'f.txt', 'base\n');
    const index = (): string => fs.readFileSync(`${dir}/.git/index`, 'base64');
    const before = index();
    filesOf(shellTurn(dir, 'cat f.txt'));
    expect(index()).toBe(before);
  });

  it('warns once when git used up the time of the check', () => {
    const dir = repo();
    touch(dir, 'f.txt', 'x\n');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const run = vi.fn(() => (vi.advanceTimersByTime(6_000), { ok: false, status: null, error: new Error() } as const));
    withRepoWork(shellTurn(dir, 'git commit -m x && cat f.txt', replyLine(50, 'abcdef1')), { run });
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('were not read')]]);
    warn.mockRestore();
  });

  it('keeps the version of a file tool that wrote at or after the shell', () => {
    const dir = repo();
    touch(dir, 'f.txt', 'tool\n', 20);
    const turn = shellTurn(dir, 'cat f.txt', editResult(20, `${dir}/f.txt`, 'shell\n', 'shell', 'tool'));
    expect(filesOf(turn)).toEqual([
      { path: `${dir}/f.txt`, status: 'M', added: ['tool'], removed: ['shell'], before: 'shell\n', after: 'tool\n' },
    ]);
  });

  it('drops a file tool edit from before the shell write', () => {
    const dir = based('a\n');
    touch(dir, 'f.txt', 'c\n');
    const turn = shellTurn(dir, 'echo c > f.txt', editResult(5, `${dir}/f.txt`, 'a\n', 'a', 'b'));
    expect(filesOf(turn)).toEqual([
      { path: `${dir}/f.txt`, status: 'M', added: ['c'], removed: ['a'], before: 'a\n', after: 'c\n' },
    ]);
  });

  it('stacks a shell write on a commit of the turn', () => {
    const dir = based('a\n');
    write(dir, 'f.txt', 'b\n');
    const sha = save(dir, 10, 'change f');
    touch(dir, 'f.txt', 'b\nc\n', 20);
    const turn = shellTurn(dir, 'git commit -am x && echo c >> f.txt', replyLine(30, sha));
    expect(filesOf(turn).map((f) => [f.added, f.before, f.after])).toEqual([[['b', 'c'], 'a\n', 'b\nc\n']]);
  });

  type Form = [string, string, (other: string, dir: string) => string];
  const named: Form[] = [
    ['an absolute path in a second repo', 'f.txt', (other) => `cat ${other}/f.txt`],
    ['a name with square brackets', '[slug].tsx', (other) => `cat ${other}/[slug].tsx`],
    ['a quoted path with a space', 'my file.txt', (other) => `cat "${other}/my file.txt"`],
    ['a quoted path with brackets', 'app/(main)/page.tsx', (other) => `cat '${other}/app/(main)/page.tsx'`],
    ['a relative path after cd', 'sub/f.txt', (other) => `cd "${other}/sub" && cat f.txt`],
    ['a redirect to a name with no dot', 'Makefile', (other) => `cd "${other}" && echo x >Makefile`],
    ['an option value', 'f.txt', (other) => `tool --out=${other}/f.txt`],
  ];
  if (process.platform === 'win32') {
    const gitBash = (p: string): string => p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
    named.push(['a Git Bash path', 'f.txt', (other) => `cat ${gitBash(other)}/f.txt`]);
  }

  it.each(named)('finds a file named by %s', (_name, file, command) => {
    const dir = repo('one');
    const other = repo('two');
    touch(other, file, 'x\n');
    expect(filesOf(shellTurn(dir, command(other, dir))).map((f) => f.path)).toEqual([`${other}/${file}`]);
  });

  it.each([
    ['a word with two slashes', '/', 'cat //hippo.invalid/s/a.txt'],
    ['a word with two backslashes', '/', 'cat \\\\hippo.invalid\\s\\a.txt'],
    ['a word with mixed slashes', '/', 'cat "/\\hippo.invalid/a.txt" \\/hippo.invalid/b.txt'],
    ['a cd to a share', '/', 'cd //hippo.invalid/s && git commit -m x'],
    ['a folder on a share', '//hippo.invalid/s', 'cat a.txt'],
  ])('never looks up %s', (_name, cwd, command) => {
    const turn = shellTurn(cwd === '/' ? repo() : cwd, `${command}; cat near.txt`);
    const lookups = watchLookups();
    filesOf(turn);
    const seen = lookups();
    expect(seen.filter((p) => p.includes('invalid'))).toEqual([]);
    if (cwd === '/') expect(seen.filter((p) => p.endsWith('near.txt'))).not.toEqual([]);
  });

  const junk = Array.from({ length: 5_000 }, (_, i) => `n${i}.x`).join(' ');

  it.each([
    ['the newer command', ['cat f.txt', `ls ${junk}`], 0],
    ['the older command', [`ls ${junk}`, 'cat f.txt'], 1],
  ])('spends its 5,000 lookups on the newest command first: junk in %s', (_name, commands, found) => {
    const dir = repo();
    touch(dir, 'f.txt', 'x\n');
    const lines = commands.map((c, i) => commandLine(i + 1, c, dir));
    expect(filesOf(read([userLine(0, 'go'), ...lines, replyLine(100, 'ok')]))).toHaveLength(found);
  });

  it('does not look up a word over 300 characters', () => {
    const dir = repo();
    const turn = shellTurn(dir, `cat ${'x'.repeat(297)}.txt ${'y'.repeat(296)}.txt`);
    const lookups = watchLookups();
    filesOf(turn);
    const long = lookups()
      .map((p) => basename(p))
      .filter((n) => n.length > 200);
    expect(long.map((n) => n[0])).toEqual(['y']);
  });

  it('reads at most 4 repos and 60 files of each', () => {
    const tops = [1, 2, 3, 4, 5].map((i) => repo(`r${i}`));
    const many = Array.from({ length: 61 }, (_, i) => `f${i}.txt`);
    many.forEach((name) => touch(tops[0], name, 'x\n'));
    tops.slice(1).forEach((top) => touch(top, 'g.txt', 'x\n'));
    const words = [...many.map((n) => `${tops[0]}/${n}`), ...tops.slice(1).map((t) => `${t}/g.txt`)];
    expect(filesOf(shellTurn(tops[0], `cat ${words.join(' ')}`))).toHaveLength(63);
  });

  it.each([
    ['no command', []],
    ['commands that name no changed file', [commandLine(1, 'ls -la src/none.txt', '/')]],
  ])('calls no git for %s', (_name, lines) => {
    const turn = read([userLine(0, 'go'), createResult(1, '/r/new.ts', 'n\n'), ...lines, replyLine(100, 'ok')]);
    let calls = 0;
    const counted: typeof processGit = {
      run(args, call) {
        calls += 1;
        return patient.run(args, call);
      },
    };
    expect(withRepoWork(turn, counted)).toEqual(turn.work);
    expect(calls).toBe(0);
  });
});

describe('a file that a file tool wrote and the disk then changed', () => {
  const filesOf = (...lines: Parameters<typeof writeTranscript>[1]): TurnWork['files'] =>
    withRepoWork(read([userLine(0, 'go'), ...lines, replyLine(100, 'done')]), patient).files;

  /** A repo, or a plain folder, with `f.txt` as it was before the turn. */
  function held(inRepo: boolean): string {
    const dir = inRepo ? repo() : folder();
    write(dir, 'f.txt', 'a\n');
    if (inRepo) commit(dir, clock(-50), 'base');
    return dir;
  }

  const sed = (dir: string): string => (touch(dir, 'f.txt', 'a\n'), 'sed -i s/b/a/ f.txt');
  const checkout = (dir: string): string => {
    write(dir, 'f.txt', 'b\n');
    git(dir, 'checkout', '--', 'f.txt');
    utimesSync(join(dir, 'f.txt'), new Date(clock(10)), new Date(clock(10)));
    return 'git checkout -- f.txt';
  };
  const ignored = (dir: string): string => (write(dir, '.gitignore', 'f.txt\n'), sed(dir));

  it.each<[string, boolean, string | null, (dir: string) => string]>([
    ['sed wrote it back', true, 'a\n', sed],
    ['git checkout wrote it back', true, 'a\n', checkout],
    ['sed wrote it back outside a repo', false, 'a\n', sed],
    ['sed wrote back an ignored file', true, 'a\n', ignored],
    ['sed wrote back a big file', true, null, sed],
  ])('gives nothing when %s', (_name, inRepo, before, arrange) => {
    const dir = held(inRepo);
    const edit = editResult(5, `${dir}/f.txt`, before, 'a', 'b');
    expect(filesOf(edit, commandLine(9, arrange(dir), dir))).toEqual([]);
  });

  it('gives nothing when a file with CRLF went back and its old text holds CRLF', () => {
    const dir = held(false);
    touch(dir, 'f.txt', 'a\r\n');
    expect(filesOf(editResult(5, `${dir}/f.txt`, 'a\r\n', 'a', 'b'))).toEqual([]);
  });

  it('gives the change of the tool and that of the shell', () => {
    const dir = held(false);
    touch(dir, 'f.txt', 'b\nx\n');
    const [path, added] = [`${dir}/f.txt`, ['b', 'x']];
    expect(filesOf(editResult(5, path, 'a\n', 'a', 'b'))).toEqual([
      { path, status: 'M', added, removed: ['a'], before: 'a\n', after: 'b\nx\n' },
    ]);
  });

  it.each([
    ['differs only by CRLF', 'b\r\n', 10],
    ['was modified after the turn', 'z\n', 101],
  ])('keeps the lines of the tool when the disk text %s', (_name, text, seconds) => {
    const dir = held(false);
    touch(dir, 'f.txt', text, seconds);
    const path = `${dir}/f.txt`;
    expect(filesOf(editResult(5, path, 'a\n', 'a', 'b'))).toEqual([
      { path, status: 'M', added: ['b'], removed: ['a'], before: 'a\n', after: 'b\n' },
    ]);
  });

  it('never looks up an edited file on a share', () => {
    const turn = read([userLine(0, 'go'), createResult(5, '//hippo.invalid/s/a.txt', 'n\n')]);
    const lookups = watchLookups();
    expect(withRepoWork(turn, patient).files).toHaveLength(1);
    expect(lookups().filter((p) => p.includes('invalid'))).toEqual([]);
  });

  it.each([
    ['gives nothing for', 'just now', 200, 0],
    ['keeps', 'long ago', 3_600, 1],
  ])('%s a file that is gone when the turn ended %s', (_verb, _when, now, count) => {
    const dir = held(false);
    vi.setSystemTime(clock(now));
    expect(filesOf(createResult(5, `${dir}/gone.txt`, 'n\n'))).toHaveLength(count);
  });
});

describe('a long file that a file tool edited', () => {
  // Claude Code records no old text for a file over about 10,000 characters.
  const edited = (file: string) => editResult(5, file, null, 'x = 1', "print('x')");
  const after = (file: string): string | null | undefined =>
    withRepoWork(read([userLine(0, 'go'), edited(file), replyLine(100, 'done')]), patient).files[0]?.after;

  /** `size` characters with a break as the first and as the last line. */
  const long = (size: number): string => {
    const line = "print('x')\n";
    return `${line}${'#'.repeat(size - 2 * line.length - 1)}\n${line}`;
  };

  it.each([9_999, 10_000, 10_001, 50_000, 400_000])('gives the whole text of %i characters from the disk', (size) => {
    const dir = folder();
    touch(dir, 'f.py', long(size));
    expect(long(size)).toHaveLength(size);
    expect(after(`${dir}/f.py`)).toBe(long(size));
  });

  it.each<[string, (dir: string) => void]>([
    ['over the limit', (dir) => touch(dir, 'f.py', long(400_001))],
    ['binary', (dir) => touch(dir, 'f.py', `\0${long(20_000)}`)],
    ['changed after the turn', (dir) => touch(dir, 'f.py', long(20_000), 101)],
    [
      'a folder',
      (dir) => (touch(dir, 'f.py/g', 'x'), utimesSync(`${dir}/f.py`, new Date(clock(1)), new Date(clock(1)))),
    ],
  ])('gives no text and no error for a file that is %s', (_name, arrange) => {
    const dir = folder();
    arrange(dir);
    expect(after(`${dir}/f.py`)).toBeNull();
  });

  it('gives no text and no error for a file that is not there', () => {
    expect(after(`${folder()}/f.py`) ?? null).toBeNull();
  });
});
