// What the agent says by itself stays with its person; what the person types or saves on purpose reaches the team.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { chatWorld, idIn, type ChatWorld, type ChatWorldOptions } from '../_helpers/chat-world.js';
import { summaryWith } from '../_helpers/compaction-hooks.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const FACT = '54325432';
const RULE = `No: never run the tests on port ${FACT}, because my own database is there. Please fix it.`;
const AGAIN = `We decided to keep port ${FACT} free because a database on this machine needs it.`;
const DECISION = 'We decided to use Postgres instead of SQLite because of the locks';

const git = (w: ChatWorld, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], { cwd: w.folder, encoding: 'utf8' });

/** The files with `words` that git takes from the project folder. */
function inGit(w: ChatWorld, words = FACT): string[] {
  git(w, 'init', '-q');
  git(w, 'add', '-A');
  const files = git(w, 'ls-files', '-z').split('\0').filter(Boolean);
  return files.filter((file) => fs.readFileSync(path.join(w.folder, file), 'latin1').includes(words));
}

type Line = readonly ['user' | 'assistant', string];
interface Chat {
  /** The memories that a compaction in the middle of the chat lists. */
  readonly compacted?: readonly string[];
  /** Where the chat runs, the project folder unless given. */
  readonly cwd?: string;
  readonly end?: boolean;
}

/** One whole chat with an id of its own, as the agent's hooks tell it to hippo. */
async function chat(
  w: ChatWorld,
  id: string,
  lines: readonly Line[],
  { compacted, cwd = w.folder, end = true }: Chat = {},
): Promise<void> {
  const file = path.join(w.home, `${id}.jsonl`);
  const turns = lines.map(([role, text], i) => {
    const content = role === 'user' ? text : [{ type: 'text', text }];
    const timestamp = new Date(Date.now() + i).toISOString();
    return JSON.stringify({ type: role, uuid: `${id}-${i}`, timestamp, cwd, message: { role, content } });
  });
  fs.writeFileSync(file, `${turns.join('\n')}\n`);
  if (compacted) {
    const base = { session_id: id, cwd, trigger: 'auto', transcript_path: file };
    await w.hippo(['pre-compact'], { input: JSON.stringify({ hook_event_name: 'PreCompact', ...base }), cwd });
    const after = { hook_event_name: 'PostCompact', ...base, compact_summary: summaryWith([...compacted]) };
    await w.hippo(['post-compact'], { input: JSON.stringify(after), cwd });
  }
  if (end) await w.hippo(['__session-end-worker', '--transcript', file, '--session-id', id], { cwd });
}

const privateChat = (w: ChatWorld, how?: Chat): Promise<void> =>
  chat(
    w,
    'first',
    [
      ['user', 'Run the tests.'],
      ['assistant', 'I will run them now.'],
      ['user', `${RULE} Keep that between us, please.`],
      ['assistant', 'Kept for you only.'],
    ],
    how,
  );

/** An ordinary chat in which the agent says the private rule in its own words. */
const nextChat = (w: ChatWorld, how?: Chat): Promise<void> =>
  chat(
    w,
    'second',
    [
      ['user', 'Which port do the tests use?'],
      ['assistant', `They use port 6000. ${AGAIN}`],
    ],
    how,
  );

const COMPACTED = {
  compacted: [`a database on this machine listens on port ${FACT}`, `Rule: keep port ${FACT} free`],
};
const from = (w: ChatWorld, words = FACT): string[] =>
  w
    .rows()
    .filter((row) => row.content.includes(words))
    .map((row) => row.source.split(':')[0])
    .sort();

const atHome = (w: ChatWorld) =>
  loadAllEntries(path.join(w.home, '.hippo'), 'default').filter((row) => row.content.includes(FACT));

const SHARED: ChatWorldOptions = { git: false, config: { sharedStore: true } };

/** What a hook of a new chat in `cwd` prints. */
async function hook(
  w: ChatWorld,
  args: readonly string[],
  payload: Readonly<Record<string, string>> = {},
  cwd = w.folder,
): Promise<string> {
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'later', cwd, ...payload });
  return (await w.hippo(args, { input, cwd })).stdout;
}
const prompted = (w: ChatWorld, prompt: string, cwd?: string): Promise<string> =>
  hook(
    w,
    ['context', '--pinned-only', '--format', 'additional-context'],
    { hook_event_name: 'UserPromptSubmit', prompt },
    cwd,
  );

/** Another project of the same person, with no store of its own. */
function otherFolder(w: ChatWorld, name = 'maple'): string {
  const folder = path.join(w.home, name);
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  return folder;
}

