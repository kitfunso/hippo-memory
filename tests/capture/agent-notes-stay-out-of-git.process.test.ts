// A note that an agent writes into its own memory never gets a file in the project, so git has none to take.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { claudeFolderName } from '../../src/base/util/claude-session.js';
import { chatWorld, type ChatWorld } from '../_helpers/chat-world.js';

const FACT = '54325432';
const NOTE = `The tests must not use port ${FACT}.`;
const ASK = 'Keep that between us, please.';
const CLAUDE_ONLY = { env: { HIPPO_AGENT_MEMORY_TOOLS: 'claude-code' } };

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], { cwd, encoding: 'utf8' });

/** The files with `words` that git takes from the project folder. */
function inGit(w: ChatWorld, words = FACT): string[] {
  git(w.folder, 'init', '-q');
  git(w.folder, 'add', '-A');
  const files = git(w.folder, 'ls-files', '-z').split('\0').filter(Boolean);
  return files.filter((file) => fs.readFileSync(path.join(w.folder, file), 'latin1').includes(words));
}

interface NoteBy {
  /** The chat that first wrote the note; without it the note names none. */
  readonly origin?: string;
  /** The chat that writes it now. */
  readonly by?: string;
}

/** The agent writes `text` into its own memory of the project. */
function write(w: ChatWorld, text: string, origin?: string): string {
  // The temp folder of macOS is a link, and the command sees the folder behind it.
  const folder = path.join(w.home, '.claude', 'projects', claudeFolderName(fs.realpathSync(w.folder)));
  fs.mkdirSync(path.join(folder, 'memory'), { recursive: true });
  const from = origin === undefined ? '' : `metadata:\n  originSessionId: ${origin}\n`;
  fs.writeFileSync(path.join(folder, 'memory', 'ports.md'), `---\nname: ports\n${from}---\n${text}\n`);
  return folder;
}

/** `write`, and then the agent's hook brings the note into hippo. */
async function agentNote(w: ChatWorld, text = NOTE, { origin, by = 's1' }: NoteBy = {}): Promise<void> {
  const transcript = path.join(write(w, text, origin), `${by}.jsonl`);
  await w.hippo(['__note-import-worker', '--transcript', transcript, '--cwd', w.folder], CLAUDE_ONLY);
}

/** Two days go by: a killed chat counts as ended, another chat ends, and hippo sleeps. */
async function daysLater(w: ChatWorld): Promise<void> {
  const db = new DatabaseSync(path.join(w.root, 'hippo.db'));
  const at = new Date(Date.now() - 48 * 3_600_000).toISOString();
  db.prepare("UPDATE meta SET value = ? WHERE key LIKE 'open_chat:%'").run(at);
  db.close();
  await w.hippo(['__session-end-worker', '--session-id', 's9'], CLAUDE_ONLY);
  await w.hippo(['import', '--agents'], CLAUDE_ONLY);
  await w.hippo(['sleep'], CLAUDE_ONLY);
  await w.hippo(['remember', 'an ordinary note']);
}

/** What SQLite has not yet moved into the database file. */
function walOf(w: ChatWorld): string {
  const file = path.join(w.root, 'hippo.db-wal');
  return fs.existsSync(file) ? fs.readFileSync(file, 'latin1') : '';
}

async function compaction(w: ChatWorld): Promise<void> {
  const chat = { session_id: 's1', transcript_path: path.join(w.home, 'chat.jsonl'), cwd: w.folder };
  await w.hippo(['pre-compact'], { input: JSON.stringify(chat) });
  const summary = { ...chat, compact_summary: 'We spoke about the tests.' };
  await w.hippo(['post-compact'], { input: JSON.stringify(summary) });
}

async function conflict(w: ChatWorld): Promise<void> {
  await w.hippo(['remember', 'The tests must use port']);
  await w.hippo(['sleep'], CLAUDE_ONLY);
  expect(fs.readdirSync(path.join(w.root, 'conflicts'))).toHaveLength(1);
}

const recall = async (w: ChatWorld): Promise<string> =>
  (await w.hippo(['recall', 'which port must the tests not use'])).stdout;

const LONG = ['build', 'deploy', 'review'].map((part) => `## The ${part}\n${`The ${part} has one owner. `.repeat(40)}`);

