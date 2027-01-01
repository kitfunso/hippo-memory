/**
 * `hippo doctor` says when it is not saving: a finished reply with no saved cursor, the newest save
 * per agent, `disableAllHooks`, and the Codex trust warn. Real stores, hooks and chat files.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runDoctor, type DoctorCheck } from '../../src/surface/cli/doctor.js';
import { installJsonHooks } from '../../src/surface/hooks-install/json-hooks.js';
import { saveTurnPosition } from '../../src/surface/capture/session-worker.js';
import { claudeFolderName } from '../../src/base/util/claude-session.js';
import { diagnosticsBodies } from '../_helpers/cli-stores.js';
import { makeStore } from '../_helpers/make-root.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { removeDir } from '../_helpers/remove-dir.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

type Agent = 'claude-code' | 'codex';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

interface Box {
  readonly home: string;
  readonly proj: string;
  readonly claude: string;
  readonly codex: string;
  /** When the made-up chats are typed: after the store exists. */
  readonly at: number;
}

interface BoxOptions {
  readonly agents?: readonly Agent[];
  readonly store?: boolean;
  readonly config?: object;
}

function touch(file: string, ms: number): void {
  utimesSync(file, new Date(ms), new Date(ms));
}

/** Sets when the hooks were installed: the mtime of the hooks file and of hippo's record of it. */
function installedAt(box: Box, ms: number): void {
  for (const file of [
    join(box.claude, 'settings.json'),
    join(box.codex, 'hooks.json'),
    join(box.home, '.hippo', 'installed-hooks.json'),
  ]) {
    try {
      touch(file, ms);
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
    }
  }
}

function makeBox({ agents = ['claude-code'], store = true, config }: BoxOptions = {}): Box {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'doctor-saves-')));
  dirs.push(home);
  const proj = realpathSync(makeStore('doctor-saves', { config, init: store }).base);
  const claude = join(home, '.claude');
  const codex = join(home, '.codex');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HIPPO_HOME', join(home, '.hippo'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('CODEX_HOME', codex);
  for (const agent of agents) installJsonHooks(agent);
  const box = { home, proj, claude, codex, at: Date.now() };
  installedAt(box, box.at - 60 * MINUTE);
  return box;
}

interface ChatOptions {
  readonly at?: number;
  readonly cwd?: string;
}

interface Chat {
  readonly id: string;
  readonly file: string;
  readonly agent: Agent;
}