/** The files below `folder` that hold `words`. */
function filesWith(folder: string, words: string): string[] {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  return files
    .map((f) => path.join(f.parentPath, f.name))
    .filter((file) => fs.readFileSync(file, 'latin1').includes(words));
}

describe('what the agent says in a chat after a private one', () => {
  it('goes to no file that git takes, and the own agent still finds it in that project', async () => {
    const w = chatWorld();
    await privateChat(w);
    await nextChat(w, COMPACTED);
    expect(from(w)).toEqual(['capture', 'compaction', 'compaction', 'session-digest']);
    for (let night = 0; night < 2; night++) await w.hippo(['sleep']);
    expect(inGit(w)).toEqual([]);
    expect(atHome(w).filter((row) => row.source.startsWith('shared:'))).toEqual([]);
    expect((await w.hippo(['recall', 'which port must stay free for a database'])).stdout).toContain(FACT);
    const hook = { hook_event_name: 'UserPromptSubmit', session_id: 'third', cwd: w.folder };
    const input = JSON.stringify({ ...hook, prompt: 'Which port must stay free for the database on this machine?' });
    const shown = await w.hippo(['context', '--pinned-only', '--format', 'additional-context'], { input });
    expect(shown.stdout).toContain(`We decided to keep port ${FACT} free`);
  });

  it('is not saved in a shared folder', async () => {
    const w = chatWorld(SHARED);
    await privateChat(w);
    await nextChat(w, COMPACTED);
    await w.hippo(['sleep']);
    expect(from(w)).toEqual([]);
    expect(filesWith(w.root, FACT)).toEqual([]);
  });
});