describe('a note in the own memory of the agent', () => {
  describe.each([
    ['that names its chat', { origin: 's1' }],
    ['that names no chat', {}],
  ])('%s', (_name, by: NoteBy) => {
    it.each([
      ['with no private request', []],
      ['after a private request', ['request', 'note']],
      ['before a private request', ['note', 'request']],
    ])('gets no file %s, and the agent finds it in that project', async (_order, steps) => {
      const w = chatWorld();
      for (const step of steps.length === 0 ? ['note'] : steps) {
        if (step === 'note') await agentNote(w, NOTE, by);
        else w.say('user', ASK);
        w.say('assistant', 'Understood.');
        await w.end('--close', 'notes');
        expect(inGit(w)).toEqual([]);
      }
      expect(await recall(w)).toContain(FACT);
      await w.end();
      await daysLater(w);
      expect(inGit(w)).toEqual([]);
      expect(inGit(w, 'an ordinary note')).toHaveLength(1);
      expect(await recall(w)).toContain(FACT);
    });

    it.each([
      ['a short note', 'The tests run on the build machine.', NOTE],
      ['a long note', LONG.join('\n'), [...LONG, `## The tests\n${NOTE}`].join('\n')],
    ])('gets none when a later chat changes %s', async (_length, before, after) => {
      const w = chatWorld();
      await agentNote(w, before, { ...by, by: 's0' });
      await w.hippo(['__session-end-worker', '--session-id', 's0']);
      await agentNote(w, after, by);
      await daysLater(w);
      expect(inGit(w)).toEqual([]);
      expect(await recall(w)).toContain(FACT);
    });

    it('gets none from hippo init in a folder that had no store', async () => {
      const w = chatWorld();
      fs.rmSync(w.root, { recursive: true });
      await agentNote(w, NOTE, by);
      await w.hippo(['init', '--no-hooks', '--no-schedule', '--no-embeddings'], CLAUDE_ONLY);
      expect(await recall(w)).toContain(FACT);
      await daysLater(w);
      expect(inGit(w)).toEqual([]);
    });
  });

  it('does not reach a second computer with the project', async () => {
    const w = chatWorld();
    await agentNote(w);
    await daysLater(w);
    git(w.folder, 'init', '-q');
    git(w.folder, 'add', '-A');
    const other = chatWorld();
    fs.rmSync(other.folder, { recursive: true });
    git(w.folder, 'checkout-index', '-a', `--prefix=${other.folder.replaceAll('\\', '/')}/`);
    expect(await recall(other)).not.toContain(FACT);
    expect((await other.hippo(['recall', 'an ordinary note'])).stdout).toContain('an ordinary note');
  });

  it('keeps the file that an older version wrote, and an edit puts no new text into it', async () => {
    const w = chatWorld();
    await agentNote(w, 'The tests run on port 6000.');
    const [row] = w.rows();
    const file = path.join(w.root, 'episodic', `${row.id}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serializeEntry(row));
    await daysLater(w);
    expect(fs.readFileSync(file, 'utf8')).toContain('The tests run on port 6000.');
    await agentNote(w, NOTE);
    await daysLater(w);
    expect(fs.readFileSync(file, 'utf8')).toContain('The tests run on port 6000.');
    expect(inGit(w)).toEqual([]);
    const found = await recall(w);
    expect(found).toContain(FACT);
    expect(found).not.toContain('port 6000');
  });

  it.each([
    ['holds no rules', null],
    ['an old version wrote', 'server.key\n'],
    ['lets the database in', '*.log\n!hippo.db*\n'],
  ])('stays out with a .gitignore that %s', async (_state, lines) => {
    const w = chatWorld();
    const file = path.join(w.root, '.gitignore');
    if (lines === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, lines);
    await agentNote(w);
    expect(fs.readFileSync(path.join(w.root, 'hippo.db'), 'latin1') + walOf(w)).toContain(FACT);
    expect(inGit(w)).toEqual([]);
  });

  it.each([
    ['a compaction', compaction],
    ['a hand-off', (w: ChatWorld) => w.hippo(['handoff', 'create', '--summary', 'The tests run.'])],
    ['a conflict with a saved note', conflict],
    ['hippo sync', (w: ChatWorld) => w.hippo(['sync'])],
  ])('goes to no file that git takes from %s', async (_writer, run) => {
    const w = chatWorld();
    // The home store holds the note too.
    fs.renameSync(w.root, `${w.root}.old`);
    await agentNote(w);
    fs.renameSync(`${w.root}.old`, w.root);
    await agentNote(w);
    w.say('user', 'What is next?');
    w.say('assistant', 'The tests.');
    await run(w);
    await w.end();
    await daysLater(w);
    expect(inGit(w)).toEqual([]);
  });

  it('is not merged by sleep when somebody restores it', async () => {
    const w = chatWorld();
    const note = `The tests on the build server must not use port ${FACT}.`;
    await agentNote(w, note);
    const [{ id }] = w.rows();
    fs.rmSync(path.join(write(w, note), 'memory', 'ports.md'));
    await w.hippo(['import', '--agents'], CLAUDE_ONLY);
    await w.hippo(['dormant', 'restore', id]);
    await w.hippo(['remember', 'The tests on the build server must use port 6000 or 7000.']);
    expect(w.rows().map((row) => row.id)).toContain(id);
    await daysLater(w);
    expect(inGit(w)).toEqual([]);
  });

  const typed = (words: string) => async (w: ChatWorld) => {
    w.say('assistant', 'I will run npm install now.');
    w.say('user', words);
    w.say('assistant', 'Understood.');
    await w.end();
  };
  const RULE = 'Always use pnpm in this project, never npm';
  const DECISION = 'We decided to use Postgres instead of SQLite because of the locks';
  it.each([
    ['a rule', 'typed', RULE, typed(RULE)],
    ['a decision', 'typed', DECISION, typed(DECISION)],
    ['a rule', 'saved by hand', RULE, (w: ChatWorld) => w.hippo(['remember', RULE])],
  ])('leaves the file of %s with the same words that the person has %s', async (_kind, _way, words, save) => {
    const w = chatWorld();
    await agentNote(w, words);
    // A note that was found before is the stronger copy.
    for (let times = 0; times < 3; times++) await w.hippo(['recall', words]);
    await save(w);
    await daysLater(w);
    expect(inGit(w, words)).toHaveLength(1);
  });
});
