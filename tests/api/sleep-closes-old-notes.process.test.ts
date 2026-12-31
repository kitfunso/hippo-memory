// Pins `smallModel.closeOldNote`: what a sleep closes on the model's word, what it never closes, that
// every close comes back by `supersede --undo <old id>`, and what a person is told. A local server plays
// the model.
import { appendFileSync, cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { text as bodyText } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryPin, retrieve, sleepWholeStore, supersede, undoReplacement } from '../../src/api/index.js';
import { closeOldNotes } from '../../src/api/sleep/close-old.js';
import type { SleepResult } from '../../src/api/sleep/sleep.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { toolSourcePrefix } from '../../src/base/memory/agent-memory-tools.js';
import { mayClose } from '../../src/base/scope/may-close.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { log } from '../../src/base/util/log.js';
import { closedNotesText } from '../../src/surface/cli/hook-runtime.js';
import type { SleepMessage, SleepReply } from '../../src/surface/server/sleep-offload.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore, openStoreAt } from '../_helpers/make-root.js';
import { captureWrites, fire, recordListeners, stubExit } from '../_helpers/process-stubs.js';
import { batchWriteAndDeleteInFolder, loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs, runCliOut } from '../_helpers/run-cli-as.js';

const OFF = { embeddings: { enabled: false }, extraction: { enabled: false }, autoShareOnSleep: false };
const ON = { ...OFF, smallModel: { closeOldNote: true } };
const OLDER = 'The billing standup is held at nine in room Aspen.';
const NEWER = 'The billing standup now starts at ten thirty in room Birch.';
const START = Date.now() - 3_600_000;
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();

type Answer = { readonly status?: number; readonly text?: string } | 'stall';
interface Case {
  readonly newNote: string;
  readonly stored: readonly string[];
}

let server: Server;
let asked: string[];
let answer: (prompt: string) => Answer;
let base: string;
let root: string;
let home: string;

const casesOf = (prompt: string): Case[] =>
  prompt
    .split(/^Case \d+$/m)
    .slice(1)
    .map((block) => ({
      newNote: /^New note: (.*)$/m.exec(block)?.[1] ?? '',
      stored: [...block.matchAll(/^\d+\. (.*)$/gm)].map(([, one]) => one),
    }));

/** For each case, the numbers of the stored notes `wrong` picks, else `none`. */
const naming =
  (wrong: (stored: string, one: Case) => boolean) =>
  (prompt: string): Answer => ({
    text: casesOf(prompt)
      .map((one, i) => {
        const numbers = one.stored.flatMap((text, k) => (wrong(text, one) ? [k + 1] : []));
        return `${i + 1}: ${numbers.join(', ') || 'none'}`;
      })
      .join('\n'),
  });

const nameAll = naming(() => true);

async function play(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body: { messages: { content: string }[] } = JSON.parse(await bodyText(req));
  const prompt = body.messages[0].content;
  asked.push(prompt);
  const reply = answer(prompt);
  if (reply === 'stall') return;
  // `retry-after: 0` keeps the adapter's own retries of a 500 quick.
  res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', 'retry-after': '0' });
  res.end(JSON.stringify({ choices: [{ message: { content: reply.text ?? '' } }] }));
}

const useConfig = (config: JsonValue, dir = root): void =>
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));