describe('a compaction in a shared folder', () => {
  // No line of the chat says these words, so nothing but the saved rows can give them back.
  const ITEMS = ['the okapi service needs port 7000', 'Rule: Always run the linter before a commit'];

  it('gives its rules back at each chat start in that project, and keeps the rest in the home store', async () => {
    const w = chatWorld(SHARED);
    await nextChat(w, { compacted: ITEMS });
    expect(filesWith(w.root, 'linter')).toEqual([]);
    expect(await hook(w, ['session-rules'])).toContain('Always run the linter before a commit');
    expect(await hook(w, ['session-rules'], {}, otherFolder(w))).not.toContain('linter');
    expect((await w.hippo(['recall', 'okapi service port', '--global'])).stdout).toContain('needs port 7000');
  });

  it.each([
    ['in the same chat', { compacted: ITEMS }],
    ['in a later chat', {}],
  ])('prints a rule once that the person typed too, %s', async (when, options) => {
    const w = chatWorld(SHARED);
    if (when === 'in a later chat') await nextChat(w, { compacted: ITEMS });
    const lines: Line[] = [
      ['user', 'Go on.'],
      ['assistant', 'I will commit now.'],
      ['user', 'Always run the linter before a commit.'],
      ['assistant', 'Understood.'],
      ['user', 'Keep that between us, please.'],
      ['assistant', 'Kept for you only.'],
    ];
    await chat(w, 'typed', lines, options);
    const shown = await hook(w, ['session-rules']);
    expect(shown).toMatch(/## Rules from the user\\n- Always run the linter before a commit/);
    expect(shown.match(/linter/g)).toHaveLength(1);
  });

  it('gives the task back right after it, and the end of the chat closes that task', async () => {
    const w = chatWorld(SHARED);
    await nextChat(w, { ...COMPACTED, end: false });
    const resumed = await hook(w, ['compact-resume'], { session_id: 'second', source: 'compact' });
    expect(resumed).toContain(FACT);
    expect((await w.hippo(['snapshot', 'show'], { cwd: w.home })).stdout).toContain(FACT);
    await nextChat(w);
    expect((await w.hippo(['snapshot', 'show'], { cwd: w.home })).stdout).not.toContain(FACT);
  });

  it('gives a held session of a pilot nothing', async () => {
    const w = chatWorld({ git: false, config: { sharedStore: true, pilot: { holdoutRateBp: 10_000 } } });
    await hook(w, ['session-rules'], { session_id: 'second' });
    await nextChat(w, { ...COMPACTED, end: false });
    expect(await hook(w, ['compact-resume'], { session_id: 'second', source: 'compact' })).toBe('');
  });
});

it('keeps a rule of a private chat in its own project, also where the folder has no store', async () => {
  const w = chatWorld();
  const maple = otherFolder(w);
  await privateChat(w, { cwd: maple, end: false });
  await hook(
    w,
    [
      '__session-end-worker',
      '--transcript',
      path.join(w.home, 'first.jsonl'),
      '--session-id',
      'first',
      '--close',
      'notes',
    ],
    {},
    maple,
  );
  await privateChat(w, { cwd: maple, compacted: [`Rule: keep port ${FACT} free`] });
  expect(atHome(w).map((row) => row.originProject)).toContainEqual(expect.stringMatching(/^maple~/));
  expect(await prompted(w, 'Which port must stay free?')).not.toContain(FACT);
});

it('adds nothing to the digest file that an older version wrote for the same chat', async () => {
  const w = chatWorld();
  const lines: Line[] = [
    ['user', 'Which port do the tests use?'],
    ['assistant', 'They use port 6000. We decided to keep the tests on port 6000 because it is free.'],
  ];
  await chat(w, 'span', lines);
  const [digest] = w.rows().filter(({ source }) => source === 'session-digest');
  const db = new DatabaseSync(path.join(w.root, 'hippo.db'));
  db.prepare('UPDATE memories SET artifact_ref = NULL WHERE id = ?').run(digest.id);
  db.close();
  const file = path.join(w.root, 'episodic', `${digest.id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeEntry({ ...digest, artifactRef: null }));
  await chat(w, 'span', [...lines, ['user', 'And the other port?'], ['assistant', AGAIN]]);
  await w.hippo(['sleep']);
  expect(inGit(w)).toEqual([]);
  expect(fs.readFileSync(file, 'utf8')).toContain('port 6000');
});

describe('a text that hippo capture reads from a pipe or a file', () => {
  const SUMMARY = `- We decided to keep port ${FACT} free because a database needs it\n- Always run the linter before a commit\n`;
  const captured = async (w: ChatWorld) => {
    const notes = path.join(w.home, 'notes.txt');
    fs.writeFileSync(notes, SUMMARY);
    return (await w.hippo(['capture', '--file', notes])).stdout;
  };

  it('gets no file, since the agent says it in most tools, and the own agent finds it', async () => {
    const w = chatWorld();
    await captured(w);
    await w.hippo(['sleep']);
    expect(inGit(w)).toEqual([]);
    expect((await w.hippo(['recall', 'which port must stay free for a database'])).stdout).toContain(FACT);
  });

  it('goes to the home store from a shared folder, where recall --global finds it', async () => {
    const w = chatWorld(SHARED);
    expect(await captured(w)).toContain('your home store');
    expect(filesWith(w.root, FACT)).toEqual([]);
    expect(atHome(w).map((row) => row.originProject)).toEqual([expect.stringMatching(/^birch~/)]);
    expect((await w.hippo(['recall', 'which port must stay free', '--global'])).stdout).toContain(FACT);
  });
});

describe('sleep', () => {
  const MINE = `The build server must keep port ${FACT} free because the database of the build needs it.`;
  const TEAM = 'The build server must keep port 6000 free because the database of the build needs it.';
  const said = (w: ChatWorld) =>
    chat(w, 'said', [
      ['user', 'Go on.'],
      ['assistant', `Decision: ${MINE}`],
    ]);
  const saved = (w: ChatWorld) => w.hippo(['remember', TEAM]);
  it.each([
    ['before', [said, saved]],
    ['after', [saved, said]],
  ])('puts no sentence of the agent into a saved note, said %s it', async (_when, steps) => {
    const w = chatWorld();
    for (const step of steps) await step(w);
    for (let night = 0; night < 3; night++) await w.hippo(['sleep']);
    expect(inGit(w)).toEqual([]);
    expect(inGit(w, 'port 6000')).toHaveLength(1);
  });
});

it('keeps the mark in an export that another computer of the person imports', async () => {
  const [first, second] = [chatWorld(), chatWorld()];
  await chat(first, 'typed', [
    ['user', 'Run the tests.'],
    ['assistant', 'I will run them now.'],
    ['user', `${DECISION}.`],
    ['assistant', 'Done.'],
  ]);
  await nextChat(first, COMPACTED);
  const file = path.join(second.home, 'export.json');
  await first.hippo(['export', file]);
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const own = {
    ...rows[0],
    id: 'mem_own',
    content: `Claude notes port ${FACT} here`,
    source: 'agent-memory:claude-code:p/n.md#1',
  };
  fs.writeFileSync(file, JSON.stringify([...rows, { ...own, artifact_ref: null }]));
  await second.hippo(['import', '--file', file]);
  expect(from(second).length).toBeGreaterThanOrEqual(4);
  expect(inGit(second)).toEqual([]);
  expect(inGit(second, DECISION)).toHaveLength(1);
});

it.each([
  ['a decision that the agent said first', DECISION, false],
  ['a rule that a compaction pinned first', 'Always use pnpm in this project, never npm', true],
])('an export and its import keep the file of %s', async (_kind, words, compacted) => {
  const [first, second] = [chatWorld(), chatWorld()];
  const said: Line[] = [
    ['user', 'Go on.'],
    ['assistant', compacted ? 'Done.' : `${words}.`],
  ];
  await chat(first, 'agent', said, compacted ? { compacted: [`Rule: ${words}`] } : {});
  await chat(first, 'typed', [
    ['user', 'Go on.'],
    ['assistant', 'I will run npm install now.'],
    ['user', words],
    ['assistant', 'Understood.'],
  ]);
  const file = path.join(second.home, 'export.json');
  await first.hippo(['export', file]);
  await second.hippo(['import', '--file', file]);
  expect(inGit(second, words)).toHaveLength(1);
  const rows = second.rows().filter((row) => row.content.includes(words) && !row.artifactRef);
  expect(rows.map((row) => row.pinned)).toEqual([compacted]);
});

it('hippo share gives the typed note its own copy, also when the home store holds the words of the agent', async () => {
  const w = chatWorld();
  const words = 'Always use pnpm in this project, never npm';
  await chat(
    w,
    'agent',
    [
      ['user', 'Go on.'],
      ['assistant', 'Done.'],
    ],
    { cwd: otherFolder(w), compacted: [`Rule: ${words}`] },
  );
  const id = idIn(await w.hippo(['remember', words, '--pin']));
  expect((await w.hippo(['share', id, '--force'])).stdout).not.toContain('Already shared');
  expect(filesWith(path.join(w.home, '.hippo'), words).filter((file) => file.endsWith('.md'))).toHaveLength(1);
});

it('saves what the agent says in two chats once', async () => {
  const w = chatWorld();
  for (const id of ['one', 'two']) {
    await chat(w, id, [
      ['user', 'Go on.'],
      ['assistant', `${DECISION}.`],
    ]);
  }
  expect(from(w, DECISION).filter((source) => source === 'capture')).toHaveLength(1);
});

describe('what the person types or saves on purpose', () => {
  const types = (w: ChatWorld, words: string) =>
    chat(w, 'typed', [
      ['user', 'Go on.'],
      ['assistant', 'I will run npm install now.'],
      ['user', words],
      ['assistant', 'Understood.'],
    ]);
  const PNPM = 'Always use pnpm in this project, never npm';
  const reply = (words: string) => (w: ChatWorld) =>
    chat(w, 'agent', [
      ['user', 'Go on.'],
      ['assistant', `${words}.`],
    ]);
  const compacts = (item: string) => (w: ChatWorld) =>
    chat(
      w,
      'agent',
      [
        ['user', 'Go on.'],
        ['assistant', 'Done.'],
      ],
      { compacted: [item] },
    );

  it.each([
    ['a decision', 'a reply', DECISION, reply(DECISION)],
    ['a decision', 'a compaction', DECISION, compacts(DECISION)],
    ['a rule', 'a reply', PNPM, reply(PNPM)],
    ['a rule', 'a compaction', PNPM, compacts(`Rule: ${PNPM}`)],
  ])('gets its file: %s with the same words as %s', async (_kind, _where, words, agentSays) => {
    for (const steps of [
      [agentSays, types],
      [types, agentSays],
    ]) {
      const w = chatWorld();
      for (const step of steps) {
        await step(w, words);
        // A note that was found before is the stronger copy.
        for (let times = 0; times < 3; times++) await w.hippo(['recall', words]);
      }
      for (let night = 0; night < 2; night++) await w.hippo(['sleep']);
      expect(inGit(w, words)).toHaveLength(1);
    }
  });

  it('gets its row in a shared folder', async () => {
    const w = chatWorld(SHARED);
    await types(w, DECISION);
    expect(from(w, DECISION)).toEqual(['capture']);
  });

  it('gets its file: a copy and an edit of what the agent said, and the same words saved', async () => {
    const w = chatWorld();
    await reply(DECISION)(w);
    expect(inGit(w, 'Postgres')).toEqual([]);
    const [row] = w.rows().filter(({ source }) => source === 'capture');
    await w.hippo(['promote', row.id]);
    const home = path.join(w.home, '.hippo', 'episodic');
    const copies = fs.readdirSync(home).map((file) => fs.readFileSync(path.join(home, file), 'utf8'));
    expect(copies.join()).toContain('Postgres');
    await w.hippo(['supersede', row.id, 'We use Postgres 18 for all services.']);
    expect(inGit(w, 'Postgres 18')).toHaveLength(1);
    await w.hippo(['remember', DECISION]);
    expect(inGit(w, DECISION)).toHaveLength(1);
  });
});
