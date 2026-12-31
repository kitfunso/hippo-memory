import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRulePage } from '../../src/domain/rule-page/build.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import * as agentHomes from '../../src/host/agent-homes.js';
import { typedHistory, type LeftOutReason } from '../../src/surface/capture/typed-history.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

let fake: FakeHomeHandle;

beforeEach(() => {
  fake = withFakeHome('hippo-typed-');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fake.cleanup();
});

function dir(...parts: string[]): string {
  const p = path.join(fake.home, 'work', ...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function store(folder: string, text: string): void {
  fs.mkdirSync(path.join(folder, '.hippo'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.hippo', 'config.json'), text);
}

const OFF = JSON.stringify({ capture: { userMessages: false } });
const OFF_AS_WORD = JSON.stringify({ capture: { userMessages: 'false' } });
const SHARED = JSON.stringify({ sharedStore: true });

function git(cwd: string, ...args: string[]): void {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  execFileSync('git', [...identity, ...args], { cwd, stdio: 'pipe' });
}

function repo(name: string): string {
  const root = dir(name);
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'seed');
  return root;
}

function worktree(main: string, at: string): string {
  git(main, 'worktree', 'add', '-q', '--detach', at);
  return at;
}

function beside(main: string): string {
  return worktree(main, path.join(path.dirname(main), `${path.basename(main)}-wt`));
}

interface Extra {
  readonly type?: string;
  readonly timestamp?: string;
  readonly sessionId?: string;
  readonly cwd?: string | undefined;
  readonly entrypoint?: string;
  readonly isCompactSummary?: boolean;
  readonly message?: undefined;
  readonly attachment?: ReturnType<typeof queuedCommand>;
}

function queuedCommand(kind: string, prompt: string) {
  return { type: 'queued_command', commandMode: 'prompt', origin: { kind }, prompt };
}

function line(text: string | undefined, extra: Extra = {}) {
  return {
    type: 'user',
    timestamp: '2026-12-01T10:00:00.000Z',
    sessionId: 'session-1',
    cwd: fake.home,
    message: { role: 'user', content: text },
    ...extra,
  };
}

function session(name: string, ...records: ReturnType<typeof line>[]): string {
  const folder = path.join(fake.home, '.claude', 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

const texts = async (since: string | null = null): Promise<string[]> =>
  (await typedHistory(since)).messages.map((m) => m.text);

function queued(kind: string, text: string) {
  const attachment = queuedCommand(kind, text);
  return line(undefined, { type: 'attachment', message: undefined, attachment });
}

const KEY = runtimeJoin('4f9a8b7c6d5e4f3a', '2b1c0d9e8f7a6b5c');

describe('the lines a person typed', () => {
  it.each([
    ['a typed line', () => line('plain words'), ['plain words']],
    ['a queued line a person typed', () => queued('human', 'queued words'), ['queued words']],
    ['a queued line of an agent', () => queued('agent', 'agent words'), []],
    ['a scripted session', () => line('script words', { entrypoint: 'sdk-cli' }), []],
    ['a compact summary', () => line('summary words', { isCompactSummary: true }), []],
    ['a paste block', () => line('mine\n<pasted_content id="1">\ntheirs\n</pasted_content>'), ['mine']],
    ['only a paste block', () => line('<pasted_content id="1">theirs'), []],
    ['a fenced block', () => line('mine\n```\ntheirs\n```\nmine too'), ['mine\n\nmine too']],
    ['a fence with no end', () => line('mine\n```\ntheirs'), ['mine']],
    [
      'a key in a fenced block',
      () => line(`Use this token:\n\`\`\`\n${KEY}\n\`\`\`\nAlways run the linter before a commit.`),
      ['Use this token:\n\nAlways run the linter before a commit.'],
    ],
    ['a quoted line', () => line('> theirs\nmine'), ['mine']],
    ['a log line', () => line('mine\n2026-12-01 10:00:00 WARN Always use TLS\nmine too'), ['mine\n\nmine too']],
    [
      'a list, as it was typed',
      () => line('mine:\n- one\n    - two\n\n1. three'),
      ['mine:\n- one\n    - two\n\n1. three'],
    ],
    ['a line whose time is no date', () => line('plain words', { timestamp: 'zzzz' }), []],
  ])('%s', async (_name, record, want) => {
    session('a', record());
    expect(await texts()).toEqual(want);
  });

  it('masks a secret, an email address and a home path', async () => {
    const key = `AKIA${'IOSFODNN7EXAMPLE'}`;
    session('a', line(`key ${key} mail jo.roe@example.com or **al.fi**@example.com file /home/joroe/notes.txt end`));
    const [text] = await texts();
    expect(text).toContain('end');
    for (const raw of [key, 'jo.roe@example.com', 'al.fi', 'joroe']) expect(text).not.toContain(raw);
  });

  it.each(['API key:', '**API key:**', '*Which `API_KEY`:*'])(
    'masks a key under the quoted line "> %s"',
    async (name) => {
      session('a', line(`> ${name}\n${KEY}\nuse it once`));
      const [text] = await texts();
      expect(text).toContain('use it once');
      expect(text).not.toContain(KEY);
    },
  );

  it('gives oldest first and one copy of a line that a resumed session holds again', async () => {
    const late = line('second', { timestamp: '2026-12-02T10:00:00.000Z' });
    session('a', late, line('first'));
    session('b', line('first', { sessionId: 'session-2' }));
    const { messages } = await typedHistory(null);
    expect(messages.map((m) => m.text)).toEqual(['first', 'second']);
    expect(messages[0]).toMatchObject({ at: '2026-12-01T10:00:00.000Z', project: null });
  });

  it('opens no file older than `since` and gives no message from before it', async () => {
    const after = { timestamp: '2026-12-09T10:00:00.000Z' };
    const old = session('old', line('in an old file', after));
    fs.utimesSync(old, new Date('2026-11-01'), new Date('2026-11-01'));
    session('new', line('before'), line('after', after));
    expect(await texts('2026-12-01T10:00:00.000Z')).toEqual(['after']);
  });

  it('leaves a line typed after the scan began for the next build', async () => {
    session('a', line('typed before'), line('typed during the scan', { timestamp: '2999-01-01T00:00:00.000Z' }));
    expect(await texts()).toEqual(['typed before']);
  });

  it('names a session file it cannot read, reads the others and counts both', async () => {
    session('good', line('still read'));
    const bad = path.join(fake.home, '.claude', 'projects', 'p', 'bad.jsonl');
    fs.mkdirSync(bad);
    const seen: number[][] = [];
    const result = await typedHistory(null, { onProgress: (done, of) => seen.push([done, of]) });
    expect(result.unreadFiles).toEqual([bad]);
    expect(result.messages.map((m) => m.text)).toEqual(['still read']);
    expect(seen).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it('reads nothing when there is no projects folder', async () => {
    const nothing = { messages: [], unreadFiles: [], leftOut: new Map(), folders: [] };
    expect(await typedHistory(null)).toEqual(nothing);
  });

  it('reads nothing when no home is set', async () => {
    session('a', line('words'));
    // The profile folder stays the fake one, so a lost guard reads this session and no real one.
    vi.spyOn(agentHomes, 'processHomes').mockReturnValue({ home: fake.home, env: {} });
    expect(await texts()).toEqual([]);
  });
});

/** A folder a message was typed in; `undefined` leaves the record with no `cwd`. */
type Folder = () => string | undefined;

const LEFT_OUT: readonly [string, LeftOutReason, Folder][] = [
  ['saving is off', 'saving is off', () => (store(dir('a'), OFF), dir('a'))],
  ['saving turned off with a word', 'saving is off', () => (store(dir('a'), OFF_AS_WORD), dir('a'))],
  ['capture turned off as a whole', 'saving is off', () => (store(dir('a'), '{"capture": false}'), dir('a'))],
  ['a shared store', 'shared store', () => (store(dir('a'), SHARED), dir('a'))],
  ['broken settings', 'settings hippo cannot read', () => (store(dir('a'), '{nope'), dir('a'))],
  [
    'a worktree beside a repo that saves nothing',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, OFF);
      return beside(main);
    },
  ],
  [
    'a worktree whose own config says no, beside a repo that saves',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, '{}');
      const wt = beside(main);
      store(wt, OFF);
      return wt;
    },
  ],
  [
    'a worktree beside a shared repo',
    'shared store',
    () => {
      const main = repo('a');
      store(main, SHARED);
      return beside(main);
    },
  ],
  [
    'a store below the git root of such a worktree',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, OFF);
      const sub = path.join(beside(main), 'sub');
      store(sub, '{}');
      return sub;
    },
  ],
  [
    'a folder of a worktree whose twin in the main checkout saves nothing',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, '{}');
      store(path.join(main, 'packages', 'billing'), OFF);
      return path.join(beside(main), 'packages', 'billing');
    },
  ],
  [
    'a submodule of a worktree beside a repo that saves nothing',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, OFF);
      const wt = beside(main);
      const sub = path.join(wt, 'vendor', 'lib');
      const gitDir = path.join(main, '.git', 'worktrees', path.basename(wt), 'modules', 'lib');
      for (const folder of [sub, gitDir]) fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${gitDir}\n`);
      return sub;
    },
  ],
  [
    'a worktree inside the repo',
    'saving is off',
    () => {
      const main = repo('a');
      store(main, OFF);
      return worktree(main, path.join(main, '.trees', 'x'));
    },
  ],
  [
    'a worktree whose link target is gone',
    'settings hippo cannot read',
    () => {
      const main = repo('a');
      const wt = beside(main);
      fs.rmSync(path.join(main, '.git', 'worktrees'), { recursive: true });
      return wt;
    },
  ],
  [
    'a .git file that hippo cannot read',
    'settings hippo cannot read',
    () => (fs.writeFileSync(path.join(dir('a'), '.git'), 'not a link\n'), dir('a')),
  ],
  ['a folder that is gone', 'folder is gone', () => path.join(dir('a'), 'gone')],
  ['a record with no folder', 'folder is gone', () => undefined],
  ['a record with an empty folder', 'folder is gone', () => ''],
];

const READ: readonly [string, RegExp | null, Folder][] = [
  ['a folder with no store', null, () => dir('a')],
  [
    'a submodule',
    /^lib~[0-9a-f]{8}$/,
    () => {
      const lib = repo('source');
      const main = repo('a');
      git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
      return path.join(main, 'lib');
    },
  ],
  [
    'a worktree beside a repo that saves messages',
    /^a~[0-9a-f]{8}$/,
    () => {
      const main = repo('a');
      store(main, '{}');
      return beside(main);
    },
  ],
  ['a folder that is gone inside a repo', /^a~[0-9a-f]{8}$/, () => path.join(repo('a'), 'gone')],
];

describe('which folders are read', () => {
  it.each(LEFT_OUT)('leaves out %s', async (_name, reason, folder) => {
    session('a', line('zebraword', { cwd: folder() }));
    const result = await typedHistory(null);
    expect(result.messages).toEqual([]);
    expect(result.leftOut).toEqual(new Map([[reason, 1]]));
    expect(JSON.stringify([result, [...result.leftOut]])).not.toContain('zebraword');
  });

  it.each([
    ['a typed message', 'typed at home of a'],
    ['a slash command', '<command-name>/review</command-name>'],
  ])('leaves out a session that starts with %s where saving is off and then moves', async (_name, opening) => {
    store(dir('a'), OFF);
    const first = line(opening, { cwd: dir('a') });
    const later = { timestamp: '2026-12-02T10:00:00.000Z', cwd: dir('scratch') };
    session('a', first, line('typed after the move', later));
    session('b', line('typed in scratch', { ...later, sessionId: 'session-2' }));
    for (const since of [null, '2026-12-01T12:00:00.000Z']) {
      const result = await typedHistory(since);
      expect(result.messages.map((m) => m.text)).toEqual(['typed in scratch']);
      expect(result.leftOut).toEqual(new Map([['saving is off', 1]]));
    }
  });

  it.each(READ)('reads %s', async (_name, project, folder) => {
    session('a', line('zebraword', { cwd: folder() }));
    const result = await typedHistory(null);
    expect(result.messages).toMatchObject([{ text: 'zebraword', project: project && expect.stringMatching(project) }]);
    expect(result.leftOut).toEqual(new Map());
  });
});

/** A folder that was never made, so hippo sees it as deleted. */
const deleted = (name: string): string => path.join(fake.home, 'work', name);

const NONE: ReadonlyMap<LeftOutReason, number> = new Map();
const GONE: ReadonlyMap<LeftOutReason, number> = new Map([['folder is gone', 1]]);

/** What the normal build and the build of deleted folders each get. */
async function bothBuilds() {
  const normal = await typedHistory(null);
  return { normal, asked: await typedHistory(null, { deletedFolders: true }) };
}

describe('messages of deleted folders', () => {
  it('leaves them out by default and reads them on request, masked, under a label', async () => {
    session('a', line('zebraword jo.roe@example.com', { cwd: deleted('northwind') }));
    const { normal, asked } = await bothBuilds();
    expect([normal.messages, normal.leftOut]).toEqual([[], GONE]);
    expect(asked.messages).toMatchObject([{ project: 'northwind (deleted folder)' }]);
    expect(asked.messages[0].text).toContain('zebraword');
    expect(asked.messages[0].text).not.toContain('jo.roe');
    expect(asked.leftOut).toEqual(NONE);
  });

  interface Moved {
    readonly folders: () => readonly [start: string, line: string];
    readonly normal: readonly [number, ReadonlyMap<LeftOutReason, number>];
    readonly asked: readonly [number, ReadonlyMap<LeftOutReason, number>];
    readonly project: RegExp;
  }
  const SAVES_NOTHING: ReadonlyMap<LeftOutReason, number> = new Map([['saving is off', 1]]);

  it.each<[string, Moved]>([
    [
      'the start folder is deleted and the line folder is live',
      {
        folders: () => [deleted('northwind'), repo('a')],
        normal: [0, GONE],
        asked: [1, NONE],
        project: /^a~[0-9a-f]{8}$/,
      },
    ],
    [
      'the start folder is live and the line folder is deleted',
      {
        folders: () => [dir('b'), deleted('contoso')],
        normal: [0, GONE],
        asked: [1, NONE],
        project: /^contoso \(deleted folder\)$/,
      },
    ],
    [
      'the start folder is deleted and the line folder saves nothing',
      {
        folders: () => (store(dir('a'), OFF), [deleted('northwind'), path.join(dir('a'), 'gone')]),
        normal: [0, SAVES_NOTHING],
        asked: [0, SAVES_NOTHING],
        project: /./,
      },
    ],
    [
      'the start folder is deleted and the line is typed in home',
      {
        folders: () => [deleted('northwind'), fake.home],
        normal: [0, GONE],
        asked: [1, NONE],
        project: /^northwind \(deleted folder\)$/,
      },
    ],
    [
      'both folders are live',
      { folders: () => [repo('a'), repo('a')], normal: [1, NONE], asked: [0, NONE], project: /^a~/ },
    ],
  ])('goes by both folders when %s', async (_name, want) => {
    const [start, cwd] = want.folders();
    session('a', line('opening', { cwd: start, isCompactSummary: true }), line('zebraword', { cwd }));
    const { normal, asked } = await bothBuilds();
    expect([normal.messages.length, normal.leftOut]).toEqual(want.normal);
    expect([asked.messages.length, asked.leftOut]).toEqual(want.asked);
    for (const m of [...normal.messages, ...asked.messages]) expect(m.project).toMatch(want.project);
  });

  it.each<[LeftOutReason, string]>([
    ['saving is off', OFF],
    ['shared store', SHARED],
    ['settings hippo cannot read', '{nope'],
  ])('keeps out a deleted folder below a store where %s', async (reason, settings) => {
    store(dir('a'), settings);
    session('a', line('zebraword', { cwd: path.join(dir('a'), 'gone') }));
    const { normal, asked } = await bothBuilds();
    for (const result of [normal, asked]) {
      expect([result.messages, result.leftOut]).toEqual([[], new Map([[reason, 1]])]);
    }
  });

  it.each([
    ['no folder', undefined],
    ['an empty folder', ''],
    ['a relative folder', 'work/northwind'],
  ])('never reads a record with %s', async (_name, cwd) => {
    session('a', line('zebraword', { cwd }));
    const { normal, asked } = await bothBuilds();
    for (const result of [normal, asked]) expect([result.messages, result.leftOut]).toEqual([[], GONE]);
  });

  it('reads a deleted folder below a live repo in the normal build only', async () => {
    session('a', line('zebraword', { cwd: path.join(repo('a'), 'gone') }));
    const { normal, asked } = await bothBuilds();
    expect(normal.messages).toMatchObject([{ project: expect.stringMatching(/^a~/) }]);
    expect([asked.messages, asked.leftOut]).toEqual([[], NONE]);
  });
});

describe('the read marks of deleted folders', () => {
  const at = (n: number): string => new Date(Date.UTC(2026, 11, 1, 10, 0, n)).toISOString();
  let saved: RulePage | null = null;
  let sent: number[] = [];

  beforeEach(() => {
    saved = null;
    sent = [];
  });

  /** One build of deleted folders, as `hippo rules build --deleted-folders` wires it. */
  async function build(stopAfterSave = false): Promise<void> {
    const since = saved?.deletedReadTo ?? null;
    const history = await typedHistory(since, { deletedFolders: true, read: saved?.deletedRead });
    const stop = new AbortController();
    const llm = {
      send: async ({ prompt }: { prompt: string }) => {
        sent.push(...[...prompt.matchAll(/\] m(\d+)\./g)].map((m) => Number(m[1])));
        return { ok: true as const, text: '[]' };
      },
    };
    await buildRulePage({
      page: saved,
      messages: history.messages,
      mark: 'deletedReadTo',
      folders: history.folders,
      read: llm,
      join: llm,
      save: (page) => {
        saved = page;
        if (stopAfterSave) stop.abort();
      },
      say: () => {},
      now: at(0),
      signal: stop.signal,
      dryRun: false,
    });
  }

  const typedIn = (folder: string, n: number, fill = 'always ask first') =>
    line(`m${n}. ${fill}`, { cwd: deleted(folder), timestamp: at(n) });

  it('goes on after a stopped build, and reads no message twice', async () => {
    // 14 messages of 3,000 characters fill a part: 98 are seven parts, and a batch is three.
    const fill = 'always ask first '.repeat(200);
    const all = Array.from({ length: 98 }, (_, n) => n);
    session('a', ...all.slice(0, 49).map((n) => typedIn('one', n, fill)));
    session('b', ...all.slice(49).map((n) => typedIn('two', n, fill)));
    await build(true);
    expect(sent.length).toBe(42);
    await build();
    expect([...sent].sort((a, b) => a - b)).toEqual(all);
  });

  it('keeps the mark of a 3.42.0 page for each folder, then gives each folder its own', async () => {
    session('a', typedIn('old', 1));
    session('b', typedIn('new', 2));
    saved = {
      version: 1,
      readTo: null,
      deletedReadTo: at(1),
      nextId: 1,
      notes: [],
      page: null,
      dropped: [],
    };
    await build();
    expect(sent).toEqual([2]);
    expect(saved.deletedRead).toEqual({ [deleted('old')]: at(2), [deleted('new')]: at(2) });
  });
});
