// A look around a clean-up makes no note fresh: after hippo_sleep the chat that asked for it counts no use for a while.
// A search for a task counts as ever, on each surface.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HippoConfig } from '../../src/base/config/config.js';
import type { SleepResult } from '../../src/api/index.js';
import type { JsonObject } from '../../src/base/util/json.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createCallerState } from '../../src/api/callers.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { handleMcpRequest } from '../../src/surface/mcp/request.js';
import { TOOLS } from '../../src/surface/mcp/tools.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { mcpContext, type McpCallerFields } from '../_helpers/mcp-context.js';
import {
  daysAgo,
  endChats,
  faded,
  httpChat,
  mintKey,
  seedNote,
  stdioChat,
  type ToolCaller,
} from '../_helpers/mcp-chats.js';
import { loadEveryTenantEntries, readEntry } from '../_helpers/root-forms.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { onHandle } from '../_helpers/test-session.js';

const CONFIG = { embeddings: { enabled: false } };
const [WINDOW, OTHER_WINDOW] = ['a'.repeat(16), 'b'.repeat(16)];
const LOOK_IS_ON = 'For 10 minutes hippo_recall and hippo_context count no use in this chat';
const LOOK = { query: 'Alder tax number pinned note', cross_project: true };

let home: string;
const servers: ServerHandle[] = [];

beforeAll(() => {
  home = makeRoot('look-home', { config: CONFIG });
  vi.stubEnv('HIPPO_HOME', home);
});
restubBeforeEach('HIPPO_HOME');
afterAll(async () => {
  await endChats();
  for (const server of servers) await server.stop();
});

/** Three faded notes, one of which a search for the pinned one shows too, and two strong ones. */
function seedJunkDrawer(root: string) {
  const pinned = seedNote(root, "Alder's tax number is 4411-20", { pinned: true });
  seedNote(root, 'Cedar ships on Thursday from the north yard');
  const junk = [
    'Note: the Birch fax machine number is on the pinned card',
    'The old Birch printer sits in room nine',
    'Juniper lends out the spare ladder on Fridays',
  ].map((words) => seedNote(root, words, faded()));
  return { pinned, junk };
}