let chats = 0;
function chatId(): string {
  chats += 1;
  return `${String(chats).padStart(8, '0')}-made-up-chat`;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const jsonl = (lines: readonly object[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

interface ClaudeOptions extends ChatOptions {
  readonly entrypoint?: string;
  readonly stopReason?: string;
  readonly sidechain?: boolean;
  readonly name?: string;
}

function claudeChat(box: Box, opts: ClaudeOptions = {}): Chat {
  const { at = box.at, cwd = box.proj, entrypoint = 'cli', stopReason = 'end_turn' } = opts;
  const id = opts.name ?? chatId();
  const file = join(box.claude, 'projects', claudeFolderName(cwd), `${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const line = (type: string, message: JsonObject, isSidechain: boolean) => ({
    type,
    message,
    cwd,
    entrypoint,
    isSidechain,
    sessionId: id,
    timestamp: iso(at),
  });
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'Kettle it is.' }] };
  writeFileSync(
    file,
    jsonl([
      line('user', { role: 'user', content: 'Always name the teapot file kettle.txt.' }, false),
      line('assistant', { ...reply, stop_reason: stopReason }, opts.sidechain === true),
    ]),
  );
  touch(file, at);
  return { id, file, agent: 'claude-code' };
}

interface CodexOptions extends ChatOptions {
  readonly source?: string;
  readonly end?: string;
  readonly lastMessage?: string | null;
}

const codexLine = (at: number, type: string, payload: JsonObject) => ({
  timestamp: iso(at),
  type,
  payload,
});

const codexMessage = (at: number, role: string, type: string, text: string) =>
  codexLine(at, 'response_item', { type: 'message', role, content: [{ type, text }] });

function codexChat(box: Box, opts: CodexOptions = {}): Chat {
  const { at = box.at, cwd = box.proj, source = 'cli', end = 'task_complete' } = opts;
  const last = opts.lastMessage === undefined ? 'A blue tag.' : opts.lastMessage;
  const id = chatId();
  const file = join(box.codex, 'sessions', '2026', '12', '31', `rollout-2026-12-31-${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    jsonl([
      codexLine(at, 'session_meta', { id, cwd, source }),
      codexMessage(at, 'user', 'input_text', 'Always label the teapot shelf blue.'),
      codexMessage(at, 'assistant', 'output_text', 'A blue tag.'),
      codexLine(at, 'event_msg', { type: end, turn_id: 't1', last_agent_message: last }),
    ]),
  );
  touch(file, at);
  return { id, file, agent: 'codex' };
}

/** A later prompt that a usage limit ended: no reply, and no Stop hook. */
function failedTurn(chat: Chat, at: number): void {
  appendFileSync(
    chat.file,
    jsonl([
      codexMessage(at, 'user', 'input_text', 'Now paint the teapot.'),
      codexLine(at, 'event_msg', {
        type: 'task_complete',
        turn_id: 't2',
        last_agent_message: null,
        error: { message: 'usage limit' },
      }),
    ]),
  );
}

/** The cursor a finished save leaves, written `savedAt`. */
function save(box: Box, chat: Chat, savedAt = box.at + 10 * SECOND, source = chat.file): void {
  const how = { runtime: chat.agent, close: 'full' } as const;
  saveTurnPosition(chat.id, source, [], () => undefined, how);
  touch(join(box.home, '.hippo', 'sessions', `${chat.id}.cursor.json`), savedAt);
}

async function doctor(box: Box, now = box.at + 5 * MINUTE, cwd = box.proj) {
  const report = await runDoctor({
    diagnosticsBodies,
    tenantId: 'default',
    cwd,
    home: box.home,
    version: 'test',
    now: new Date(now),
  });
  return (id: string): DoctorCheck | undefined => report.checks.find((c) => c.id === id);
}

const line = (agent: Agent): string => (agent === 'codex' ? 'codex-save' : 'claude-save');

function pluginBox(record: ((box: Box) => string) | null): Box {
  const box = makeBox({ agents: [] });
  mkdirSync(join(box.claude, 'plugins'), { recursive: true });
  const settings = join(box.claude, 'settings.json');
  writeFileSync(settings, '{"enabledPlugins":{"hippo-memory@hippo-memory":true}}');
  touch(settings, box.at - 10 * DAY);
  if (record !== null) {
    writeFileSync(join(box.claude, 'plugins', 'installed_plugins.json'), record(box));
  }
  return box;
}

const pluginRecord = (offset: number) => (box: Box) => {
  const entry = { scope: 'user', lastUpdated: iso(box.at + offset) };
  return JSON.stringify({ version: 2, plugins: { 'hippo-memory@hippo-memory': [entry] } });
};

interface Case {
  readonly box: Box;
  readonly chat?: Chat;
  readonly agent: Agent;
  readonly now?: number;
  readonly cwd?: string;
}

const claudeCase = (opts: ClaudeOptions = {}, boxOpts: BoxOptions = {}): Case => {
  const box = makeBox(boxOpts);
  return { box, chat: claudeChat(box, opts), agent: 'claude-code' };
};

const codexCase = (opts: CodexOptions = {}, boxOpts: BoxOptions = {}): Case => {
  const box = makeBox({ agents: ['codex'], ...boxOpts });
  codexChat(box, opts);
  return { box, agent: 'codex' };
};

/** Run in a folder with no marker, so only a chat of that very folder counts. */
function noProjectCase(): Case {
  const box = makeBox({ store: false });
  vi.stubEnv('HIPPO_HOME', makeStore('doctor-saves-global').root);
  const at = Date.now();
  claudeChat(box, { at });
  return { box: { ...box, at }, agent: 'claude-code' };
}

const UNSAVED: ReadonlyArray<readonly [string, () => Case]> = [
  ['a finished Claude Code chat with no cursor', () => claudeCase()],
  ['a finished Codex chat with no cursor', () => codexCase()],
  ['a Codex reply ended by turn_complete', () => codexCase({ end: 'turn_complete' })],
  [
    'a chat in a subfolder of the project',
    () => {
      const box = makeBox();
      const sub = join(box.proj, 'pantry');
      mkdirSync(sub);
      claudeChat(box, { cwd: sub });
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a cursor older than a later typed turn that got its reply',
    () => {
      const box = makeBox();
      const chat = claudeChat(box, { at: box.at + MINUTE });
      save(box, chat, box.at + 30 * SECOND);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'an unsaved Claude Code chat while Codex saved later',
    () => {
      const box = makeBox({ agents: ['claude-code', 'codex'] });
      claudeChat(box);
      save(box, codexChat(box), box.at + MINUTE);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a chat newer than the plugin update',
    () => {
      const box = pluginBox(pluginRecord(-MINUTE));
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  ['a chat of a folder that is no project, run there', noProjectCase],
  [
    'a chat newer than a plugin record that only says when it was installed',
    () => {
      const box = pluginBox((b) => {
        const entry = { scope: 'user', installedAt: iso(b.at - MINUTE) };
        return JSON.stringify({ plugins: { 'hippo-memory@hippo-memory': [entry] } });
      });
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a chat older than a settings edit but newer than the install record',
    () => {
      const box = makeBox();
      claudeChat(box);
      touch(join(box.claude, 'settings.json'), box.at + MINUTE);
      return { box, agent: 'claude-code' };
    },
  ],
];

const QUIET: ReadonlyArray<readonly [string, () => Case]> = [
  [
    'a saved chat',
    () => {
      const box = makeBox();
      save(box, claudeChat(box));
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a cursor that names the chat file through a link',
    () => {
      const box = makeBox();
      const chat = claudeChat(box);
      const link = join(box.home, 'linked-claude');
      symlinkSync(box.claude, link, 'junction');
      save(box, chat, undefined, chat.file.replace(box.claude, link));
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a cursor that names another file for the same session',
    () => {
      const box = makeBox();
      const chat = claudeChat(box);
      save(box, chat, undefined, join(box.claude, 'projects', 'moved', `${chat.id}.jsonl`));
      return { box, agent: 'claude-code' };
    },
  ],
  ['a reply not finished', () => claudeCase({ stopReason: 'tool_use' })],
  ['a sidechain reply', () => claudeCase({ sidechain: true })],
  ['a sub-agent file', () => claudeCase({ name: 'agent-made-up' })],
  ['a reply younger than 60 s', () => ({ ...claudeCase(), now: Date.now() + 30 * SECOND })],
  [
    'a chat that began before the install',
    () => {
      const it = claudeCase();
      if (!it.chat) throw new Error('claudeCase made no chat');
      installedAt(it.box, it.box.at + 10 * SECOND);
      touch(it.chat.file, it.box.at + 20 * SECOND);
      return it;
    },
  ],
  [
    'a chat that began before the store',
    () => {
      const box = makeBox();
      installedAt(box, box.at - 2 * DAY);
      // Written after the store was made, so only its first line says it is older.
      touch(claudeChat(box, { at: box.at - DAY }).file, box.at);
      return { box, agent: 'claude-code' };
    },
  ],
  ['a program-run Claude Code chat', () => claudeCase({ entrypoint: 'sdk-cli' })],
  ['a codex exec chat', () => codexCase({ source: 'exec' })],
  [
    "another project's chat",
    () => {
      const box = makeBox();
      const other = makeStore('doctor-saves-other').base;
      claudeChat(box, { cwd: other });
      return { box, agent: 'claude-code' };
    },
  ],
  ['a shared store', () => claudeCase({}, { config: { sharedStore: true } })],
  ['userMessages false', () => claudeCase({}, { config: { capture: { userMessages: false } } })],
  ['a reply older than 29 days', () => ({ ...claudeCase(), now: Date.now() + 30 * DAY })],
  [
    'a chat older than a later save of the same agent',
    () => {
      const box = makeBox();
      claudeChat(box);
      save(box, claudeChat(box, { at: box.at + MINUTE }), box.at + 2 * MINUTE);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'no reply-save hook',
    () => {
      const box = makeBox({ agents: [] });
      mkdirSync(box.claude);
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a plugin updated after the chat',
    () => {
      const box = pluginBox(pluginRecord(10 * SECOND));
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a plugin with no readable record',
    () => {
      const box = pluginBox(null);
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  [
    'a plugin with a broken record',
    () => {
      const box = pluginBox(() => '{ torn');
      claudeChat(box);
      return { box, agent: 'claude-code' };
    },
  ],
  ['a Codex turn ended by an error', () => codexCase({ lastMessage: null })],
  [
    'a usage limit after a saved Codex reply',
    () => {
      const box = makeBox({ agents: ['codex'] });
      const chat = codexChat(box);
      save(box, chat);
      failedTurn(chat, box.at + MINUTE);
      return { box, agent: 'codex' };
    },
  ],
];

describe('doctor on a finished reply that was not saved', () => {
  it.each(UNSAVED)('warns about %s', async (_name, build) => {
    const { box, agent, now, cwd } = build();
    const check = await doctor(box, now, cwd);
    expect(check(line(agent))).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(
        /1 chat\(s\) of this project finished a reply that was not saved \(newest \d{8}\)$/,
      ),
      fix: expect.stringContaining('run hippo doctor again'),
    });
  });

  it.each(QUIET)('stays quiet for %s', async (_name, build) => {
    const { box, agent, now, cwd } = build();
    const check = await doctor(box, now, cwd);
    expect(check(line(agent))).toMatchObject({ status: 'info' });
  });
});

describe('doctor last-save lines', () => {
  it('reads at most 50 chats of an agent', async () => {
    const box = makeBox();
    for (let i = 0; i < 51; i++) claudeChat(box);
    const detail = (await doctor(box))('claude-save')?.detail;
    expect(detail).toContain('50 chat(s) of this project');
  });

  it('gives the newest save of each agent, from any project', async () => {
    const box = makeBox({ agents: ['claude-code', 'codex'] });
    const first = box.at + MINUTE;
    save(box, claudeChat(box), first - DAY);
    save(box, claudeChat(box, { cwd: join(box.home, 'elsewhere') }), first);
    save(box, codexChat(box), first + 90 * MINUTE);
    const check = await doctor(box);
    const utc = (ms: number): string => `${iso(ms).slice(0, 16).replace('T', ' ')} UTC`;
    expect(check('claude-save')?.detail).toContain(`Claude Code: last save that worked ${utc(first)}`);
    expect(check('codex-save')).toEqual({
      id: 'codex-save',
      status: 'info',
      detail: `Codex: last save that worked ${utc(first + 90 * MINUTE)}`,
    });
  });

  it('says when no save was seen', async () => {
    const check = await doctor(makeBox({ agents: ['claude-code', 'codex'] }));
    expect(check('claude-save')?.detail).toBe('Claude Code: no save seen in the last 30 days');
    expect(check('codex-save')?.detail).toBe('Codex: no save seen in the last 30 days');
  });

  it('writes no file and does not throw on a torn cursor or unreadable chat files', async () => {
    const box = makeBox({ agents: ['claude-code', 'codex'] });
    const chat = claudeChat(box);
    save(box, chat);
    writeFileSync(join(box.home, '.hippo', 'sessions', `${chat.id}.cursor.json`), '{ torn');
    mkdirSync(join(dirname(chat.file), 'a-folder.jsonl'));
    writeFileSync(join(box.codex, 'sessions'), 'not a folder');
    const listed = () => readdirSync(box.home, { recursive: true }).sort();
    const before = listed();
    expect((await doctor(box))('claude-save')).toMatchObject({ status: 'warn' });
    expect(listed()).toEqual(before);
  });

  it('does not throw when the sessions folder is a file', async () => {
    const box = makeBox();
    claudeChat(box);
    const sessions = join(box.home, '.hippo', 'sessions');
    rmSync(sessions, { recursive: true, force: true });
    writeFileSync(sessions, 'x');
    expect((await doctor(box))('claude-save')).toMatchObject({ status: 'warn' });
  });
});

describe('doctor with disableAllHooks', () => {
  const put = (file: string, off: boolean): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ disableAllHooks: off }));
  };

  it.each([
    ['the user settings', (box: Box) => join(box.claude, 'settings.json')],
    ['the project settings', (box: Box) => join(box.proj, '.claude', 'settings.json')],
    ['the project local settings', (box: Box) => join(box.proj, '.claude', 'settings.local.json')],
  ])('warns and names the file for %s', async (_name, fileOf) => {
    const box = makeBox();
    const file = fileOf(box);
    put(file, true);
    expect((await doctor(box))('claude-code')).toEqual({
      id: 'claude-code',
      status: 'warn',
      detail: `disableAllHooks is true in ${file}, so no hook runs and hippo saves nothing`,
      fix: `remove disableAllHooks from ${file}`,
    });
  });

  it('lets a project false win over a user true', async () => {
    const box = makeBox();
    put(join(box.proj, '.claude', 'settings.json'), false);
    const user = join(box.claude, 'settings.json');
    writeFileSync(user, JSON.stringify({ disableAllHooks: true }));
    expect((await doctor(box))('claude-code')?.detail).not.toContain('disableAllHooks');
  });
});

describe('doctor Codex trust reminder', () => {
  const aged = (box: Box, chat: Chat): void => {
    installedAt(box, Date.now() - 40 * DAY);
    touch(chat.file, Date.now() - 31 * DAY);
  };
  const codexBox = (opts: BoxOptions = {}): Box => makeBox({ agents: ['codex'], ...opts });

  it.each([
    ['a fresh install with no chat', () => codexBox()],
    ['a fresh install used by codex exec only', () => codexCase({ source: 'exec' }).box],
  ])('warns for %s', async (_name, build) => {
    expect((await doctor(build()))('codex')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('No Codex save seen yet, so the hooks may not be trusted.'),
      fix: 'open /hooks in Codex, trust each hippo hook, then finish one Codex chat and run hippo doctor again',
    });
  });

  it.each([
    [
      'a saved reply',
      () => {
        const box = codexBox();
        save(box, codexChat(box));
        return box;
      },
    ],
    ['a shared store', () => codexBox({ config: { sharedStore: true } })],
    ['userMessages false', () => codexBox({ config: { capture: { userMessages: false } } })],
    [
      'a person idle 31 days whose cursor was pruned',
      () => {
        const box = codexBox();
        aged(box, codexChat(box, { at: Date.now() - 31 * DAY }));
        return box;
      },
    ],
    [
      'an old install used by codex exec only',
      () => {
        const box = codexBox();
        aged(box, codexChat(box, { at: Date.now() - 31 * DAY, source: 'exec' }));
        return box;
      },
    ],
  ])('passes for %s', async (_name, build) => {
    expect((await doctor(build()))('codex')).toMatchObject({ status: 'pass' });
  });
});
