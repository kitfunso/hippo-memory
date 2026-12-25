import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnWork } from '../../src/base/guards/turn-work.js';
import { processGit } from '../../src/infra/git-runner.js';
import { readTurn, withCommits, type Turn } from '../../src/surface/capture/turn-reader.js';
import { commit, initGitRepo } from '../_helpers/churn-git-repo.js';
import {
  clock,
  commandLine,
  createResult,
  editResult,
  replyLine,
  userLine,
  writeTranscript,
} from '../_helpers/guard-transcript.js';
import { removeDir } from '../_helpers/remove-dir.js';

const made: string[] = [];
afterAll(() => made.splice(0).forEach(removeDir));
// One git call on a loaded machine can pass the reader's budget on its own.
const patient: typeof processGit = { run: (args, call) => processGit.run(args, { ...call, timeoutMs: 30_000 }) };
// The reader's git budget must not depend on how busy the test machine is.
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));

const slashed = (p: string): string => p.replaceAll('\\', '/');

function folder(): string {
  const dir = slashed(realpathSync.native(mkdtempSync(join(tmpdir(), 'hippo-turn-'))));
  made.push(dir);
  return dir;
}

function repo(name = 'work'): string {
  const dir = `${folder()}/${name}`;
  mkdirSync(dir);
  initGitRepo(dir);
  return dir;
}

function write(dir: string, name: string, text: string | Buffer): void {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
}

function read(lines: Parameters<typeof writeTranscript>[1]): Turn {
  const turn = readTurn(writeTranscript(join(folder(), 't.jsonl'), lines));
  if (!turn) throw new Error('no turn');
  return turn;
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** Commits all of `dir` at `seconds` and gives the short sha, as `git commit` prints it. */
function save(dir: string, seconds: number, message: string): string {
  commit(dir, clock(seconds), message);
  return git(dir, 'rev-parse', '--short', 'HEAD');
}

/** A turn that ran `command` in `cwd` and then showed `words` in its reply. */
function commitTurn(cwd: string, command: string, ...words: string[]): TurnWork {
  const turn = read([
    userLine(0, 'commit it'),
    commandLine(1, command, cwd),
    replyLine(100, `Committed ${words.join(' and ')}.`),
  ]);
  return withCommits(turn, patient);
}

const paths = (work: TurnWork): string[] => work.files.map((f) => f.path).sort();

describe('the start of a turn', () => {
  it.each([
    ['a tool result', [{ type: 'tool_result', content: 'ok' }], {}],
    ['a meta line', 'injected', { isMeta: true }],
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

  it('moves for a task notice', () => {
    const notice = userLine(2, '<task-notification>done</task-notification>', { promptSource: 'system' });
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
      { path: '/r/new.ts', status: 'A', added: ['n', ''], removed: [], before: null, after: 'n\n' },
      { path: '/r/one.ts', status: 'M', added: ['b'], removed: ['a'], before: 'a\n', after: 'b\n' },
      { path: '/r/two.ts', status: 'M', added: ['b', 'c'], removed: ['a', 'b'], before: 'a\n', after: 'c\n' },
    ]);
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
    const committed = withCommits(read(lines), patient).files;
    expect(committed.map((f) => [f.added, f.before, f.after])).toEqual([[['b'], 'a\n', 'b\n']]);
    const later = [...lines, editResult(101, `${dir}/f.txt`, 'b\n', 'b', 'c'), replyLine(102, 'ok')];
    const edited = withCommits(read(later), patient).files;
    expect(edited.map((f) => [f.added, f.before, f.after])).toEqual([[['b', 'c'], 'a\n', 'c\n']]);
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
    expect(paths(withCommits(turn, patient))).toEqual([`${dir}/index.ts`, `${dir}/src/index.ts`]);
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
    const dir = repo();
    write(dir, 'f.txt', 'f\n');
    const late = save(dir, 10, 'too late');
    const turn = read([userLine(0, 'go'), commandLine(1, 'git commit -m "too late"', dir), replyLine(100, late)]);
    let calls = 0;
    const slow: typeof processGit = {
      run(args, call) {
        calls += 1;
        const done = processGit.run(args, call);
        vi.advanceTimersByTime(6_000);
        return done;
      },
    };
    expect(withCommits(turn, slow)).toEqual(turn.work);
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
    expect(withCommits(turn, none)).toEqual(turn.work);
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
        calls.push(args[0]);
        return patient.run(args, call);
      },
    };
    expect(withCommits(turn, counted).commits).toEqual(['one repo']);
    expect(calls).toEqual(['log', '-c']);
  });

  it('reads each repo with one git show, and applies the commits of all repos oldest first', () => {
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
    let shows = 0;
    const counted: typeof processGit = {
      run(args, call) {
        if (args.includes('show')) shows += 1;
        return patient.run(args, call);
      },
    };
    expect(withCommits(turn, counted).commits).toEqual(['first', 'middle', 'last']);
    expect(shows).toBe(2);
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