const start = async (root: string): Promise<ServerHandle> => {
  const server = await serve({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off', perCaller: 'off' } });
  servers.push(server);
  return server;
};

/** One chat on a store of its own. */
async function chatOn(way: string, label: string, more: Partial<HippoConfig> = {}) {
  const config = { ...CONFIG, ...more, sharedStore: way === 'HTTP' };
  const { base, root } = makeStore(`look-${label}-${way}`, { config });
  if (way === 'stdio') return { root, chat: stdioChat(base, home) };
  return { root, chat: httpChat(await start(root), mintKey(root, 'admin', 'root'), WINDOW) };
}

const uses = ({ retrievalCount, halfLifeDays }: Partial<MemoryEntry> = {}) => ({ retrievalCount, halfLifeDays });

describe.each(['stdio', 'HTTP'])('over %s', (way) => {
  it('dry run, status, search and sleep take each faded note that the dry run named', async () => {
    const { root, chat } = await chatOn(way, 'tidy');
    const { pinned, junk } = seedJunkDrawer(root);
    const before = loadEveryTenantEntries(root);
    const dry = (await chat('hippo_sleep', { dry_run: true })).text;
    for (const id of junk) expect(dry).toContain(id);
    expect(dry).toContain(LOOK_IS_ON);
    await chat('hippo_status', {});
    const shown = (await chat('hippo_recall', LOOK)).text;
    expect([pinned, junk[0]].map((id) => shown.includes(id ?? ''))).toEqual([true, true]);
    await chat('hippo_context', {});
    expect(loadEveryTenantEntries(root)).toEqual(before);
    const real = (await chat('hippo_sleep', {})).text;
    expect(real).toContain('3 faded');
    expect(real).not.toContain('dry run');
    expect(junk.map((id) => readEntry(root, id))).toEqual([null, null, null]);
    expect(readEntry(root, pinned)?.pinned).toBe(true);
    // The check after it is a look too.
    const after = loadEveryTenantEntries(root);
    await chat('hippo_recall', LOOK);
    expect(loadEveryTenantEntries(root)).toEqual(after);
  });

  it('with no rehearsal in the sleep, each note that stays keeps its row from the first call to the last', async () => {
    const { root, chat } = await chatOn(way, 'still', { replay: { count: 0 } });
    const { junk } = seedJunkDrawer(root);
    // A sleep writes down the strength that time has left, so it moves by a hair with no use at all.
    const rows = () =>
      loadEveryTenantEntries(root)
        .filter(({ id }) => !junk.includes(id))
        .map((row) => ({ ...row, strength: row.strength.toFixed(4) }));
    const before = rows();
    await chat('hippo_sleep', { dry_run: true });
    await chat('hippo_status', {});
    await chat('hippo_recall', LOOK);
    await chat('hippo_sleep', {});
    expect(rows()).toEqual(before);
  });

  it('a sleep that takes other notes than the dry run named says which', async () => {
    const { root, chat } = await chatOn(way, 'other');
    const { junk } = seedJunkDrawer(root);
    await chat('hippo_sleep', { dry_run: true });
    const late = seedNote(root, 'The old Cedar kettle is in the shed', faded());
    const spared = junk[1] ?? '';
    onHandle(root, (db) => db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(spared));
    const said = async (): Promise<string[]> =>
      (await chat('hippo_sleep', {})).text.split('\n').filter((line) => line.includes('dry run'));
    const [line = '', ...more] = await said();
    expect(line).toContain(`also took ${late}`);
    expect(line).toContain(`left ${spared}`);
    expect(more).toEqual([]);
    // That sleep used the dry run up.
    expect(await said()).toEqual([]);
  });

  it('names a merged note that the sleep wrote anew, since the dry run did not', async () => {
    const { root, chat } = await chatOn(way, 'anew');
    const [monday = ''] = ['at nine', 'at ten'].map((hour) =>
      seedNote(root, `zzanew Cedar delivers oak boards to the north yard every Monday ${hour}`),
    );
    await chat('hippo_sleep', {});
    const merged = loadEveryTenantEntries(root).find(({ parents }) => parents.includes(monday))?.id ?? '';
    expect((await chat('hippo_sleep', { dry_run: true })).text).not.toContain(merged);
    await chat('hippo_supersede', { id: monday, text: 'zzanew Cedar oak boards go to the south yard' });
    const { text } = await chat('hippo_sleep', {});
    expect(readEntry(root, merged)).toBeNull();
    expect(text).toMatch(new RegExp(`Not as the dry run at \\S+ found: it also took ${merged}\\.`));
  });

  it('says nothing of a named note that went between the dry run and the sleep', async () => {
    const { root, chat } = await chatOn(way, 'between');
    const { junk } = seedJunkDrawer(root);
    await chat('hippo_sleep', { dry_run: true });
    await chat('hippo_forget', { id: junk[0] ?? '' });
    const { text } = await chat('hippo_sleep', {});
    expect(text).toContain('2 faded');
    expect(text).not.toContain('dry run');
  });
});

describe('a search for a task counts a use, as before', () => {
  const NOTE = 'zztask the Alder gate opens at seven';
  const seeded = { created: daysAgo(4), lastRetrieved: daysAgo(4), retrievalCount: 3, halfLifeDays: 100 };
  const counted = (root: string, id: string, since: number): void => {
    const row = readEntry(root, id);
    expect(uses(row ?? {})).toEqual({ retrievalCount: 4, halfLifeDays: 102 });
    expect(Date.parse(row?.lastRetrieved ?? '')).toBeGreaterThanOrEqual(since);
  };

  it.each(['stdio', 'HTTP'])('over MCP on %s', async (way) => {
    const { root, chat } = await chatOn(way, 'task');
    const id = seedNote(root, NOTE, seeded);
    const since = Date.now();
    await chat('hippo_recall', { query: 'zztask Alder gate' });
    counted(root, id, since);
  });

  it('with the command line and over the HTTP address, also right after a sleep', async () => {
    const { base, root } = makeStore('look-task-cli', { config: CONFIG });
    const env = { ...process.env, HIPPO_HOME: home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
    await hippoRunAsync(['sleep', '--dry-run'], { cwd: base, env });
    const byCli = seedNote(root, NOTE, seeded);
    const since = Date.now();
    await hippoRunAsync(['recall', 'zztask Alder gate'], { cwd: base, env });
    counted(root, byCli, since);

    const { root: served } = makeStore('look-task-rest', { config: CONFIG });
    const server = await start(served);
    const key = mintKey(served, 'admin', 'root');
    await httpChat(server, key, WINDOW)('hippo_sleep', { dry_run: true });
    const byRest = seedNote(served, NOTE, seeded);
    const headers = { authorization: `Bearer ${key}`, 'x-hippo-window': WINDOW };
    await fetch(`${server.url}/v1/memories?q=zztask+Alder+gate`, { headers });
    counted(served, byRest, since);
  });

  it('with the prompt hook, which counts none', async () => {
    const { base, root } = makeStore('look-hook', { config: CONFIG });
    const id = seedNote(root, NOTE, { ...seeded, pinned: true, originProject: undefined });
    const env = { ...process.env, HIPPO_HOME: home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
    const input = JSON.stringify({ session_id: 's1', prompt: 'when does the Alder gate open', cwd: base });
    const hook = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
    const { stdout } = await hippoRunAsync(hook, { cwd: base, env, input });
    expect(stdout).toContain('Alder gate opens at seven');
    expect(uses(readEntry(root, id) ?? {})).toEqual({ retrievalCount: 3, halfLifeDays: 100 });
  });
});

describe('one chat', () => {
  it('never ends the count of another on the same server and key', async () => {
    const { root } = makeStore('look-two', { config: { ...CONFIG, sharedStore: true } });
    const server = await start(root);
    const key = mintKey(root, 'admin', 'root');
    const id = seedNote(root, 'zztwo the Alder gate opens at seven');
    const [asker, other, nameless] = [WINDOW, OTHER_WINDOW, undefined].map((w) => httpChat(server, key, w));
    if (!asker || !other || !nameless) throw new Error('no chat');
    const usesAfter = async (chat: ToolCaller): Promise<number | undefined> => {
      await chat('hippo_recall', { query: 'zztwo Alder gate' });
      return readEntry(root, id)?.retrievalCount;
    };
    expect((await asker('hippo_sleep', { dry_run: true })).text).toContain(LOOK_IS_ON);
    expect([await usesAfter(asker), await usesAfter(other), await usesAfter(nameless)]).toEqual([0, 1, 2]);
    // Two chats that name no window look like one, so neither gets a look.
    const told = (await nameless('hippo_sleep', { dry_run: true })).text;
    expect(told).toContain('A search here still counts a use');
    expect(told).toContain('the next sleep does not say how it differs');
    expect(await usesAfter(nameless)).toBe(3);
  });

  it('counts uses again ten minutes after its last hippo_sleep', async () => {
    const { root, call, wait } = chatInProcess('ends');
    const id = seedNote(root, 'zzends the Alder gate opens at seven');
    const usesAfter = async (minutes: number): Promise<number | undefined> => {
      wait(minutes);
      await call('hippo_recall', { query: 'zzends Alder gate' });
      return readEntry(root, id)?.retrievalCount;
    };
    await call('hippo_sleep', { dry_run: true });
    expect([await usesAfter(9), await usesAfter(2)]).toEqual([0, 1]);
  });
});

it('hippo_context in a look prints the strength that the note has, not the one a use would give', async () => {
  const { root, call } = chatInProcess('context');
  const halved = { created: daysAgo(100), lastRetrieved: daysAgo(100), halfLifeDays: 100, strength: 0.5 };
  const id = seedNote(root, 'Cedar ships on Thursday from the north yard', { ...halved, originProject: undefined });
  await call('hippo_sleep', { dry_run: true });
  expect(await call('hippo_context', {})).toMatch(new RegExp(`strength=0\\.\\d+, id=${id}`));
  expect(readEntry(root, id)?.retrievalCount).toBe(0);
});

/** A chat whose sleeps give made results and whose clock the test moves. */
function chatInProcess(label: string, more: Partial<McpCallerFields> = {}) {
  const { root } = makeStore(`look-${label}`, { config: CONFIG });
  const caller = apiCtx(root, 'default', { subject: 'mcp', role: 'admin' });
  let now = Date.now();
  const infra = { ...caller.infra, clock: () => new Date(now) };
  const nothing: SleepResult = { active: 1, removed: 0, mergedEpisodic: 0, newSemantic: 0, dryRun: true };
  const sleep = vi.fn<() => Promise<SleepResult>>().mockResolvedValue(nothing);
  const callers = createCallerState();
  const ctx = mcpContext({ ...caller, callers, infra, hippoRoot: root, actor: 'mcp', role: 'admin', sleep, ...more });
  const call = async (name: string, args: JsonObject): Promise<string> => {
    const params = { name, arguments: args };
    return JSON.stringify(await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, ctx));
  };
  const next = (result: Partial<SleepResult>) => sleep.mockResolvedValueOnce({ ...nothing, ...result });
  return { root, sleep, nothing, next, call, wait: (minutes: number) => (now += minutes * 60_000) };
}

describe('the line about the dry run', () => {
  const gone = (id: string) => ({ kind: 'dormant', id, strength: 0, threshold: 0.05 }) as const;
  const dry = { events: [gone('mem_a')], deduped: { removed: 2, semDups: 0, epiDups: 2, crossDups: 0 } };

  it.each<[string, Partial<SleepResult>, number, string | null]>([
    ['a copy less', { ...dry, deduped: { ...dry.deduped, removed: 1 } }, 5, 'near copies 1, not 2.'],
    [
      'junk that the dry run did not find',
      { ...dry, audit: { errorsRemoved: 3, warningCount: 0 } },
      5,
      'junk 3, not 0.',
    ],
    ['the same', dry, 5, null],
    [
      'an id that the sleep could not remove',
      { ...dry, events: [gone('mem_a'), gone('mem_b'), { kind: 'notRemoved', id: 'mem_b' }] },
      5,
      null,
    ],
    ['other notes, but more than an hour later', { ...dry, events: [], deduped: undefined }, 61, null],
  ])('for %s', async (_, real, minutes, line) => {
    const { next, call, wait } = chatInProcess('line');
    next(dry);
    await call('hippo_sleep', { dry_run: true });
    wait(minutes);
    next({ ...real, dryRun: false });
    const text = await call('hippo_sleep', {});
    if (line === null) expect(text).not.toContain('Not as the dry run');
    else expect(text).toMatch(new RegExp(`Not as the dry run at \\S+ found: ${line}`));
  });

  it('comes with the late result of a long sleep, and only without a mix-up of two chats', async () => {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '100');
    const { sleep, nothing, next, call } = chatInProcess('late');
    next(dry);
    await call('hippo_sleep', { dry_run: true });
    let end = (): void => {};
    sleep.mockReturnValueOnce(new Promise((resolve) => (end = () => resolve({ ...nothing, dryRun: false }))));
    expect(await call('hippo_sleep', {})).toContain('goes on by itself');
    end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await call('hippo_sleep', {})).toContain('near copies 0, not 2.');
  });

  it('is not made from a dry run that ran after a long sleep, and that dry run stays for the next one', async () => {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '100');
    const { sleep, nothing, next, call, wait } = chatInProcess('late-order');
    let end = (): void => {};
    const real = { ...nothing, ...dry, dryRun: false };
    sleep.mockReturnValueOnce(new Promise((resolve) => (end = () => resolve(real))));
    expect(await call('hippo_sleep', {})).toContain('goes on by itself');
    end();
    await new Promise((resolve) => setImmediate(resolve));
    wait(1);
    next({ deduped: { ...dry.deduped, removed: 7 } });
    await call('hippo_sleep', { dry_run: true });
    const late = await call('hippo_sleep', {});
    expect(late).toContain('The earlier sleep ended');
    expect(late).not.toContain('Not as the dry run');
    next({ dryRun: false });
    expect(await call('hippo_sleep', {})).toContain('near copies 0, not 7.');
  });

  it('stays away over HTTP with no window, where two chats can share the key', async () => {
    const { next, call } = chatInProcess('shared-key', { clientKey: 'one key' });
    next(dry);
    await call('hippo_sleep', { dry_run: true });
    next({ dryRun: false });
    expect(await call('hippo_sleep', {})).not.toContain('Not as the dry run');
  });
});

it('the tool list tells of the look and keeps within 23,915 characters', () => {
  expect(JSON.stringify(TOOLS).length).toBeLessThanOrEqual(23_915);
  expect(TOOLS).toHaveLength(17);
  const told = new Map(TOOLS.map(({ name, description }) => [name, description]));
  for (const name of ['hippo_recall', 'hippo_context']) expect(told.get(name)).toContain('hippo_sleep');
});
