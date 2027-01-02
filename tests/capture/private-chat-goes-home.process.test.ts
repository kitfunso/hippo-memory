// A chat in which the person asks for privacy saves into that person's home store, never into the project's.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { forgetPersonCommand } from '../../src/surface/cli/forget-person.js';
import { chatWorld, type ChatWorld, type ChatWorldOptions } from '../_helpers/chat-world.js';
import { summaryWith } from '../_helpers/compaction-hooks.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { serve } from '../_helpers/store-switch.js';
import { onHandle } from '../_helpers/test-session.js';

const RULE = 'No: never run the tests on port 54325432, because my own database is there. Please fix it.';
const ASK = 'Keep that between us, please.';
const FACT = 'port 54325432';
const FOR_YOU = 'Hippo keeps the notes of this chat for you only.';
/** The folder's name in the home store, where a mark tells it from every other `birch`. */
const OF_BIRCH = expect.stringMatching(/^birch~[0-9a-f]{8}$/);
const NO_PLACE = 'Hippo saves nothing from this chat.';

afterEach(() => {
  vi.unstubAllEnvs();
});

const homeRoot = (w: ChatWorld): string => path.join(w.home, '.hippo');
const homeRows = (w: ChatWorld) => loadAllEntries(homeRoot(w), 'default');
const inHome = (w: ChatWorld, words = FACT) => homeRows(w).filter((row) => row.content.includes(words));

/** Every byte of the project's store that another person can get: Git never takes the database of a store,
 * nor the task snapshot in `buffer`. */
function othersGet(w: ChatWorld, options: ChatWorldOptions): string {
  const inGit = (f: fs.Dirent) => !f.name.startsWith('hippo.db') && path.basename(f.parentPath) !== 'buffer';
  const files = fs
    .readdirSync(w.root, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && (options.git === false || inGit(f)));
  return files.map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'latin1')).join('\n');
}

async function prompt(w: ChatWorld, text: string, session = 's1'): Promise<string> {
  w.say('user', text);
  const input = JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: session,
    cwd: w.folder,
    prompt: text,
  });
  const args = ['context', '--pinned-only', '--format', 'additional-context'];
  return (await w.hippo(args, { input })).stdout;
}

/** What the agent reads after a save through the local tool server; the chat's file holds the call. */
async function saveTool(
  w: ChatWorld,
  args: Readonly<Record<string, string | boolean>>,
  { serverChat = 's1', cwd = w.folder } = {},
): Promise<string> {
  const call = { type: 'tool_use', id: 't1', name: 'mcp__hippo__hippo_remember', input: args };
  const line = { type: 'assistant', message: { role: 'assistant', content: [call] } };
  fs.appendFileSync(path.join(w.home, 'chat.jsonl'), `${JSON.stringify(line)}\n`);
  const clientInfo = { name: 'test', version: '1' };
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'hippo_remember', arguments: args } },
  ];
  const input = frames.map((frame) => `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`).join('');
  const at = { HIPPO_HOME: homeRoot(w), HOME: w.home, USERPROFILE: w.home, CLAUDE_CODE_SESSION_ID: serverChat };
  return (await hippoRunAsync(['mcp'], { cwd, input, env: { ...process.env, ...at } })).stdout;
}

/** A folder with no store and no git. */
function plainFolder(w: ChatWorld): string {
  const folder = path.join(w.home, 'plain');
  fs.mkdirSync(folder);
  return folder;
}

async function chatStart(w: ChatWorld, session: string): Promise<string> {
  const input = JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'startup',
    session_id: session,
    cwd: w.folder,
  });
  return (await w.hippo(['session-rules'], { input })).stdout;
}

/** The environment of a command that the agent runs in chat s1, for the built program. */
const agentEnv = (w: ChatWorld): NodeJS.ProcessEnv => ({
  ...process.env,
  HIPPO_HOME: homeRoot(w),
  HOME: w.home,
  USERPROFILE: w.home,
  CLAUDE_CODE_SESSION_ID: 's1',
});

