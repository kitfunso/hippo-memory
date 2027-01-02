// In a project in git, a note gets its file only when its chat has ended: git can take a file before the person
// says that the chat is private.
import { afterEach, describe, expect, it, vi } from 'vitest';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chatWorld, type ChatWorld, idIn } from '../_helpers/chat-world.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const RULE = 'No: never run the tests on port 54325432, because my own database is there. Please fix it.';
const FACT = '54325432';
const ASK = 'Keep that between us, please.';
const IN_CHAT = { env: { CLAUDE_CODE_SESSION_ID: 's1' } };

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

/** The note files that git can take, each as `<name>` and its text. */
function noteFiles(w: ChatWorld): string[] {
  return ['episodic', 'semantic', 'trace'].flatMap((layer) => {
    const dir = path.join(w.root, layer);
    const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    return names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
  });
}
const filesWith = (w: ChatWorld, words = FACT) => noteFiles(w).filter((text) => text.includes(words));

/** A rule that the person typed, saved at the end of the reply. The chat goes on. */
async function ruleInChat(w: ChatWorld): Promise<void> {
  w.say('assistant', 'The tests run on port 54325432.');
  w.say('user', RULE);
  w.say('assistant', 'I moved the tests to another port.');
  await w.end('--close', 'notes');
  expect(w.holding(FACT)).not.toEqual([]);
}

/** Makes every open chat of the store `hours` older. */
function chatsQuietFor(w: ChatWorld, hours: number): void {
  const db = new DatabaseSync(path.join(w.root, 'hippo.db'));
  const at = new Date(Date.now() - hours * 3_600_000).toISOString();
  db.prepare("UPDATE meta SET value = ? WHERE key LIKE 'open_chat:%'").run(at);
  db.close();
}

/** Another chat of the project comes to the end of a reply. */
async function anotherChat(w: ChatWorld): Promise<void> {
  const chat = path.join(w.home, 'other.jsonl');
  const line = { type: 'user', message: { role: 'user', content: 'What is the time in the office of the bank?' } };
  fs.appendFileSync(chat, `${JSON.stringify(line)}\n`);
  await w.hippo(['__session-end-worker', '--transcript', chat, '--session-id', 's2', '--close', 'notes']);
}

describe('the file of a note', () => {
  it('comes when the chat ends, with no word of an open chat before', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    await w.hippo(['remember', 'the queue is on port 56725672'], IN_CHAT);
    expect(noteFiles(w)).toEqual([]);
    await w.end();
    expect(filesWith(w)).not.toEqual([]);
    expect(filesWith(w, '56725672')).toHaveLength(1);
  });

  it('is never written when the request comes a message after the rule', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    w.say('user', ASK);
    w.say('assistant', 'Understood.');
    expect(noteFiles(w)).toEqual([]);
    await w.end('--close', 'notes');
    expect(noteFiles(w)).toEqual([]);
    await w.end();
    expect(filesWith(w)).toEqual([]);
    const home = loadAllEntries(path.join(w.home, '.hippo'), 'default');
    expect(home.filter((row) => row.content.includes(FACT))).toHaveLength(1);
  });

  it('comes at once for a note that no chat saved', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', 'the queue is on port 56725672']));
    expect(filesWith(w, id)).toHaveLength(1);
  });

  it('waits again when the chat goes on after its end, and the older files stay as they are', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    await w.end();
    const before = filesWith(w).length;
    await w.hippo(['remember', 'the queue is on port 56725672'], IN_CHAT);
    expect(filesWith(w, '56725672')).toEqual([]);
    expect(filesWith(w)).toHaveLength(before);
    await w.end();
    expect(filesWith(w, '56725672')).toHaveLength(1);
  });

  it('comes at once when somebody replaces a note of a chat that has ended', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', 'the queue is on port 56725672'], IN_CHAT));
    await w.end();
    await w.hippo(['supersede', id, 'the queue is on port 56725673']);
    expect(filesWith(w, '56725673')).toHaveLength(1);
  });

  it('comes at once for a copy that a person shares into the project', async () => {
    const w = chatWorld();
    const here = { CLAUDE_CODE_SESSION_ID: 's2', HIPPO_HOME: path.join(w.home, '.hippo') };
    const words = 'the okapi service needs port 6000 on the build machine';
    const id = idIn(await w.hippo(['remember', words, '--global'], { env: here }));
    const db = new DatabaseSync(path.join(w.home, '.hippo', 'hippo.db'));
    db.prepare("UPDATE memories SET source = 'shared:birch:1' WHERE id = ?").run(id);
    db.close();
    await w.hippo(['sync']);
    expect(filesWith(w, words)).toHaveLength(1);
  });

  it('is not made for a note that a sleep would build from an open chat', async () => {
    const w = chatWorld();
    const words = 'the okapi service needs port 6000 on the build machine and a warm cache';
    await w.hippo(['remember', `${words} today`], IN_CHAT);
    await w.hippo(['remember', `${words} always`], { env: { CLAUDE_CODE_SESSION_ID: 's2' } });
    await w.hippo(['sleep']);
    expect(noteFiles(w)).toEqual([]);
    expect(w.rows()).toHaveLength(2);
  });
});

describe('a note is not lost', () => {
  it('when the chat is killed: a day later the next save of the project writes the file', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    chatsQuietFor(w, 23);
    await anotherChat(w);
    expect(filesWith(w)).toEqual([]);
    chatsQuietFor(w, 25);
    await anotherChat(w);
    expect(filesWith(w)).not.toEqual([]);
  });

  it('when the chat is killed: a day later the daily sleep makes the file due', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    chatsQuietFor(w, 25);
    await w.hippo(['sleep', '--dry-run']);
    await w.hippo(['last-sleep']);
    expect(filesWith(w)).toEqual([]);
    await w.hippo(['sleep']);
    await w.hippo(['remember', 'an ordinary note']);
    expect(filesWith(w)).not.toEqual([]);
  });

  it('when a chat goes on after that day: a request still sends its notes home', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    chatsQuietFor(w, 25);
    await anotherChat(w);
    expect(filesWith(w)).not.toEqual([]);
    w.say('user', 'No: never call the vault on port 56725672, because it is mine. Please fix it.');
    w.say('assistant', 'I changed the port.');
    await w.end('--close', 'notes');
    expect(filesWith(w, '56725672')).toEqual([]);
    w.say('user', ASK);
    w.say('assistant', 'Understood.');
    await w.end();
    expect([...w.holding(FACT), ...w.holding('56725672')]).toEqual([]);
    expect(noteFiles(w)).toEqual([]);
  });

  it('when the disk is full or the computer stops at the end: the next command writes the file', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    const write = nodeFs.writeFileSync;
    vi.spyOn(nodeFs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (String(data).startsWith('---')) throw new Error('no space left on device');
      write(file, data, options);
    });
    syncBuiltinESMExports();
    await w.end();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(filesWith(w)).toEqual([]);
    expect(w.holding(FACT)).not.toEqual([]);
    await w.hippo(['remember', 'an ordinary note']);
    expect(filesWith(w)).not.toEqual([]);
  });

  it('when a private chat could not be moved: its notes get no file after a day', async () => {
    const w = chatWorld();
    await ruleInChat(w);
    const sessions = path.join(w.home, '.hippo', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 's1.private'), w.root);
    chatsQuietFor(w, 25);
    await anotherChat(w);
    expect(filesWith(w)).toEqual([]);
    expect(w.holding(FACT)).not.toEqual([]);
  });
});