beforeEach(async () => {
  asked = [];
  answer = nameAll;
  server = createServer((req, res) => void play(req, res));
  server.listen(0, '127.0.0.1');
  vi.stubEnv('HIPPO_LLM_BASE_URL', `http://127.0.0.1:${await boundPort(server)}/v1`);
  vi.stubEnv('HIPPO_LLM_MODEL', 'fake-model');
  for (const name of ['ANTHROPIC_API_KEY', 'HIPPO_LLM_API_KEY', 'HIPPO_LLM_TIMEOUT_MS', 'HIPPO_LOG_LEVEL']) {
    vi.stubEnv(name, undefined);
  }
  home = makeRoot('close-old-home');
  vi.stubEnv('HIPPO_HOME', home);
  ({ base, root } = makeStore('close-old', { config: ON }));
  vi.stubEnv('HOME', base);
  vi.stubEnv('USERPROFILE', base);
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

/** A note saved `minute` minutes after the start, in project `alpha` unless `over` says otherwise. */
function noteAt(id: string, minute: number, content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  const times = { created: at(minute), validFrom: at(minute), lastRetrieved: at(minute) };
  return { ...createMemory(content, { layer: Layer.Semantic }), ...times, id, originProject: 'alpha', ...over };
}

const save = (id: string, minute: number, content: string, over: Partial<MemoryEntry> = {}): void =>
  writeEntry(root, noteAt(id, minute, content, over));

function saveStandup(old: Partial<MemoryEntry> = {}, next: Partial<MemoryEntry> = {}): void {
  save('mem_old', 1, OLDER, old);
  save('mem_new', 2, NEWER, next);
}

const sleep = (): Promise<SleepResult> => sleepWholeStore(apiCtx(root), { noShare: true });

/** The close step alone, for a test that compares every value: a whole sleep also replays notes. */
const closeStep = (): Promise<void> => closeOldNotes(apiCtx(root), {});
const row = (id: string, tenantId = 'default') => readEntry(root, id, tenantId);
const closedBy = (id: string, tenantId?: string) => row(id, tenantId)?.supersededBy ?? null;

const cli = (args: readonly string[]) => runCliAs(args, { cwd: base, env: { ...process.env } });
const out = (args: readonly string[]) => runCliOut(args, { cwd: base, env: { ...process.env } });
const undo = (id: string) => cli(['supersede', '--undo', id]);
const cliSleep = (...flags: string[]) => out(['sleep', '--no-learn', ...flags]);

function onDb<T>(run: (db: ReturnType<typeof openStoreAt>) => T): T {
  const db = openStoreAt(root);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

const auditRows = () => onDb((db) => auditRowsOn(db));
const closeRows = () => auditRows().filter((one) => one.op === 'supersede' && one.metadata.by === 'small-model');
const metaRows = () =>
  onDb((db) => db.prepare("SELECT key, value FROM meta WHERE key LIKE 'small_model%' ORDER BY key").all());
const mirror = (id: string, dir = root) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).find((name) => name.endsWith(`${id}.md`));
const found = async (query: string): Promise<string[]> =>
  (await retrieve(apiCtx(root), { query })).results.map((r) => r.id);
const pin = (id: string) => memoryPin(apiCtx(root), parseMemoryId(id), true);

describe('what a sleep closes on the answer', () => {
  it.each([
    ['none', (n: number) => `${n}: none`, []],
    ['one number', (n: number) => `${n}: 1`, [0]],
    ['two numbers', (n: number) => `${n}: 1, 2`, [0, 1]],
    ['a number outside the list', (n: number) => `${n}: 1, 9`, []],
    ['no line for the case', (n: number) => `${n + 7}: 1`, []],
    ['words', (n: number) => `${n}: the first one`, []],
    ['a number written another way', (n: number) => `${n}: 1.0`, []],
  ])('closes what %s names, and asks once', async (_name, line, named) => {
    save('mem_a', 1, 'The billing standup is held in room Aspen.');
    save('mem_b', 2, OLDER);
    save('mem_new', 3, NEWER);
    // The new note's case only; every new note of one home is in the same question.
    const mine = (prompt: string): number => casesOf(prompt).findIndex((one) => one.newNote === NEWER);
    answer = (prompt) => ({ text: line(mine(prompt) + 1) });

    await sleep();
    const after = asked.length;
    await sleep();

    const stored = casesOf(asked[0])[mine(asked[0])].stored;
    const ids = stored.map((s) => (s === OLDER ? 'mem_b' : 'mem_a'));
    const expected = named.map((i) => ids[i]).sort();
    expect(['mem_a', 'mem_b'].filter((id) => closedBy(id) === 'mem_new')).toEqual(expected);
    expect(
      closeRows()
        .map((r) => r.targetId)
        .sort(),
    ).toEqual(expected);
    expect(asked).toHaveLength(after);
  });

  it('asks the model the fixed question, with each note masked and on one line', async () => {
    const key = 'AKIA' + 'Q7'.repeat(8);
    save('mem_old', 1, `${OLDER}\r\nThe deploy key is ${key}.`);
    save('mem_new', 2, `${NEWER}\u2028The fee is $& or $$ at the door.`);

    await sleep();

    const [one] = asked.flatMap(casesOf);
    expect(one.stored[0]).toContain('room Aspen. The deploy key is [REDACTED');
    expect(one.newNote).toContain(`room Birch. The fee is $& or $$ at the door.`);
    expect(asked.join('')).not.toContain(key);
  });

  it('leaves the old note out of recall and keeps the new one', async () => {
    saveStandup();

    const result = await sleep();

    expect(closedBy('mem_old')).toBe('mem_new');
    expect(await found('billing standup room')).toEqual(['mem_new']);
    expect(result.closedOld).toEqual([
      { oldId: 'mem_old', newId: 'mem_new', tenantId: 'default', oldText: OLDER, newText: NEWER },
    ]);
    expect(closeRows()[0].metadata).toEqual({ newId: 'mem_new', by: 'small-model', facts: {} });
  });
});

describe('what a sleep never closes', () => {
  it.each([
    ['a pinned note', { pinned: true }, {}],
    ['a rule', { tags: ['rule'] }, {}],
    ['a note from the user', { tags: ['from-user'] }, {}],
    ['an imported note', { source: 'import:chatgpt' }, {}],
    ['a note that holds since later than the new one', { validFrom: at(30) }, {}],
    ['a note with the same words', {}, { content: OLDER }],
    [
      'a note an agent keeps',
      { tags: ['claude-code-memory'], source: `${toolSourcePrefix('claude-code')}notes.md` },
      {},
    ],
    ['a note with a lead-in', { leadIn: 'We were talking about rooms.' }, {}],
    ['a note whose new one has a lead-in', {}, { leadIn: 'We were talking about rooms.' }],
    ['a note of another writer', { owner: 'user:ada' }, { owner: 'user:bo' }],
    ['a note another writer replaces', { owner: 'user:ada' }, {}],
  ] satisfies [string, Partial<MemoryEntry>, Partial<MemoryEntry>][])('%s', async (_name, old, next) => {
    saveStandup(old, next);

    await sleep();

    expect(closedBy('mem_old')).toBeNull();
    expect(closeRows()).toEqual([]);
  });

  it('closes a note one local person wrote with and without a writer', async () => {
    saveStandup({ owner: 'user:local' });

    await sleep();

    expect(closedBy('mem_old')).toBe('mem_new');
  });

  it('a note a decision rests on', async () => {
    await out(['decide', OLDER, '--context', 'rooms']);
    const [backing] = loadAllEntries(root, 'default');
    save('mem_new', 90, NEWER, { originProject: backing.originProject, scope: backing.scope });

    await sleep();

    expect(asked.flatMap(casesOf).length).toBeGreaterThan(0);
    expect(closedBy(backing.id)).toBeNull();
  });

  it('a note pinned while the model was answering', async () => {
    saveStandup();
    answer = (prompt) => {
      writeEntry(root, { ...row('mem_old')!, pinned: true });
      return nameAll(prompt);
    };

    await sleep();

    expect(closedBy('mem_old')).toBeNull();
  });

  it.each([
    ['the old note was reworded', 'mem_old', { content: 'The billing standup is held at nine in room Yew.' }],
    ['the new note was reworded', 'mem_new', { content: 'The billing standup now starts at one in room Fir.' }],
    ['the new note was replaced', 'mem_new', { supersededBy: 'mem_elsewhere' }],
  ])('a note when %s while the model was answering', async (_name, id, change) => {
    saveStandup();
    answer = (prompt) => {
      writeEntry(root, { ...row(id)!, ...change });
      return nameAll(prompt);
    };

    await sleep();

    expect(closedBy('mem_old')).toBeNull();
  });

  // What the finds of a note already leave out, asked of the rule itself.
  it.each([
    ['a replaced note', { supersededBy: 'mem_x' }, {}],
    ['a note with the same words, differently spaced', {}, { content: `  ${OLDER.replaceAll(' ', '  ')} ` }],
    ['a held note', { scope: 'quarantine:private:team' }, { scope: 'quarantine:private:team' }],
    ['a raw chat line', { kind: 'raw' }, {}],
    ['a note saved later than the new one', { created: at(30) }, {}],
    ['a personal note', { scope: 'personal:private:ada' }, { scope: 'personal:private:ada' }],
    ['a note of another tenant', { tenantId: 'acme' }, {}],
    ['a note of another scope', { scope: 'team:a' }, {}],
    ['a note of another project', { originProject: 'beta' }, {}],
  ] satisfies [string, Partial<MemoryEntry>, Partial<MemoryEntry>][])('%s', (_name, old, next) => {
    const older = noteAt('mem_old', 1, OLDER);
    const newer = noteAt('mem_new', 2, NEWER);
    expect(mayClose(older, newer)).toBe(true);
    expect(mayClose({ ...older, ...old }, { ...newer, ...next })).toBe(false);
  });

  it('a pair that was closed and taken back, also when its question is asked again', async () => {
    saveStandup();
    save('mem_team_old', 3, 'The search standup is held at nine in room Cedar.', { scope: 'team:a' });
    save('mem_team_new', 4, 'The search standup now starts at ten in room Dune.', { scope: 'team:a' });
    answer = (prompt) => (prompt.includes('billing') ? { status: 500 } : nameAll(prompt));
    await sleep();
    expect(closedBy('mem_team_old')).toBe('mem_team_new');
    expect((await undo('mem_team_old')).status).toBe(0);

    answer = nameAll;
    await sleep();

    expect(asked.filter((p) => p.includes('search standup')).length).toBeGreaterThan(1);
    expect(closedBy('mem_team_old')).toBeNull();
  }, 20_000);
});

describe('a closed note that a sleep has joined with another', () => {
  const OLD_LINE = 'The Alder standup is held at nine in room Birch.';
  const NEW_LINE = 'The Alder standup now starts at ten thirty in room Cedar.';
  const recalled = () => out(['recall', 'Alder standup room']);

  it.each([
    ['the same sleep would join the two', false],
    ['an earlier sleep joined it', true],
  ])('leaves recall in that sleep, when %s', async (_name, earlier) => {
    await out(['remember', OLD_LINE]);
    if (earlier) {
      await out(['remember', 'The Alder standup in room Birch is chaired by the Cedar lead.']);
      answer = naming(() => false);
      await cliSleep();
    }
    await out(['remember', NEW_LINE]);
    answer = naming((stored) => stored === OLD_LINE);

    expect(await cliSleep()).toContain('Closed 1 old note');

    expect(await recalled()).toContain(NEW_LINE);
    expect(await recalled()).not.toContain(OLD_LINE);
  });
});

describe('a close comes back', () => {
  const fact = (): MemoryEntry =>
    noteAt('mem_fact', 1, 'The billing team meets in Aspen.', {
      extractedFrom: 'mem_old',
      tags: ['extracted'],
      confidence: 'inferred',
    });

  const state = (id: string) => {
    const { supersededBy, confidence, halfLifeDays, tags, content, pinned, dagParentId } = row(id)!;
    return { supersededBy, confidence, halfLifeDays, tags, content, pinned, dagParentId };
  };

  it('with its facts and its place in recall', async () => {
    saveStandup();
    writeEntry(root, fact());
    // A recall counts as use, so the values are read after it.
    const foundBefore = await found('billing standup room');
    const before = ['mem_old', 'mem_new', 'mem_fact'].map(state);
    await closeStep();
    expect(state('mem_fact').tags).toContain('superseded');

    const done = await undo('mem_old');

    expect(done.stdout).toContain(
      'Opened mem_old again. Hippo had closed it for mem_new. This undo did not touch mem_new.',
    );
    expect(['mem_old', 'mem_new', 'mem_fact'].map(state)).toEqual(before);
    expect(await found('billing standup room')).toEqual(foundBefore);
    expect(await out(['recall', 'billing standup', '--as-of', at(1)])).toContain(OLDER);
    expect(mirror('mem_new')).toBeDefined();
  });

  it.each([
    ['pinned', () => pin('mem_new')],
    ['replaced', () => supersede(apiCtx(root), 'mem_new', 'The billing standup starts at eleven.')],
    ['forgotten', () => out(['forget', 'mem_new'])],
    [
      'merged',
      () => {
        const merged = noteAt('mem_sum', 3, 'The billing standup is at ten thirty in Birch.');
        writeEntry(root, { ...merged, source: 'consolidation', parents: ['mem_new'] });
      },
    ],
    ['edited', () => writeEntry(root, { ...row('mem_new')!, content: `${NEWER} Bring a chair.` })],
  ])('after the new note was %s', async (_name, change) => {
    saveStandup();
    await sleep();
    await change();
    const newAfter = row('mem_new');

    const done = await undo('mem_old');

    expect(done.status).toBe(0);
    expect(closedBy('mem_old')).toBeNull();
    expect(row('mem_new')).toEqual(newAfter);
  });

  it('after the old note was pinned, and it stays pinned', async () => {
    saveStandup();
    await sleep();
    await pin('mem_old');

    expect((await undo('mem_old')).status).toBe(0);

    expect(row('mem_old')).toMatchObject({ pinned: true, supersededBy: null });
  });

  it('once: a second undo does not take back the person replacement before it', async () => {
    save('mem_w', 1, 'The billing standup is held at eight in room Yew.');
    const { newId: a } = await supersede(apiCtx(root), 'mem_w', OLDER);
    save('mem_new', 90, NEWER, { originProject: row(a)!.originProject });
    answer = naming((stored) => stored === OLDER);
    await sleep();
    expect(closedBy(a)).toBe('mem_new');
    await undo(a);

    const again = await undo(a);

    expect(again.stderr).toContain(
      `Nothing to take back: ${a} is open already. To take back a replacement by ${a}, give the id of the ` +
        'note it replaced. Nothing was changed.',
    );
    expect(row(a)).toBeDefined();
    expect(closedBy('mem_w')).toBe(a);
  });

  it('by the old id only: the new id changes nothing and names the command that works', async () => {
    saveStandup();
    await sleep();

    const byNew = await undo('mem_new');

    expect(byNew.stderr).toContain(
      'mem_new replaced mem_old, which hippo closed. Run `hippo supersede --undo mem_old`. Nothing was changed.',
    );
    expect(closedBy('mem_old')).toBe('mem_new');
    expect((await undo('mem_old')).status).toBe(0);
    expect(row('mem_new')).toBeDefined();
  });

  it('before the person replacement that made the note which closed it', async () => {
    saveStandup();
    save('mem_w', 3, 'The billing standup moved to room Elm at noon.');
    const { newId: n } = await supersede(apiCtx(root), 'mem_w', 'The billing standup is at one in room Fir.');
    answer = naming((stored, one) => stored === NEWER && one.newNote.includes('room Fir'));
    await sleep();
    expect(closedBy('mem_new')).toBe(n);

    for (const id of [n, 'mem_w']) {
      expect((await undo(id)).stderr).toContain(`Run \`hippo supersede --undo mem_new\`. Nothing was changed.`);
    }
    expect(row(n)).toBeDefined();
    expect((await undo('mem_new')).status).toBe(0);
    expect((await undo(n)).status).toBe(0);
    expect(closedBy('mem_w')).toBeNull();
  });

  it('not when the log of the close is gone, and then nothing moves', async () => {
    saveStandup();
    await sleep();
    onDb((db) => db.prepare("DELETE FROM audit_log WHERE op = 'supersede'").run());

    const done = await undo('mem_old');

    expect(done.status).not.toBe(0);
    expect(closedBy('mem_old')).toBe('mem_new');
  });

  it('and leaves a fact that changed since as it is', async () => {
    saveStandup();
    writeEntry(root, fact());
    await closeStep();
    await pin('mem_fact');
    const pinned = state('mem_fact');

    expect((await undo('mem_old')).status).toBe(0);

    expect(closedBy('mem_old')).toBeNull();
    expect(state('mem_fact')).toEqual(pinned);
  });

  it('after the printed restore of an old note that faded since', async () => {
    saveStandup();
    await closeStep();
    const faded = { entry: row('mem_old')!, strength: 0.01, reason: 'decay' as const, dormantAt: at(5) };
    batchWriteAndDeleteInFolder(root, [], [], { dormant: [faded] });

    const refused = await undo('mem_old');

    expect(refused.stderr).toContain('Run `hippo dormant restore mem_old` first.');
    await out(['dormant', 'restore', 'mem_old']);
    expect((await undo('mem_old')).status).toBe(0);
    expect(closedBy('mem_old')).toBeNull();
  });

  it('by a member who may change the old note but no longer the new one', async () => {
    saveStandup();
    for (const id of ['mem_old', 'mem_new']) writeEntry(root, { ...row(id)!, owner: 'ana' });
    await closeStep();
    writeEntry(root, { ...row('mem_new')!, owner: 'bo' });
    const member = { subject: 'api_key:k1', role: 'member' as const, owner: 'ana' };

    await undoReplacement(apiCtx(root, 'default', member), 'mem_old');

    expect(closedBy('mem_old')).toBeNull();
  });

  it('when it was closed twice', async () => {
    saveStandup();
    await sleep();
    await undo('mem_old');
    save('mem_third', 3, 'The billing standup moved to noon in room Cedar.');
    answer = naming((stored) => stored === OLDER);
    await sleep();
    expect(closedBy('mem_old')).toBe('mem_third');

    const done = await undo('mem_old');

    expect(done.stdout).toContain('Hippo had closed it for mem_third.');
    expect(closedBy('mem_old')).toBeNull();
  });

  it.each([
    ['the close', "NEW.op = 'supersede'", false],
    ['the undo', `NEW.op = 'remember' AND NEW.metadata_json LIKE '%"reversed"%'`, true],
  ])('or not at all: %s fails whole when its log row cannot be written', async (_name, when, closed) => {
    saveStandup();
    writeEntry(root, fact());
    if (closed) await closeStep();
    const before = ['mem_old', 'mem_fact'].map(state);
    onDb((db) =>
      db.exec(`CREATE TRIGGER no_log BEFORE INSERT ON audit_log WHEN ${when} BEGIN SELECT RAISE(ABORT, 'no'); END`),
    );

    if (closed) expect((await undo('mem_old').catch((e) => ({ status: String(e) }))).status).not.toBe(0);
    else await closeStep();

    expect(['mem_old', 'mem_fact'].map(state)).toEqual(before);
  });

  it('and the files say the same as the database, closed and open', async () => {
    saveStandup();
    // A whole sleep rewrites the files again and would hide a close that marked none.
    await closeStep();
    const rebuilt = (): string | null => {
      const copy = makeRoot('close-old-rebuilt', { init: false });
      cpSync(root, copy, { recursive: true, filter: (from) => !/hippo\.db/.test(from) });
      return readEntry(copy, 'mem_old', 'default')?.supersededBy ?? null;
    };
    expect(rebuilt()).toBe('mem_new');

    await undo('mem_old');

    expect(rebuilt()).toBeNull();
  });
});

describe('the shared copy of a closed note', () => {
  it.each([
    ['goes', false],
    ['stays when it is pinned', true],
  ])('%s, and the undo prints the share command', async (_name, pinned) => {
    saveStandup();
    await out(['share', 'mem_old', '--force']);
    const [copy] = loadAllEntries(home, 'default');
    if (pinned) writeEntry(home, { ...copy, pinned: true });

    await sleep();

    expect(loadAllEntries(home, 'default').map((c) => c.id)).toEqual(pinned ? [copy.id] : []);
    expect((await undo('mem_old')).stdout).toContain('share it again: hippo share mem_old --force');
  });
});

describe('what a person is told', () => {
  it('in the sleep print, with the command that takes it back', async () => {
    saveStandup();

    const printed = await cliSleep();

    expect(printed).toContain(
      'Closed 1 old note that a newer one replaced (small model):\n' +
        `  mem_old -> mem_new  "${OLDER}" -> "${NEWER}"\n` +
        '  Wrong? hippo supersede --undo mem_old\n',
    );
  });

  it('at the next session start once, with the sum of both sleeps', async () => {
    const logFile = join(base, 'last-sleep.log');
    saveStandup();
    await cliSleep('--log-file', logFile);
    save('mem_third', 3, 'The billing standup moved to noon in room Cedar.');
    answer = naming((stored) => stored === NEWER);
    await cliSleep('--log-file', logFile);
    expect(closedBy('mem_new')).toBe('mem_third');

    const lastSleep = () => out(['last-sleep', '--path', logFile]);
    appendFileSync(logFile, `[hippo] ${at(0)} ${closedNotesText(1, '/elsewhere/.hippo')}\n`);
    const first = await lastSleep();

    expect(first).toContain('Hippo closed 1 old note in /elsewhere/.hippo that a newer one replaced.');

    expect(first).toContain(
      'Hippo closed 2 old notes that newer ones replaced. See them: hippo audit list --op supersede. ' +
        'Bring one back: hippo supersede --undo <old id>.',
    );
    expect(await lastSleep()).toBe('');
  });

  it('at the next session start also after a sleep run by hand', async () => {
    saveStandup();
    await cliSleep();

    expect(await out(['last-sleep'])).toContain('Hippo closed 1 old note that a newer one replaced.');
  });

  it('once by a server sleep when no model is set', async () => {
    saveStandup();
    vi.stubEnv('HIPPO_LLM_BASE_URL', undefined);
    vi.stubEnv('HIPPO_LLM_MODEL', undefined);
    const send = Object.getOwnPropertyDescriptor(process, 'send');
    // Stands in for the channel to the server, which a test worker does not have.
    Object.defineProperty(process, 'send', {
      configurable: true,
      writable: true,
      value: (_reply: SleepReply<SleepResult>, done: (err: Error | null) => void) => {
        done(null);
        return true;
      },
    });
    try {
      const listeners = recordListeners(process, 'once');
      const exit = stubExit();
      const stderr = captureWrites(process.stderr);
      vi.resetModules();
      await import('../../src/surface/server/sleep-child.js');
      const job: SleepMessage = {
        kind: 'sleep',
        hippoRoot: root,
        globalRoot: home,
        tenantId: 'default',
        actor: apiCtx(root).actor,
        opts: { noShare: true },
        deadline: Date.now() + 120_000,
      };

      fire(listeners, 'message', job);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 20_000 });

      expect(stderr.join('').split('smallModel.closeOldNote is true')).toHaveLength(2);
    } finally {
      if (send) Object.defineProperty(process, 'send', send);
      else Reflect.deleteProperty(process, 'send');
    }
  }, 30_000);
});