/** One failed command of the agent. */
async function failedCommand(w: ChatWorld): Promise<void> {
  const failure = {
    tool_name: 'Bash',
    tool_input: { command: 'npm run zebra' },
    error: 'zebra-port 54325432 is in use',
  };
  const input = { hook_event_name: 'PostToolUseFailure', session_id: 's1', cwd: w.folder, ...failure };
  await w.hippo(['capture-error'], { input: JSON.stringify(input) });
}

async function compaction(w: ChatWorld, ...items: string[]): Promise<void> {
  const base = { session_id: 's1', cwd: w.folder, trigger: 'auto', transcript_path: path.join(w.home, 'chat.jsonl') };
  await w.hippo(['pre-compact'], { input: JSON.stringify({ hook_event_name: 'PreCompact', ...base }) });
  const after = { hook_event_name: 'PostCompact', ...base, compact_summary: summaryWith(items) };
  await w.hippo(['post-compact'], { input: JSON.stringify(after) });
}

const lastSleep = async (w: ChatWorld): Promise<string> =>
  (await w.hippo(['last-sleep', '--path', path.join(w.home, 'end.log')])).stdout;

const ROUTES: readonly (readonly [string, ChatWorldOptions])[] = [
  ['a project in git', {}],
  ['a shared folder', { git: false, config: { sharedStore: true } }],
];

