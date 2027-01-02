/** `hippo learn --git` saves what a failed check of the user's own branch said, once. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { takeFileLock } from '../../src/host/file-lock.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import {
  exitCodeOf,
  logIsGone,
  parseReadRuns,
  parseRunList,
  plainCheckLog,
  remoteRepos,
} from '../../src/domain/learn/failed-checks.js';
import type { JsonObject } from '../../src/base/util/json.js';

const SHA = 'a'.repeat(40);
const row = (over: JsonObject): JsonObject => ({
  id: 7,
  sha: SHA,
  workflow: 'ci',
  event: 'push',
  updatedAt: '2027-01-02T10:00:00Z',
  repo: 'alder/shop',
  from: 'alder/shop',
  ...over,
});
const SINCE = Date.parse('2027-01-01T00:00:00Z');
const list = (...rows: JsonObject[]): ReturnType<typeof parseRunList> => parseRunList(JSON.stringify(rows), SINCE);

describe('the run list gh prints', () => {
  it('keeps a failed run of the branch', () => {
    expect(list(row({}))).toEqual([{ id: 7, sha: SHA, workflow: 'ci', fork: null }]);
    expect(list(row({ from: 'Erin/Shop' }), row({ from: null }))?.map((r) => r.fork)).toEqual(['erin/shop', '']);
  });

  it.each([
    ['an event that runs on a stranger\u2019s input', { event: 'pull_request_target' }],
    ['a comment event', { event: 'issue_comment' }],
    ['a run older than the window', { updatedAt: '2026-12-01T00:00:00Z' }],
    ['a time that is no time', { updatedAt: 'soon' }],
    ['an id that is no whole number', { id: '7; rm' }],
    ['a commit that is no sha', { sha: '--all' }],
  ])('drops %s', (_why, over) => {
    expect(list(row(over))).toEqual([]);
  });

  it('puts the workflow name on one short line with no address or key', () => {
    const name = `deploy\nfor bob@alder.dev token=ghp_${'A'.repeat(36)} ${'x'.repeat(200)}`;
    const [run] = list(row({ workflow: name })) ?? [];
    expect(run?.workflow).toMatch(/^deploy for \[email\] /);
    expect(run?.workflow).not.toContain('ghp_');
    expect(run?.workflow.length).toBeLessThanOrEqual(100);
    expect(list(row({ workflow: '' }))?.[0]?.workflow).toBe('check');
    expect(list(row({ workflow: 'ci\u0000\u001b[1mmain' }))?.[0]?.workflow).toBe('ci main');
  });

  it.each(['not json', '{"message":"Bad credentials"}', ''])('reads %j as no list', (text) => {
    expect(parseRunList(text, SINCE)).toBeNull();
  });

  it('knows the repositories of your remotes in each form of address', () => {
    const urls = [
      'https://github.com/Alder/shop.git',
      'git@github.com:erin/shop',
      'ssh://git@github.com:22/cedar/a.b/',
    ];
    const text = urls.map((url, i) => `r${i}\t${url} (fetch)\nr${i}\t${url} (push)`).join('\n');
    expect([...remoteRepos(text)]).toEqual(['alder/shop', 'erin/shop', 'cedar/a.b']);
    expect(remoteRepos('')).toEqual(new Set());
  });
});

const at = (job: string, text: string): string => `${job}\tRun tests\t2027-01-02T10:00:00.1234567Z ${text}`;
const untimed = (job: string, text: string): string => `${job}\tRun tests\t${text}`;

describe('the log gh prints', () => {
  it('takes away job, step, time and marks, and what follows the last error of each job', () => {
    const raw = [
      `test\tRun tests\t\uFEFF2027-01-02T10:00:00.1234567Z ##[group]Run npm test`,
      at('test', '##[endgroup]'),
      at('test', ''),
      at('test', '##[error]AssertionError: pence must be whole'),
      untimed('test', 'expected 10.5 to be 11'),
      at('test', '##[error]Process completed with exit code 2.'),
      untimed('test', 'second line of that error'),
      at('test', 'Post job cleanup.'),
      at('lint', 'lint says no'),
      at('lint', '##[error]Process completed with exit code 1.'),
      at('lint', 'Cleaning up orphan processes'),
    ].join('\n');
    expect(plainCheckLog(raw)).toBe(
      [
        'Run npm test',
        'AssertionError: pence must be whole',
        'expected 10.5 to be 11',
        'Process completed with exit code 2.',
        'second line of that error',
        'lint says no',
        'Process completed with exit code 1.',
      ].join('\n'),
    );
    expect(exitCodeOf(plainCheckLog(raw))).toBe(1);
    expect(exitCodeOf('no such line')).toBe(1);
    expect(exitCodeOf('Process completed with exit code 2.')).toBe(2);
  });

  it('takes the prefixes off a line that holds a line separator', () => {
    expect(plainCheckLog(at('test', 'one\u2028two'))).toBe('one\u2028two');
  });

  it('keeps a job that has no error mark whole', () => {
    expect(plainCheckLog([at('test', 'one'), at('test', 'two')].join('\n'))).toBe('one\ntwo');
  });

  it.each([
    ['a key', `key sk-ant-api03-${'b'.repeat(40)}`, 'b'.repeat(20)],
    ['an address', 'sent to carol@birch.dev today', 'carol@'],
    ['an address with a colour code in it', 'by dan\u001b[31m@cedar.dev', 'dan'],
    ['a key behind a lone carriage return', `done\rghp_${'c'.repeat(36)}`, 'c'.repeat(20)],
    ['a key behind a zero byte', `done\u0000ghp_${'d'.repeat(36)}`, 'd'.repeat(20)],
    ['a URL password', 'dial postgres://app:hunter2!Xy9zQ@db.example.com/x', 'Xy9zQ'],
    ['a key after a flag', 'deploy --token Zk29fKq81LmZ77aa now', 'Zk29fKq81LmZ77aa'],
    ['all of a JWT', `token=eyJ${'a1'.repeat(8)}.eyJ${'b2'.repeat(8)}.${'c3'.repeat(8)}`, 'b2b2'],
    ['the start of that password', 'dial postgres://app:hunter2!Xy9zQ@db.example.com/x', 'hunter2'],
  ])('masks %s', (_what, line, secret) => {
    const plain = plainCheckLog(at('test', line));
    expect(plain).not.toContain(secret);
    expect(plain).not.toContain('\u001b');
  });
});

describe('what is remembered about runs', () => {
  it('reads its own file and refuses anything else', () => {
    expect(parseReadRuns('{"runs":[{"id":1},{"id":2,"saved":"x ci"}]}')).toEqual([{ id: 1 }, { id: 2, saved: 'x ci' }]);
    for (const bad of ['', 'no', '[]', '{"runs":{}}', '{"runs":[{"id":"1"}]}']) {
      expect(parseReadRuns(bad), bad).toBeNull();
    }
  });

  it.each([
    ['failed to get run log: log not found', true],
    ['HTTP 410: Server Error', true],
    ['too large', true],
    ['HTTP 502: Bad Gateway', false],
    ['spawnSync gh ETIMEDOUT', false],
  ])('says whether %j can ever give the log', (error, gone) => {
    expect(logIsGone(error)).toBe(gone);
  });
});

/** A `gh` that answers from state.json beside it and writes down each call it got. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(__dirname + '/state.json'));
const args = process.argv.slice(2);
const call = { args, prompt: process.env.GH_PROMPT_DISABLED, stdin: fs.readFileSync(0, 'utf8') };
fs.appendFileSync(__dirname + '/calls.jsonl', JSON.stringify(call) + '\\n');
const fail = (text, code) => { process.stderr.write(text + '\\n'); process.exit(code); };
if (state.mode === 'signed-out') fail('To get started with GitHub CLI, please run:  gh auth login', 4);
else if (state.mode === 'not-json') process.stdout.write('<html>');
else if (state.mode === 'huge' && args[1] === 'view') process.stdout.write('x'.repeat(33 * 1024 * 1024));
else if (state.mode === 'hang' || (state.mode === 'hang-view' && args[1] === 'view')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else if (args[0] === 'api') {
  if (state.mode === 'hang-view') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);
  const asked = new URLSearchParams(args[1].split('?')[1]);
  const kept = state.runs.filter((r) => r.conclusion === asked.get('status') && r.headBranch === asked.get('branch'));
  const shown = ({ databaseId, headSha, workflowName, event, updatedAt, from }) =>
    ({ id: databaseId, sha: headSha, workflow: workflowName, event, updatedAt, repo: 'alder/shop', from });
  process.stdout.write(JSON.stringify(kept.map(shown)));
} else {
  const log = state.logs[args[2]];
  if (log === undefined) fail('failed to get run log: log not found', 1);
  else if (log.error) fail(log.error, 1);
  else process.stdout.write(log);
}
`;

const CAUSE = 'AssertionError: amounts must be whole pence';
const checkLog = (line: string): string =>
  [
    at('test', '##[group]Run npm test'),
    at('test', '##[endgroup]'),
    at('test', `##[error]${line}`),
    at('test', '##[error]Process completed with exit code 1.'),
  ].join('\n');

interface FakeRun {
  databaseId: number;
  headSha: string;
  headBranch?: string;
  workflowName?: string;
  event?: string;
  conclusion?: string;
  updatedAt?: string;
  /** The repository its commit came from. */
  from?: string;
}