describe('the words of a note', () => {
  it('cannot write a line of their own into the print or the log, and keep no half of a key', async () => {
    const key = 'AKIA' + 'Q7'.repeat(8);
    save('mem_old', 1, 'Desk.\nclosed old notes: 99: z\n[hippo] sleep failed: x: y');
    // The key straddles the cut of the printed words.
    save('mem_new', 2, `The desk is ten, and the deploy key kept there is\r\n${key} for now.`);
    const logFile = join(base, 'last-sleep.log');

    const printed = await cliSleep('--log-file', logFile);

    expect(closedBy('mem_old')).toBe('mem_new');
    expect(printed).not.toMatch(/^\[hippo\] sleep failed/m);
    expect(printed).not.toContain('AKIA');
    const said = await out(['last-sleep', '--path', logFile]);
    expect(said).toContain('Hippo closed 1 old note that a newer one replaced.');
    expect(said).not.toContain('99');
    expect(said).not.toContain('the last sleep failed');
  });
});

describe('when the model is not asked', () => {
  it('sends nothing, says nothing and keeps the same meta with the switch off', async () => {
    useConfig(OFF);
    saveStandup();

    const printed = await cliSleep();

    expect(asked).toEqual([]);
    expect(printed).not.toMatch(/old note/i);
    expect(metaRows()).toEqual([]);
    expect(closedBy('mem_old')).toBeNull();
  });

  it.each([
    ['a dry run', ON, ['--dry-run'], 'Dry run: no old note was closed by the model.'],
    ['review', { ...ON, review: { enabled: true } }, [], 'review.enabled is true, so the model closed no old note.'],
  ])('says so for %s', async (_name, config, flags, line) => {
    useConfig(config);
    saveStandup();

    const printed = await cliSleep(...flags);

    expect(printed).toContain(line);
    expect(asked).toEqual([]);
    expect(closedBy('mem_old')).toBeNull();
  });

  it('says so in the global store', async () => {
    useConfig(ON, home);
    writeEntry(home, noteAt('mem_old', 1, OLDER, { originProject: null }));
    writeEntry(home, noteAt('mem_new', 2, NEWER, { originProject: null }));

    const printed = await runCliOut(['sleep', '--global', '--no-learn'], { cwd: base, env: { ...process.env } });

    expect(printed).toContain('smallModel.closeOldNote works in project stores only, so no old note was closed here.');
    expect(asked).toEqual([]);
  });

  it('says once that no model is set', async () => {
    vi.stubEnv('HIPPO_LLM_BASE_URL', undefined);
    vi.stubEnv('HIPPO_LLM_MODEL', undefined);
    saveStandup();

    const printed = await cli(['sleep', '--no-learn']);

    expect(`${printed.stdout}${printed.stderr}`).toContain('smallModel.closeOldNote is true');
    expect(asked).toEqual([]);
    expect(closedBy('mem_old')).toBeNull();
  });
});

