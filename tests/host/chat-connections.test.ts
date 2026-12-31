// connect.json: which name is a connected app, whose key a key is, and two programs that change the file at once.
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as chat from '../../src/host/chat-connections.js';
import { takeFileLock } from '../../src/host/file-lock.js';
import { makeRoot } from '../_helpers/make-root.js';

const app = (...keys: string[]) => ({ keys: keys.map((hash) => ({ hash })), projects: [] });
const plain = () => makeRoot('connect', { init: false });

describe('the apps in connect.json', () => {
  it.each([
    ['claude', true],
    ['a', true],
    ['0-app', true],
    ['a'.repeat(30), true],
    ['a'.repeat(31), false],
    ['-app', false],
    ['App', false],
    ['my app', false],
    ['app\n', false],
    ['__proto__', false],
    ['', false],
  ])('%j as the name of an app: %s', (name, fits) => {
    expect(chat.CHAT_APP_NAME.test(name)).toBe(fits);
  });

  it('does not count "constructor" as connected until the person connects it', () => {
    const { key, keyHash } = chat.newChatKey();
    const none = { port: 1, apps: { alder: app() } };
    expect(chat.chatConnectionOf(none, 'constructor')).toBeUndefined();
    expect(chat.chatAppOfKey(none, key)).toBeUndefined();
    const added = { port: 1, apps: { constructor: app(keyHash) } };
    expect(chat.chatAppOfKey(added, key)).toBe('constructor');
  });

  it('knows an app by each of its keys and by no other', () => {
    const [one, two, other] = [chat.newChatKey(), chat.newChatKey(), chat.newChatKey()];
    const value = { port: 1, apps: { alder: app(one.keyHash, two.keyHash), birch: app() } };
    const found = [one, two, other].map(({ key }) => chat.chatAppOfKey(value, key));
    expect(found).toEqual(['alder', 'alder', undefined]);
    expect(chat.chatAppOfKey(value, one.keyHash)).toBeUndefined();
  });

  it('keeps the address that the server writes while a command adds an app', async () => {
    const home = plain();
    const start = { port: 6791, apps: { alder: app() } };
    await chat.changeChatConnections(
      home,
      () => start,
      () => {},
    );
    const server = takeFileLock(`${home}/connect.lock.db`);
    if (server.kind !== 'taken') throw new Error('the lock is not free');
    // The command starts first and must wait for the server's turn to end.
    const command = chat.changeChatConnections(
      home,
      (now) => now && { ...now, apps: { ...now.apps, birch: app() } },
      () => {},
    );
    const text = JSON.stringify({ ...start, url: 'https://new.example.test' });
    writeFileSync(chat.chatConnectionsPath(home), text);
    server.lock.release();
    await command;
    const after = chat.readChatConnections(home);
    expect(after?.url).toBe('https://new.example.test');
    expect(Object.keys(after?.apps ?? {})).toEqual(['alder', 'birch']);
  });

  it.each(['{"port": 67', '[]', '{"apps":{}}', '{"port":1,"apps":{"alder":{}}}'])(
    'says what to do with a damaged file: %s',
    (text) => {
      const home = plain();
      writeFileSync(chat.chatConnectionsPath(home), text);
      expect(() => chat.readChatConnections(home)).toThrow(/is damaged\. Delete it, then connect each app again\.$/);
    },
  );
});