interface Project {
  readonly base: string;
  readonly repo: string;
  readonly store: string;
  readonly head: string;
  git(...args: string[]): string;
  commit(name: string): string;
  gh(runs: readonly FakeRun[], logs?: Record<number, string | { error: string }>, mode?: string): void;
  calls(): { args: string[]; prompt?: string; stdin: string }[];
  learn(
    args?: readonly string[],
    opts?: { cwd?: string; noGh?: boolean; debug?: boolean },
  ): ReturnType<typeof hippoRun>;
  notes(root?: string): string[];
  switchOn(on: boolean, root?: string): void;
}

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const onPath = (name: string): string =>
  (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => path.join(dir, name))
    .find((file) => fs.existsSync(file)) ?? name;

/** A git repo on branch `feat/pence` with its own store, home and a PATH that holds no real `gh`. */
function project(): Project {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-checks-')));
  made.push(base);
  const folder = (name: string): string => {
    fs.mkdirSync(path.join(base, name));
    return path.join(base, name);
  };
  const repo = folder('repo');
  const home = folder('home');
  const tools = folder('tools');
  const ghDir = folder('gh');
  fs.symlinkSync(process.execPath, path.join(tools, 'node'));
  fs.symlinkSync(onPath('git'), path.join(tools, 'git'));
  fs.writeFileSync(path.join(ghDir, 'gh'), FAKE_GH, { mode: 0o755 });
  const env = (noGh = false): NodeJS.ProcessEnv => ({
    HOME: home,
    PATH: noGh ? tools : `${ghDir}${path.delimiter}${tools}`,
    HIPPO_SKIP_SCHEDULE: '1',
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  });
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Alder', '-c', 'user.email=alder@example.com', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
  const commit = (name: string): string => {
    fs.writeFileSync(path.join(repo, name), name);
    git('add', name);
    git('commit', '-qm', `add ${name}`);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'feat/pence');
  const head = commit('price.ts');
  const store = path.join(repo, '.hippo');
  const switchOn = (on: boolean, root = store): void =>
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ failedChecks: { enabled: on } }));
  const init = hippoRun(['init', '--no-hooks', '--no-schedule', '--no-learn'], { cwd: repo, env: env() });
  expect(init.status, init.stderr).toBe(0);
  switchOn(true);
  return {
    base,
    repo,
    store,
    head,
    git,
    commit,
    gh(runs, logs = {}, mode) {
      const listed = runs.map((run) => ({
        headBranch: 'feat/pence',
        workflowName: 'ci',
        event: 'push',
        conclusion: 'failure',
        updatedAt: new Date().toISOString(),
        from: 'alder/shop',
        ...run,
      }));
      fs.writeFileSync(path.join(ghDir, 'state.json'), JSON.stringify({ runs: listed, logs, mode }));
    },
    calls() {
      const file = path.join(ghDir, 'calls.jsonl');
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    learn: (args = [], opts = {}) =>
      hippoRun(['learn', '--git', ...args], {
        cwd: opts.cwd ?? repo,
        env: { ...env(opts.noGh), ...(opts.debug && { HIPPO_LOG: 'debug' }) },
        timeout: 55_000,
      }),
    notes: (root = store) =>
      loadAllEntries(root, 'default')
        .map((entry) => entry.content)
        .filter((content) => content.startsWith("Command '")),
    switchOn,
  };
}