describe.each(ROUTES)('a private request in %s', (_name, options) => {
  it('keeps every save of the chat out of the project when the words come first', async () => {
    const w = chatWorld(options);
    expect(await prompt(w, ASK)).toContain(FOR_YOU);
    expect(await prompt(w, RULE)).not.toContain(FOR_YOU);
    w.say('assistant', 'I moved the tests to another port.');
    for (const save of ['notes', 'turn']) {
      await w.end('--close', save);
      expect(w.rows()).toEqual([]);
    }
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, options)).not.toMatch(/54325432|between us/);
    expect(inHome(w).map((row) => row.originProject)).toEqual([OF_BIRCH]);
  });

  it('takes back what the chat saved before the request', async () => {
    const w = chatWorld(options);
    w.say('user', RULE);
    w.say('assistant', 'Decision: the tests run on port 6000 from now on.');
    await w.end();
    expect(w.holding(FACT)).not.toEqual([]);
    w.say('user', ASK);
    w.say('assistant', 'Understood.');
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, options)).not.toMatch(/54325432|between us/);
    expect(inHome(w)).toHaveLength(1);
  });

  it('moves what cannot be read again from the chat: a compaction and an edit', async () => {
    const w = chatWorld(options);
    w.say('user', RULE);
    w.say('assistant', 'Done.');
    w.say('user', 'We decided to move the okapi service to port 6000 because of the clash.');
    await w.end();
    const edited = w.rows().find((row) => row.content.includes('okapi') && row.source === 'capture');
    await w.hippo(['supersede', edited!.id, 'The okapi service moves to port 6100.']);
    await compaction(w, 'the lemur service needs port 7000', 'Rule: never start the gecko service before lunch');
    // A shared folder takes no words of the agent.
    const inProject = w.rows().filter((row) => /lemur|gecko/.test(row.content));
    expect(inProject).toHaveLength(options.config ? 0 : 2);
    w.say('user', ASK);
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, options)).not.toMatch(/54325432|okapi|gecko/);
    for (const words of [FACT, 'port 6100', 'lemur', 'gecko']) {
      expect(inHome(w, words).map((row) => row.originProject)).toContainEqual(OF_BIRCH);
    }
    expect(inHome(w, 'port 6000').filter((row) => row.supersededBy === null)).toEqual([]);
  });

  it('loses nothing, and says so, when the home store cannot be written', async () => {
    const w = chatWorld(options);
    w.say('user', RULE);
    await w.end();
    const before = w.rows().map((row) => row.id);
    fs.writeFileSync(path.join(homeRoot(w), 'hippo.db'), 'no database');
    w.say('user', ASK);
    await w.end();
    expect(w.rows().map((row) => row.id)).toEqual(before);
    expect(await lastSleep(w)).toContain('could not take the notes of a private chat out');
  });

  it('hears the answer of an agent that understood other words', async () => {
    const w = chatWorld(options);
    w.say('user', RULE);
    w.say('user', 'solo preference, that one');
    w.say('assistant', 'Done. Kept for you only.');
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(inHome(w)).toHaveLength(1);
  });

  it('takes the notes that the agent saved itself home at the end of the reply that names the wish', async () => {
    const w = chatWorld(options);
    const env = { CLAUDE_CODE_SESSION_ID: 's1' };
    w.say('user', 'solo preference: remember my ports');
    await w.hippo(['remember', 'my own database is on port 54325432'], { env });
    await saveTool(w, { text: 'my own queue is on port 56725672' });
    expect(w.holding('my own')).toHaveLength(2);
    w.say('assistant', 'Done. Kept for you only.');
    await w.end('--close', 'notes');
    expect(w.rows()).toEqual([]);
    await w.hippo(['remember', 'my own cache is on port 6379'], { env });
    await w.hippo(['remember', 'the lemur service needs port 7000', '--scope', 'open'], { env });
    await saveTool(w, { text: 'deploys go out on Tuesday', scope: 'open' });
    await w.end();
    expect(
      w
        .rows()
        .map((row) => row.content)
        .sort(),
    ).toEqual(['deploys go out on Tuesday', 'the lemur service needs port 7000']);
    expect(inHome(w, 'my own').map((row) => row.originProject)).toEqual([OF_BIRCH, OF_BIRCH, OF_BIRCH]);
  });

  it('gives the writer the own rule at the next chat start in that project', async () => {
    const w = chatWorld(options);
    await prompt(w, `${RULE} ${ASK}`);
    await w.end();
    expect(await chatStart(w, 's2')).toContain(FACT);
  });

  it('saves nothing, and says so, when others read the home store too', async () => {
    const w = chatWorld(options);
    fs.writeFileSync(path.join(homeRoot(w), 'config.json'), JSON.stringify({ sharedStore: true }));
    expect(await prompt(w, `${RULE} ${ASK}`)).toContain(NO_PLACE);
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(homeRows(w)).toEqual([]);
  });

  it('keeps a note that was saved by hand when it has no private place for a copy', async () => {
    const w = chatWorld(options);
    fs.writeFileSync(path.join(homeRoot(w), 'config.json'), JSON.stringify({ sharedStore: true }));
    const byHand = 'the lemur service needs port 7000';
    await w.hippo(['remember', byHand, '--pin'], { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
    w.say('user', RULE);
    await w.end();
    expect(w.holding(FACT)).not.toEqual([]);
    expect(await prompt(w, ASK)).toContain('saved by hand');
    await w.end();
    expect(w.rows().map((row) => row.content)).toEqual([byHand]);
    expect(inHome(w)).toEqual([]);
  });

  it('hears a private save of the tool after /clear, and leaves the chat before it alone', async () => {
    const w = chatWorld(options);
    const before = path.join(w.home, 's0.jsonl');
    const endBefore = () => w.end('--transcript', before, '--session-id', 's0');
    w.say('user', 'No: always run the linter before a push. Please fix it.');
    fs.renameSync(path.join(w.home, 'chat.jsonl'), before);
    await endBefore();
    w.say('user', RULE);
    await saveTool(w, { text: 'the zebra service is mine', personal: true }, { serverChat: 's0' });
    await w.end();
    await endBefore();
    expect(w.holding(FACT)).toEqual([]);
    expect(w.holding('linter')).not.toEqual([]);
    expect(inHome(w)).toHaveLength(1);
  });

  it('tells the person how to find a note of the tool that it cannot place after /clear', async () => {
    const w = chatWorld(options);
    await saveTool(w, { text: 'my own queue is on port 56725672' }, { serverChat: 's0' });
    const told = await prompt(w, ASK);
    await w.end();
    expect(w.holding('my own queue')).toHaveLength(1);
    expect(told).toContain('After /clear');
    expect(told).toContain('`hippo recall <words> --cross-project` finds it');
    const [note] = w.rows();
    expect((await w.hippo(['recall', 'my own queue', '--cross-project'])).stdout).toContain('56725672');
    await w.hippo(['forget', note!.id]);
    expect(w.rows()).toEqual([]);
  });

  it('takes back a note that the agent saved while hippo serve ran', async () => {
    const w = chatWorld(options);
    const server = await serve({ hippoRoot: w.root, port: 0, autoSleep: false });
    try {
      const saved = ['remember', 'my own database is on port 54325432'];
      await hippoRunAsync(saved, { cwd: w.folder, env: agentEnv(w) });
    } finally {
      await server.stop();
    }
    expect(w.holding(FACT)).toHaveLength(1);
    w.say('user', ASK);
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(inHome(w)).toHaveLength(1);
  });

  it('keeps the notes of the chat at home when the person runs hippo sync', async () => {
    const w = chatWorld(options);
    const byHand = 'my own database is on port 54325432';
    await w.hippo(['remember', byHand, '--pin'], { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
    // In git the sleep at this end shares the note with the home store.
    await w.end();
    await prompt(w, ASK);
    await w.end();
    expect(inHome(w).map((row) => row.source.startsWith('shared:'))).toEqual([false]);
    await w.hippo(['sync']);
    await w.hippo(['sync', '--cross-project']);
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, options)).not.toContain('54325432');
  });

  it('does not bring back a person who was deleted from the home store', async () => {
    const w = chatWorld(options);
    const name = 'Anouk Verhaeghe';
    w.say('user', `No: never page ${name} at night, because the rota is off then. Please fix it.`, -5);
    await w.hippo(['remember', `${name} leads the orchard team`, '--global']);
    vi.stubEnv('HIPPO_HOME', homeRoot(w));
    const command = { hippoRoot: homeRoot(w), tenantId: 'default', args: [], flags: { person: name } };
    const terminal = { isPerson: () => true, ask: () => Promise.resolve(name) };
    expect((await runInProcess(() => forgetPersonCommand(command, terminal))).status).toBe(0);
    await w.end();
    expect(w.holding(name)).not.toEqual([]);
    await prompt(w, ASK);
    await w.end();
    expect(w.rows()).toEqual([]);
    expect(inHome(w, name)).toEqual([]);
  });

  it('takes the notes back at the end of the reply to the request', async () => {
    const w = chatWorld(options);
    w.say('user', RULE);
    await w.end();
    await w.hippo(['remember', 'my own queue is on port 56725672'], { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
    await prompt(w, ASK);
    await w.end('--close', 'notes');
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, options)).not.toMatch(/54325432|56725672/);
    expect(inHome(w, 'on port')).toHaveLength(2);
  });

  it('keeps a save of the tool at home when the person opens the chat again after a day', async () => {
    const w = chatWorld(options);
    await prompt(w, ASK);
    const dayAgo = Date.now() / 1000 - 26 * 3600;
    fs.utimesSync(path.join(homeRoot(w), 'sessions', 's1.private'), dayAgo, dayAgo);
    expect(await saveTool(w, { text: 'my own queue is on port 56725672' })).toContain('saved for you only');
    expect(w.rows()).toEqual([]);
    expect(inHome(w, 'my own queue')).toHaveLength(1);
  });

  it.each([[['--pin']], [['--observed']]])(
    'takes a note home that was saved by hand with %s and the tag secret',
    async (how) => {
      const w = chatWorld(options);
      const byHand = ['remember', 'the vault opens on port 54325432', ...how, '--tag', 'secret'];
      await w.hippo(byHand, { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
      expect(w.holding(FACT)).toHaveLength(1);
      expect(await prompt(w, ASK)).toContain(FOR_YOU);
      await w.end();
      expect(w.rows()).toEqual([]);
      expect(othersGet(w, options)).not.toContain('54325432');
      expect(inHome(w).map((row) => row.originProject)).toEqual([OF_BIRCH]);
    },
  );

  it('leaves an ordinary chat as it was', async () => {
    const w = chatWorld(options);
    expect(await prompt(w, RULE)).not.toContain('systemMessage');
    await w.end();
    expect(w.holding(FACT)).not.toEqual([]);
    expect(homeRows(w)).toEqual([]);
  });
});

describe('a private request beside git', () => {
  it('cleans the shared file when the chat ends, if another command read it at the first try', async () => {
    const options = { git: false, config: { sharedStore: true } };
    const w = chatWorld(options);
    await w.hippo(['remember', 'my own queue is on port 56725672'], { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
    const held = () => othersGet(w, options).includes('56725672');
    const reader = new DatabaseSync(path.join(w.root, 'hippo.db'), { readOnly: true });
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM memories').get();
      await prompt(w, ASK);
      await w.end('--close', 'notes');
      expect(w.rows()).toEqual([]);
      expect(held()).toBe(true);
    } finally {
      reader.close();
    }
    await w.end();
    expect(held()).toBe(false);
  });

  it('says how many notes hippo sync leaves at home, until the person saves them here', async () => {
    const w = chatWorld({});
    await prompt(w, ASK);
    const mine = 'my own database is on port 54325432';
    await w.hippo(['remember', mine], { env: { CLAUDE_CODE_SESSION_ID: 's1' } });
    const left = 'left 1 note in your home store, because nobody shared it';
    for (const more of [[], ['--cross-project']]) {
      expect((await w.hippo(['sync', ...more])).stderr).toContain(left);
    }
    expect(w.rows()).toEqual([]);
    await w.hippo(['remember', mine]);
    expect((await w.hippo(['sync'])).stderr).not.toContain('left 1 note');
  });

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b.c', ...args], { cwd, encoding: 'utf8' });

  it('says when git already holds a note that it takes back', async () => {
    const w = chatWorld();
    git(w.folder, 'init', '-q');
    w.say('user', RULE);
    await w.end();
    git(w.folder, 'add', '-A');
    git(w.folder, 'commit', '-q', '-m', 'notes');
    w.say('user', ASK);
    await w.end();
    expect(git(w.folder, 'status', '--porcelain')).toMatch(/^ D \.hippo\//m);
    const told = await lastSleep(w);
    expect(told).toContain('Git already holds');
    expect(told).toContain('birch');
    expect(told).not.toContain('54325432');
  });

  it('saves nothing when git can take the home store', async () => {
    const w = chatWorld();
    git(w.home, 'init', '-q');
    expect(await prompt(w, `${RULE} ${ASK}`)).toContain(NO_PLACE);
    await w.end();
    expect([...w.rows(), ...homeRows(w)]).toEqual([]);
  });

  it('saves nothing when the home store is a git checkout itself', async () => {
    const w = chatWorld();
    git(homeRoot(w), 'init', '-q');
    expect(await prompt(w, `${RULE} ${ASK}`)).toContain(NO_PLACE);
    await w.end();
    expect([...w.rows(), ...homeRows(w)]).toEqual([]);
  });

  it('leaves a private note from a folder with no project at home when the person runs hippo sync', async () => {
    const w = chatWorld();
    git(w.folder, 'init', '-q');
    const mine = { text: 'my own database is on port 54325432', personal: true };
    await saveTool(w, mine, { cwd: plainFolder(w) });
    expect(inHome(w).map((row) => row.originProject)).toEqual(['']);
    for (const more of [[], ['--cross-project']]) {
      expect((await w.hippo(['sync', ...more])).stderr).toContain('left 1 note in your home store');
    }
    expect(w.rows()).toEqual([]);
    expect(othersGet(w, {})).not.toContain('54325432');
  });

  it('still brings a promoted note into a project in git when the person runs hippo sync', async () => {
    const w = chatWorld();
    git(w.folder, 'init', '-q');
    await w.hippo(['remember', 'the queue is on port 56725672']);
    await w.hippo(['promote', w.rows()[0].id]);
    await w.hippo(['remember', 'my own database is on port 54325432', '--global']);
    fs.rmSync(w.root, { recursive: true });
    await w.hippo(['init']);
    expect((await w.hippo(['sync'])).stderr).toContain('left 1 note in your home store');
    expect(w.rows().map((row) => row.content)).toEqual(['the queue is on port 56725672']);
  });

  it('uses the home store when git ignores it', async () => {
    const w = chatWorld();
    git(w.home, 'init', '-q');
    fs.writeFileSync(path.join(w.home, '.gitignore'), '/.hippo/\n');
    expect(await prompt(w, `${RULE} ${ASK}`)).toContain(FOR_YOU);
    await w.end();
    expect(inHome(w)).toHaveLength(1);
  });
});

describe('a folder with no store', () => {
  const homeFor = (w: ChatWorld, sharedStore: boolean): void =>
    fs.writeFileSync(path.join(homeRoot(w), 'config.json'), JSON.stringify({ sharedStore }));

  it('gets no save of the tool after a private request when others read the home store', async () => {
    const w = chatWorld();
    homeFor(w, true);
    const cwd = plainFolder(w);
    const first = await saveTool(w, { text: 'my own queue is on port 56725672', personal: true }, { cwd });
    expect(first).toContain(NO_PLACE);
    expect(await saveTool(w, { text: 'my own database is on port 54325432' }, { cwd })).toContain(NO_PLACE);
    expect(homeRows(w)).toEqual([]);
  });

  it('leaves the notes of the other folders as they were after a private request in one', async () => {
    const w = chatWorld();
    const cwd = plainFolder(w);
    await saveTool(w, { text: 'my own queue is on port 56725672', personal: true }, { cwd });
    expect(await saveTool(w, { text: 'we build with pnpm 54325432' }, { cwd })).not.toContain('for this person only');
  });

  it('tells the agent about privacy only when others read the home store', async () => {
    const w = chatWorld();
    fs.rmSync(w.root, { recursive: true });
    homeFor(w, false);
    expect(await chatStart(w, 's1')).not.toContain('Kept for you only.');
    homeFor(w, true);
    expect(await chatStart(w, 's2')).toContain('Kept for you only.');
  });
});

describe('a store that one person reads', () => {
  it('holds no private note when the person shares it later', async () => {
    const w = chatWorld({ git: false });
    const told = await chatStart(w, 's1');
    w.say('user', RULE);
    w.say('user', 'solo preference, that one');
    // An agent answers with these words only when hippo told it to.
    w.say('assistant', told.includes('Kept for you only.') ? 'Done. Kept for you only.' : 'Done.');
    await w.end();
    fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify({ sharedStore: true }));
    expect(othersGet(w, { git: false })).not.toContain('54325432');
    expect(inHome(w)).toHaveLength(1);
  });
});

describe('the other saves of a private chat', () => {
  it('logs a failed tool call in the home store alone', async () => {
    const w = chatWorld();
    await prompt(w, ASK);
    await failedCommand(w);
    const logged = [w.root, homeRoot(w)].map((root) =>
      onHandle(root, (db) => db.prepare('SELECT session_id, outcome FROM failure_log').all()),
    );
    expect(logged).toEqual([[], [{ session_id: 's1', outcome: 'stored' }]]);
  });

  it('sends a compaction home', async () => {
    const [, options] = ROUTES[1]!;
    const w = chatWorld(options);
    await prompt(w, ASK);
    await compaction(w, 'the zebra service needs port 54325432', 'Rule: never start the gecko service before lunch');
    expect(othersGet(w, options)).not.toMatch(/zebra|gecko|between us/);
    expect(inHome(w, 'service').map((row) => row.originProject)).toEqual([OF_BIRCH, OF_BIRCH]);
    const resume = { hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: w.folder };
    const { stdout } = await w.hippo(['compact-resume'], { input: JSON.stringify(resume) });
    expect(stdout).toContain('between us');
  });

  it('sends the commands of the agent home', async () => {
    const w = chatWorld();
    await prompt(w, ASK);
    const env = { CLAUDE_CODE_SESSION_ID: 's1' };
    await w.hippo(['remember', 'the zebra service needs port 54325432'], { env });
    const said = path.join(w.home, 'said.txt');
    fs.writeFileSync(said, '- Decision: the okapi service moves to port 6000\n');
    await w.hippo(['capture', '--file', said], { env });
    expect(w.rows()).toEqual([]);
    expect(inHome(w, 'zebra').map((row) => row.originProject)).toEqual([OF_BIRCH]);
    expect(inHome(w, 'okapi').map((row) => row.originProject)).toEqual([OF_BIRCH]);
  });

  it('sends a save of the local tool home, until the person says to share it', async () => {
    const w = chatWorld();
    const first = await saveTool(w, { text: 'the zebra service needs port 54325432', personal: true });
    expect(first).toContain('nobody else can read it');
    expect(await saveTool(w, { text: 'the okapi service needs port 6000' })).toContain('saved for you only');
    expect(w.rows()).toEqual([]);
    expect(inHome(w, 'service needs').map((row) => row.originProject)).toEqual([OF_BIRCH, OF_BIRCH]);
    w.say('user', RULE);
    await w.end();
    expect(w.rows()).toEqual([]);
    await saveTool(w, { text: 'the lemur service needs port 7000', scope: 'open' });
    expect(w.holding('lemur')).toHaveLength(1);
  });

  it('sends a private save of the tool home from a folder with no store and no git', async () => {
    const w = chatWorld();
    const cwd = plainFolder(w);
    const answer = await saveTool(w, { text: 'the zebra service needs port 54325432', personal: true }, { cwd });
    expect(answer).toContain('nobody else can read it');
    expect(inHome(w, 'zebra')).toHaveLength(1);
  });

  it('finds a private save again in a shared folder, as the tool says', async () => {
    const w = chatWorld({ git: false, config: { sharedStore: true } });
    const answer = await saveTool(w, { text: 'the zebra service needs port 54325432', personal: true });
    expect(answer).toContain('`hippo recall <words> --global` finds it');
    expect((await w.hippo(['recall', 'zebra service port', '--global'])).stdout).toContain('needs port 54325432');
  });

  it('refuses to save a private chat by hand', async () => {
    const w = chatWorld();
    await prompt(w, RULE);
    await prompt(w, ASK);
    const chat = path.join(w.home, 's1.jsonl');
    fs.copyFileSync(path.join(w.home, 'chat.jsonl'), chat);
    const { stdout } = await w.hippo(['capture', '--last-session', '--transcript', chat]);
    expect(stdout).toContain('for you only');
    expect([...w.rows(), ...homeRows(w)]).toEqual([]);
  });

  it('tells no person that a chat is private when hippo could not note it', async () => {
    const w = chatWorld();
    fs.rmSync(path.join(homeRoot(w), 'sessions'), { recursive: true, force: true });
    fs.writeFileSync(path.join(homeRoot(w), 'sessions'), 'no folder');
    expect(await prompt(w, ASK)).not.toContain(FOR_YOU);
  });

  it('sends a Codex chat home', async () => {
    const w = chatWorld();
    const codexHome = path.join(w.home, '.codex');
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const said = [RULE, ASK].map((text) => ({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    }));
    const lines = [{ type: 'session_meta', payload: { id: 's1', cwd: w.folder } }, ...said];
    const rollout = path.join(codexHome, 'sessions', 'rollout-s1.jsonl');
    fs.writeFileSync(rollout, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), `${JSON.stringify({ session_id: 's1' })}\n`);
    const log = path.join(w.home, 'end.log');
    await w.hippo(['__codex-session-end-worker', '--codex-home', codexHome, '--log-file', log]);
    expect(w.rows()).toEqual([]);
    expect(inHome(w).map((row) => row.originProject)).toEqual([OF_BIRCH]);
  });
});