describe('a private note', () => {
  it('gives no word to the print, the log, the audit or the meta', async () => {
    const PRIVATE = 'slack:private:C1';
    const logFile = join(base, 'sleep.log');
    saveStandup({ scope: PRIVATE }, { scope: PRIVATE });
    save('mem_acme_old', 3, 'The search standup is held at nine in room Cedar.', { tenantId: 'acme' });
    save('mem_acme_new', 4, 'The search standup now starts at ten in room Dune.', { tenantId: 'acme' });
    const warn = vi.spyOn(log, 'warn');

    const printed = await cliSleep('--log-file', logFile);

    expect(closedBy('mem_old')).toBe('mem_new');
    expect(closedBy('mem_acme_old', 'acme')).toBe('mem_acme_new');
    expect(printed).toContain('mem_old -> mem_new\n');
    expect(printed).toContain('hippo supersede --undo mem_acme_old (with HIPPO_TENANT=acme)');
    const written = [
      printed,
      readFileSync(logFile, 'utf8'),
      JSON.stringify(auditRows()),
      JSON.stringify(metaRows()),
      JSON.stringify(warn.mock.calls),
    ].join('\n');
    expect(written).not.toMatch(/Aspen|Birch|Cedar|Dune/);
  });
});

describe('a question that fails', () => {
  const two = (): void => {
    saveStandup();
    save('mem_team_old', 3, 'The search standup is held at nine in room Cedar.', { scope: 'team:a' });
    save('mem_team_new', 4, 'The search standup now starts at ten in room Dune.', { scope: 'team:a' });
  };

  it('closes nothing for HTTP 500 and still asks the next one', async () => {
    two();
    answer = (prompt) => (prompt.includes('billing') ? { status: 500 } : nameAll(prompt));

    await sleep();

    expect(closedBy('mem_old')).toBeNull();
    expect(closedBy('mem_team_old')).toBe('mem_team_new');
  }, 20_000);

  it('lets the rest of the sleep run when the step cannot write its place', async () => {
    saveStandup();
    const when = "NEW.key LIKE '%closeOldNote%'";
    onDb((db) =>
      db.exec(`CREATE TRIGGER no_mark BEFORE INSERT ON meta WHEN ${when} BEGIN SELECT RAISE(ABORT, 'no'); END`),
    );

    await expect(sleep()).resolves.toMatchObject({ dryRun: false });
  });

  it('asks no more in that sleep after a time-out', async () => {
    two();
    answer = () => 'stall';
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(100));

    await sleep();

    expect(new Set(asked).size).toBe(1);
    expect(closeRows()).toEqual([]);
  }, 20_000);
});