const saved = (n: number): string => `${n} failed check${n === 1 ? '' : 's'} saved`;

describe.skipIf(process.platform === 'win32')('hippo learn --git with a failed check', () => {
  /** What the command prints with the switch off: every quiet case must print the same. */
  let quiet = '';
  let quietErrors = '';
  beforeAll(() => {
    const p = project();
    p.switchOn(false);
    ({ stdout: quiet, stderr: quietErrors } = p.learn());
  });

  const oneRun = (p: Project, run: Partial<FakeRun> = {}, log = checkLog(CAUSE)): void =>
    p.gh([{ databaseId: 11, headSha: p.head, ...run }], { 11: log });

  it('saves one note for one failed run, once, also after it is forgotten', () => {
    const p = project();
    oneRun(p);
    const first = p.learn();
    expect(first.stdout).toContain(saved(1));
    expect(p.notes()).toEqual([expect.stringContaining("Command 'ci' failed (exit 1):")]);
    expect(p.notes()[0]).toContain(CAUSE);
    expect(p.notes()[0]).not.toContain('##[');
    expect(p.notes()[0]).not.toContain('Run tests');
    expect(p.calls().map((c) => c.args.slice(0, 2))).toEqual([
      ['api', 'repos/{owner}/{repo}/actions/runs?branch=feat%2Fpence&status=failure&per_page=30'],
      ['run', 'view'],
    ]);
    expect(p.calls().every((c) => c.prompt === '1' && c.stdin === '')).toBe(true);
    expect(p.learn().stdout).toBe(quiet);
    const [entry] = loadAllEntries(p.store, 'default').filter((e) => e.content.includes(CAUSE));
    expect(hippoRun(['forget', entry!.id], { cwd: p.repo }).status).toBe(0);
    expect(p.learn().stdout).toBe(quiet);
    expect(p.notes()).toEqual([]);
  });

  it.each<[string, (p: Project) => void]>([
    ['a green run', (p) => oneRun(p, { conclusion: 'success' })],
    ['a run whose commit is not in the local history', (p) => oneRun(p, { headSha: 'b'.repeat(40) })],
    [
      'a run of a commit on another branch',
      (p) => {
        p.git('checkout', '-qb', 'other');
        const other = p.commit('other.ts');
        p.git('checkout', '-q', 'feat/pence');
        oneRun(p, { headSha: other });
      },
    ],
    [
      'a pull request that a stranger opened from a commit of yours',
      (p) => {
        p.git('remote', 'add', 'origin', 'https://github.com/alder/shop.git');
        oneRun(p, { event: 'pull_request', from: 'stranger/shop' });
      },
    ],
    ['a run on an event a stranger feeds', (p) => oneRun(p, { event: 'pull_request_target' })],
    ['a run older than --days', (p) => oneRun(p, { updatedAt: '2020-01-01T00:00:00Z' })],
  ])('prints what it does today and saves nothing for %s', (_case, arrange) => {
    const p = project();
    arrange(p);
    const run = p.learn();
    expect([run.status, p.notes()]).toEqual([0, []]);
    expect(run.stdout).not.toContain('failed check');
  });

  it('reads a pull request that comes from your own fork', () => {
    const p = project();
    p.git('remote', 'add', 'origin', 'git@github.com:erin/shop.git');
    oneRun(p, { event: 'pull_request', from: 'Erin/shop' });
    expect(p.learn().stdout).toContain(saved(1));
  });

  it.each<[string, (p: Project) => ReturnType<typeof hippoRun>]>([
    ['there is no gh', (p) => p.learn([], { noGh: true })],
    [
      'gh is signed out',
      (p) => {
        p.gh([], {}, 'signed-out');
        return p.learn();
      },
    ],
    [
      'gh prints no JSON',
      (p) => {
        p.gh([], {}, 'not-json');
        return p.learn();
      },
    ],
    [
      'gh hangs on the list',
      (p) => {
        p.gh([], {}, 'hang');
        return p.learn();
      },
    ],
  ])(
    'ends like today with exit code 0 when %s',
    (_case, learn) => {
      const p = project();
      oneRun(p);
      const run = learn(p);
      expect([run.status, run.stdout, run.stderr, p.notes()]).toEqual([0, quiet, quietErrors, []]);
    },
    60_000,
  );

  it('gives every call of one repo the same 20 seconds', () => {
    const p = project();
    const second = p.commit('tax.ts');
    p.gh(
      [
        { databaseId: 11, headSha: second },
        { databaseId: 12, headSha: p.head },
      ],
      {},
      'hang-view',
    );
    const started = Date.now();
    const run = p.learn([], { debug: true });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain('the time is used up');
    // The list takes 12 of them: a fresh 20 for the view would end after 32.
    expect(Date.now() - started).toBeLessThan(28_000);
    expect(p.calls().filter((c) => c.args[1] === 'view')).toHaveLength(1);
  }, 60_000);

  it('masks a key and an address before it saves', () => {
    const p = project();
    const key = `sk-ant-api03-${'k'.repeat(40)}`;
    oneRun(p, {}, checkLog(`${CAUSE} for erin@birch.dev with ${key}`));
    p.learn();
    expect(p.notes()[0]).toContain(CAUSE);
    expect(p.notes()[0]).not.toContain('erin@');
    expect(p.notes()[0]).not.toContain(key);
  });

  it('with the switch off starts no gh and writes no file', () => {
    const p = project();
    p.switchOn(false);
    oneRun(p);
    const ignored = fs.readFileSync(path.join(p.store, '.gitignore'), 'utf8');
    expect(p.learn().stdout).toBe(quiet);
    expect([p.calls(), p.notes()]).toEqual([[], []]);
    expect(fs.readdirSync(p.store).filter((name) => name.startsWith('checks-read'))).toEqual([]);
    expect(fs.readFileSync(path.join(p.store, '.gitignore'), 'utf8')).toBe(ignored);
  });

  it('warns about a bad config value once, as before', () => {
    const p = project();
    fs.writeFileSync(path.join(p.store, 'config.json'), '{"decayBasis":"nope"}');
    expect(p.learn().stderr.match(/decayBasis/g)).toHaveLength(1);
  });

  it('keeps its own files out of git', () => {
    const p = project();
    oneRun(p);
    p.learn();
    expect(fs.existsSync(path.join(p.store, 'checks-read.json'))).toBe(true);
    p.git('add', '-A');
    expect(p.git('ls-files')).not.toContain('checks-read');
  });

  it('reads no checks for a shared store', () => {
    const p = project();
    fs.writeFileSync(
      path.join(p.store, 'config.json'),
      JSON.stringify({ sharedStore: true, failedChecks: { enabled: true } }),
    );
    oneRun(p);
    p.learn();
    expect([p.calls(), p.notes()]).toEqual([[], []]);
  });

  it('saves five in one go and the rest on the next', () => {
    const p = project();
    const runs = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ databaseId: n, headSha: p.head, workflowName: `job${n}` }));
    p.gh(runs, Object.fromEntries(runs.map((r) => [r.databaseId, checkLog(`${CAUSE} ${r.workflowName}`)])));
    expect(p.learn().stdout).toContain(saved(5));
    expect(p.learn().stdout).toContain(saved(2));
    expect(p.notes()).toHaveLength(7);
  });

  it('saves one note for one workflow on one commit', () => {
    const p = project();
    p.gh(
      [
        { databaseId: 11, headSha: p.head },
        { databaseId: 12, headSha: p.head, event: 'pull_request' },
      ],
      { 11: checkLog(CAUSE), 12: checkLog(`${CAUSE} again`) },
    );
    expect(p.learn().stdout).toContain(saved(1));
    expect(p.learn().stdout).toBe(quiet);
    expect(p.notes()).toHaveLength(1);
  });

  it('reads a run again whose log could not be fetched', () => {
    const p = project();
    p.gh([{ databaseId: 11, headSha: p.head }], { 11: { error: 'HTTP 502: Bad Gateway' } });
    expect(p.learn().stdout).toBe(quiet);
    oneRun(p);
    expect(p.learn().stdout).toContain(saved(1));
  });

  it('does not let runs whose log is gone hold back older ones', () => {
    const p = project();
    const runs = [1, 2, 3, 4, 5, 6].map((n) => ({ databaseId: n, headSha: p.head, workflowName: `job${n}` }));
    p.gh(runs, { 6: checkLog(CAUSE) });
    expect(p.learn().stdout).toBe(quiet);
    expect(p.learn().stdout).toContain(saved(1));
  });

  it('does not fetch a log again that is too large to take in', () => {
    const p = project();
    p.gh([{ databaseId: 11, headSha: p.head }], {}, 'huge');
    expect(p.learn().stdout).toBe(quiet);
    expect(p.learn().stdout).toBe(quiet);
    expect(p.calls().filter((c) => c.args[1] === 'view')).toHaveLength(1);
  });

  it('does not save a run again after its save failed', () => {
    const p = project();
    oneRun(p);
    const sql = (text: string): void => {
      const script = `new (require('node:sqlite').DatabaseSync)(process.argv[1]).exec(process.argv[2])`;
      execFileSync(process.execPath, ['-e', script, path.join(p.store, 'hippo.db'), text]);
    };
    sql("CREATE TRIGGER no_rows BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'full'); END");
    const failed = p.learn();
    expect([failed.status, p.notes()]).toEqual([0, []]);
    expect(failed.stderr).toContain('failed check 11 not saved');
    sql('DROP TRIGGER no_rows');
    expect(p.learn().stdout).toBe(quiet);
    expect(p.notes()).toEqual([]);
  });

  it('reads nothing while its own file is broken, and leaves the file', () => {
    const p = project();
    oneRun(p);
    const file = path.join(p.store, 'checks-read.json');
    fs.writeFileSync(file, '{"runs":');
    const run = p.learn();
    expect([run.status, run.stdout, p.notes()]).toEqual([0, quiet, []]);
    expect(run.stderr).toContain('checks-read.json');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"runs":');
  });

  it('reads nothing while another process reads', () => {
    const p = project();
    oneRun(p);
    const take = takeFileLock(path.join(p.store, 'checks-read.lock.db'));
    if (take.kind !== 'taken') throw new Error(take.kind);
    try {
      expect(p.learn().stdout).toBe(quiet);
      expect(p.calls().filter((c) => c.args[1] === 'view')).toEqual([]);
    } finally {
      take.lock.release();
    }
    expect(p.learn().stdout).toContain(saved(1));
  });

  it('saves one note when two commands run at once', async () => {
    const p = project();
    oneRun(p);
    const once = (): Promise<void> =>
      new Promise((resolve) => {
        const env = {
          HOME: path.join(p.base, 'home'),
          PATH: [path.join(p.base, 'gh'), path.join(p.base, 'tools')].join(path.delimiter),
        };
        spawn(path.join(p.base, 'tools', 'node'), [HIPPO_BIN, 'learn', '--git'], {
          cwd: p.repo,
          env,
          stdio: 'ignore',
        }).on('close', () => resolve());
      });
    await Promise.all([once(), once()]);
    expect(p.notes()).toHaveLength(1);
  });

  it('leaves a --repos note in a project store under the name its other notes carry', () => {
    const p = project();
    const other = path.join(p.base, 'cedar');
    fs.mkdirSync(other);
    const inOther = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=Alder', '-c', 'user.email=alder@example.com', ...args], {
        cwd: other,
        encoding: 'utf8',
      }).trim();
    inOther('init', '-q', '-b', 'feat/pence');
    inOther('commit', '-qm', 'start', '--allow-empty');
    oneRun(p, { headSha: inOther('rev-parse', 'HEAD') });
    expect(p.learn(['--repos', other]).stdout).toContain(`[cedar] ${saved(1)}`);
    const env = { HOME: path.join(p.base, 'home') };
    expect(hippoRun(['remember', 'Birch keeps the tax table'], { cwd: p.repo, env }).status).toBe(0);
    const rows = loadAllEntries(p.store, 'default');
    const stamp = (text: string) => rows.find((e) => e.content.includes(text))?.originProject;
    expect(stamp(CAUSE)).toBe(stamp('Birch keeps'));
  });

  it('starts no gh for hippo sleep or hippo init', () => {
    const p = project();
    oneRun(p);
    const PATH = `${path.join(p.base, 'gh')}${path.delimiter}${path.join(p.base, 'tools')}`;
    const env = { HOME: path.join(p.base, 'home'), PATH, HIPPO_SKIP_SCHEDULE: '1' };
    for (const args of [['sleep'], ['init', '--no-hooks', '--no-schedule']]) {
      expect(hippoRun(args, { cwd: p.repo, env }).status).toBe(0);
    }
    expect([p.calls(), p.notes()]).toEqual([[], []]);
  });

  it('reads each repo of --repos into the global store, stamped with that repo', () => {
    const p = project();
    const home = path.join(p.base, 'home');
    const global = path.join(home, '.hippo');
    const env = { HOME: home };
    expect(hippoRun(['init', '--global'], { cwd: home, env }).status).toBe(0);
    p.switchOn(true, global);
    fs.rmSync(p.store, { recursive: true });
    oneRun(p);
    const run = p.learn(['--repos', p.repo], { cwd: home });
    expect(run.stdout).toContain(`[repo] ${saved(1)}`);
    const [entry] = loadAllEntries(global, 'default').filter((e) => e.content.includes(CAUSE));
    // The repo's own id: its name, or its name and a folder mark.
    expect(entry?.originProject).toMatch(/^repo(~[0-9a-f]{8})?$/);
  });

  it('saves a note for a repo at the home folder with no warning', () => {
    const p = project();
    const global = path.join(p.repo, '.hippo');
    const env = { HOME: p.repo };
    const gh = path.join(p.base, 'gh');
    oneRun(p);
    const run = hippoRun(['learn', '--git'], {
      cwd: p.repo,
      env: { ...env, PATH: `${gh}${path.delimiter}${path.join(p.base, 'tools')}` },
    });
    expect(run.stdout).toContain(saved(1));
    expect(run.stderr).not.toContain('not saved');
    const [entry] = loadAllEntries(global, 'default').filter((e) => e.content.includes(CAUSE));
    expect(entry?.originProject).toBe('');
  });
});
