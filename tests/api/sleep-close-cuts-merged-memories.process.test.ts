// Pins that a note a sleep closes also leaves every merged memory that quotes it, except one that no
// automatic pass may rewrite. A file of its own: the close's other tests fill theirs to the line cap.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { text as bodyText } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFINED_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore, openStoreAt } from '../_helpers/make-root.js';
import { loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const CONFIG = {
  embeddings: { enabled: false },
  extraction: { enabled: false },
  autoShareOnSleep: false,
  smallModel: { closeOldNote: true },
};
const OLD_LINE = 'The Alder standup is held at nine in room Birch.';
const NEW_LINE = 'The Alder standup now starts at ten thirty in room Cedar.';
const CHAIR_LINE = 'The Alder standup in room Birch is chaired by the Cedar lead.';

let server: Server;
let base: string;
let root: string;
let home: string;

/** Names the old line in the new note's case alone, and `none` everywhere else. */
const replyTo = (prompt: string): string =>
  prompt
    .split(/^Case \d+$/m)
    .slice(1)
    .map((block, i) => {
      const lines = block.split('\n');
      const old = block.includes(`New note: ${NEW_LINE}`) ? lines.find((line) => line.endsWith(`. ${OLD_LINE}`)) : null;
      return `${i + 1}: ${old ? Number.parseInt(old, 10) : 'none'}`;
    })
    .join('\n');

async function play(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body: { messages: { content: string }[] } = JSON.parse(await bodyText(req));
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: replyTo(body.messages[0].content) } }] }));
}

beforeEach(async () => {
  server = createServer((req, res) => void play(req, res));
  server.listen(0, '127.0.0.1');
  vi.stubEnv('HIPPO_LLM_BASE_URL', `http://127.0.0.1:${await boundPort(server)}/v1`);
  vi.stubEnv('HIPPO_LLM_MODEL', 'fake-model');
  for (const name of ['ANTHROPIC_API_KEY', 'HIPPO_LLM_API_KEY', 'HIPPO_LOG_LEVEL']) vi.stubEnv(name, undefined);
  home = makeRoot('close-merged-home');
  vi.stubEnv('HIPPO_HOME', home);
  ({ base, root } = makeStore('close-merged', { config: CONFIG }));
  vi.stubEnv('HOME', base);
  vi.stubEnv('USERPROFILE', base);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const out = (...args: string[]) => runCliOut(args, { cwd: base, env: { ...process.env } });
const sleep = () => out('sleep', '--no-learn');
const recalled = () => out('recall', 'Alder standup room');

/** The old line and the chair line, which a sleep joins into one memory. */
async function joined(): Promise<MemoryEntry> {
  await out('remember', OLD_LINE);
  await out('remember', CHAIR_LINE);
  await sleep();
  const merged = loadAllEntries(root, 'default').find((row) => row.source === 'consolidation');
  expect(merged?.content).toContain(OLD_LINE);
  return merged!;
}

describe('a closed note that a sleep has joined with another', () => {
  it.each([
    ['the same sleep would join the two', () => out('remember', OLD_LINE)],
    ['an earlier sleep joined it', joined],
    ['a second copy of it is stored', async () => [await out('remember', OLD_LINE), await out('remember', OLD_LINE)]],
  ])('leaves recall in that sleep, and comes back by undo, when %s', async (_name, before) => {
    await before();
    await out('remember', NEW_LINE);
    const lifeOfANewNote = loadAllEntries(root, 'default').find((row) => row.content === NEW_LINE)!.halfLifeDays;

    const [, closed] = /supersede --undo (\S+)/.exec(await sleep())!;

    expect(await recalled()).toContain(NEW_LINE);
    expect(await recalled()).not.toContain(OLD_LINE);
    await out('supersede', '--undo', closed);
    expect(await recalled()).toContain(OLD_LINE);
    // A merge cuts the life of its sources, and the cut merge has to give it back.
    expect(readEntry(root, closed, 'default')!.halfLifeDays).toBeGreaterThanOrEqual(lifeOfANewNote);
  });

  it('takes the shared copy of the merged memory with it', async () => {
    const merged = await joined();
    await out('share', merged.id, '--force');
    expect(
      loadAllEntries(home, 'default')
        .map((c) => c.content)
        .join(),
    ).toContain(OLD_LINE);
    await out('remember', NEW_LINE);

    await sleep();

    expect(
      loadAllEntries(home, 'default')
        .map((c) => c.content)
        .join(),
    ).not.toContain(OLD_LINE);
  });
});

describe('a merged memory that quotes a closed note stays whole', () => {
  const backsADecision = async (id: string): Promise<void> => {
    await out('decide', 'Rooms are booked by the Cedar lead.', '--context', 'rooms');
    const db = openStoreAt(root);
    db.prepare('UPDATE decisions SET memory_id = ?').run(id);
    db.close();
  };
  const changed = (over: Partial<MemoryEntry>) => (id: string) =>
    writeEntry(root, { ...readEntry(root, id, 'default')!, ...over });

  it.each([
    ['is pinned', changed({ pinned: true })],
    ["holds a person's words", changed({ confidence: 'verified' })],
    ['backs a decision', backsADecision],
    // Only sleep's own check on merged rows knows whether the paragraph's sources are all still there.
    ['was rewritten by `hippo refine`', changed({ tags: [REFINED_TAG] })],
  ])('when it %s', async (_name, hold) => {
    const merged = await joined();
    await hold(merged.id);
    await out('remember', NEW_LINE);

    expect(await sleep()).toContain('Closed 1 old note');

    expect(readEntry(root, merged.id, 'default')?.content).toContain(OLD_LINE);
  });
});
