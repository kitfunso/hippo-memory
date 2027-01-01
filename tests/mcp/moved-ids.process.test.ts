// An id that a search printed, after the note left it: the answer leads to the note or says where it went, over stdio and
// over HTTP, and never tells of a note out of the caller's reach.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { HippoConfig } from '../../src/base/config/config.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import {
  daysAgo,
  endChats,
  faded,
  httpChat,
  mintKey,
  seedNote,
  stdioChat,
  type ToolCaller,
  type ToolReply,
} from '../_helpers/mcp-chats.js';
import { loadEveryTenantEntries, readEntry } from '../_helpers/root-forms.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { onHandle } from '../_helpers/test-session.js';
import { waitFor } from '../_helpers/wait-for.js';

const CONFIG = { embeddings: { enabled: false } };
const PRIVATE = { scope: 'personal:private:birch-person' };
const NEW_WORDS = 'Alder ships on Thursday now';
const BY_ID = ['hippo_forget', 'hippo_supersede', 'hippo_inspect'] as const;
const WAYS = ['stdio', 'HTTP'] as const;

interface Desk {
  readonly root: string;
  readonly agent: ToolCaller;
  /** Runs the store, so it may sleep. */
  readonly keeper: ToolCaller;
}

let home: string;
const servers: ServerHandle[] = [];
const desks = new Map<string, Desk>();

async function deskOf(way: string, label: string, config: Partial<HippoConfig> = {}): Promise<Desk> {
  const shared = way === 'HTTP';
  const { base, root } = makeStore(`moved-${label}-${way}`, { config: { ...CONFIG, ...config, sharedStore: shared } });
  if (!shared) {
    const agent = stdioChat(base, home);
    return { root, agent, keeper: agent };
  }
  const server = await serve({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off', perCaller: 'off' } });
  servers.push(server);
  return {
    root,
    agent: httpChat(server, mintKey(root, 'member', 'ada')),
    keeper: httpChat(server, mintKey(root, 'admin', 'root')),
  };
}

const desk = (way: string): Desk => {
  const found = desks.get(way);
  if (found === undefined) throw new Error(`no desk ${way}`);
  return found;
};

beforeAll(async () => {
  home = makeRoot('moved-home', { config: CONFIG });
  vi.stubEnv('HIPPO_HOME', home);
  for (const way of WAYS) desks.set(way, await deskOf(way, 'ids'));
});
restubBeforeEach('HIPPO_HOME');
afterAll(async () => {
  await endChats();
  for (const server of servers) await server.stop();
});

const ask = (agent: ToolCaller, tool: string, id: string): Promise<ToolReply> =>
  agent(tool, tool === 'hippo_supersede' ? { id, text: NEW_WORDS } : { id });

/** The refusal of `tool` on `id`, after proof that it changed no row. */
async function refusal({ root, agent }: Desk, tool: string, id: string): Promise<string> {
  const before = loadEveryTenantEntries(root);
  const { text, refused } = await ask(agent, tool, id);
  expect(refused, text).toBe(true);
  expect(loadEveryTenantEntries(root)).toEqual(before);
  return text;
}

async function searchPrints({ agent }: Desk, query: string, id: string): Promise<void> {
  expect((await agent('hippo_recall', { query })).text).toContain(id);
}

/** Every tool says of `id` what it says of an id that never was. */
async function readsAsUnknown(at: Desk, id: string): Promise<string> {
  let told = '';
  for (const tool of BY_ID) {
    told = await refusal(at, tool, id);
    const never = await refusal(at, tool, `${id}x`);
    expect(told.replaceAll(id, '<id>')).toBe(never.replaceAll(`${id}x`, '<id>'));
  }
  return told;
}

// A copy from a file loses to a person's own, however much it was used, so the search shows the one that goes.
function seedCopies(root: string, words: string, fields: Partial<MemoryEntry> = {}) {
  const stays = seedNote(root, `${words}  by the blue door`, {
    ...fields,
    created: daysAgo(40),
    lastRetrieved: daysAgo(40),
    halfLifeDays: 30,
  });
  const file = { tags: ['untrusted-origin', 'origin:file'], retrievalCount: 9 };
  return { goes: seedNote(root, `${words} by the blue door`, { ...fields, ...file }), stays };
}

const markedWrong = { ...faded(), outcomeNegative: 3 };

describe.each(WAYS)('over %s, an id from a search', (way) => {
  it('of a copy that a sleep removed leads to the copy that stays', async () => {
    const at = desk(way);
    const { goes, stays } = seedCopies(at.root, 'zzcopy Alder gate codes hang');
    await searchPrints(at, 'zzcopy Alder gate codes', goes);
    await at.keeper('hippo_sleep');
    expect([readEntry(at.root, goes), readEntry(at.root, stays)?.id]).toEqual([null, stays]);
    for (const tool of ['hippo_forget', 'hippo_supersede']) {
      expect(await refusal(at, tool, goes)).toContain(`${stays} holds the words now`);
    }
    const { text, refused } = await at.agent('hippo_inspect', { id: goes });
    expect(refused, text).toBe(false);
    expect(text).toMatch(new RegExp(`^${goes} is gone.*${stays} holds the words now.*\\nMemory ${stays}\\n`));
  });

  it('of a note that a sleep set aside says so, and how it comes back', async () => {
    const at = desk(way);
    const id = seedNote(at.root, 'zzfax the Birch fax machine takes blue paper', markedWrong);
    await searchPrints(at, 'zzfax Birch fax machine', id);
    await at.keeper('hippo_sleep');
    for (const tool of BY_ID) expect(await refusal(at, tool, id)).toContain(`hippo dormant restore ${id}`);
  });

  it('of a note that was replaced and then set aside names the newer note, and no command', async () => {
    const at = desk(way);
    const id = seedNote(at.root, 'zzboth the Birch fax machine takes blue paper', markedWrong);
    await at.agent('hippo_supersede', { id, text: 'zzboth the Birch fax machine takes white paper' });
    const newer = readEntry(at.root, id)?.supersededBy ?? '';
    await at.keeper('hippo_sleep');
    expect([readEntry(at.root, id), readEntry(at.root, newer)?.id]).toEqual([null, newer]);
    for (const tool of BY_ID) {
      const told = await refusal(at, tool, id);
      expect(told).toContain(`${newer} replaced it with new words and stays`);
      expect(told).not.toContain('hippo dormant restore');
    }
  });

  it('says the same after a sleep that hippo started by itself', async () => {
    const at = await deskOf(way, 'auto', { autoSleep: { enabled: true, threshold: 3 } });
    const id = seedNote(at.root, 'zzauto the Birch fax machine takes blue paper', markedWrong);
    await searchPrints(at, 'zzauto Birch fax machine', id);
    for (const colour of ['red', 'green', 'brown', 'white']) {
      await at.agent('hippo_remember', { text: `The ${colour} van of Cedar stands in yard ${colour.length}` });
    }
    await waitFor(() => readEntry(at.root, id) === null, { what: "hippo's own sleep", timeoutMs: 15_000 });
    expect(await refusal(at, 'hippo_inspect', id)).toContain(`hippo dormant restore ${id}`);
  });

  it('of a merged note that a sleep wrote anew says what a sleep does, and to search again', async () => {
    const at = desk(way);
    const [monday] = ['at nine', 'at ten'].map((hour) =>
      seedNote(at.root, `zzmerge Cedar delivers oak boards to the north yard every Monday ${hour}`),
    );
    await at.keeper('hippo_sleep');
    const merged = loadEveryTenantEntries(at.root).find(({ parents }) => parents.includes(monday ?? ''))?.id ?? '';
    await searchPrints(at, 'zzmerge Cedar oak boards', merged);
    await at.agent('hippo_supersede', { id: monday ?? '', text: 'zzmerge Cedar oak boards go to the south yard' });
    await at.keeper('hippo_sleep');
    expect(readEntry(at.root, merged)).toBeNull();
    expect(await readsAsUnknown(at, merged)).toMatch(/writes merged ones anew.*Search for the words again/);
  });

  it('of junk that a sleep removed says what a sleep takes, and to search again', async () => {
    const at = desk(way);
    const id = seedNote(at.root, 'zzj Cedar', { confidence: 'observed', extractedFrom: 'mem_x' });
    await searchPrints(at, 'zzj Cedar', id);
    await at.keeper('hippo_sleep');
    expect(readEntry(at.root, id)).toBeNull();
    expect(await readsAsUnknown(at, id)).toMatch(/junk.*Search for the words again/);
  });

  it('of a faded note that a sleep deleted says what a sleep takes, and to search again', async () => {
    const at = await deskOf(way, 'gone', { dormant: { enabled: false, retentionDays: 180 } });
    const id = seedNote(at.root, 'zzgone the Birch fax machine takes blue paper', markedWrong);
    await searchPrints(at, 'zzgone Birch fax machine', id);
    await at.keeper('hippo_sleep');
    expect(readEntry(at.root, id)).toBeNull();
    expect(await readsAsUnknown(at, id)).toMatch(/faded.*Search for the words again/);
  });

  it('of a note replaced twice names the newest, and a forget takes the given one alone', async () => {
    const at = desk(way);
    const first = seedNote(at.root, 'zzchain Alder pays on day ten');
    const next = async (id: string, text: string): Promise<string> => {
      await at.agent('hippo_supersede', { id, text });
      return readEntry(at.root, id)?.supersededBy ?? '';
    };
    const second = await next(first, 'zzchain Alder pays on day twelve');
    const third = await next(second, 'zzchain Alder pays on day twenty');
    expect(await refusal(at, 'hippo_supersede', first)).toContain(`already superseded by ${third}`);
    expect((await at.agent('hippo_inspect', { id: first })).text).toContain(`${third} replaced it`);
    const { text } = await at.agent('hippo_forget', { id: first });
    expect(text).toContain(`${third} replaced it and stays`);
    expect([first, second, third].map((id) => readEntry(at.root, id)?.id)).toEqual([undefined, second, third]);
  });

  it('of a replaced note whose newer one is deleted still takes new words', async () => {
    const at = desk(way);
    const first = seedNote(at.root, 'zzagain Alder pays on day ten');
    await at.agent('hippo_supersede', { id: first, text: 'zzagain Alder pays on day twelve' });
    await at.agent('hippo_forget', { id: readEntry(at.root, first)?.supersededBy ?? '' });
    expect((await at.agent('hippo_inspect', { id: first })).text).toContain('it is history, and recall hides it');
    const { text, refused } = await at.agent('hippo_supersede', {
      id: first,
      text: 'zzagain Alder pays on day twenty',
    });
    expect(refused, text).toBe(false);
  });

  it('of a removed copy leads on when the copy that stayed is replaced or set aside later', async () => {
    const at = desk(way);
    const replaced = seedCopies(at.root, 'zzlater Alder gate codes hang');
    const slept = seedCopies(at.root, 'zzlatest Cedar gate codes hang');
    await at.keeper('hippo_sleep');
    await at.agent('hippo_supersede', { id: replaced.stays, text: 'zzlater Alder gate codes hang by the red door' });
    const newest = readEntry(at.root, replaced.stays)?.supersededBy ?? '';
    const told = await refusal(at, 'hippo_forget', replaced.goes);
    expect(told).toContain(`copy of ${replaced.stays}. Since then ${newest} replaced ${replaced.stays} with new words`);
    expect(told).not.toContain('holds the words');
    onHandle(at.root, (db) =>
      db
        .prepare('UPDATE memories SET last_retrieved = ?, created = ?, outcome_negative = 3 WHERE id = ?')
        .run(daysAgo(2500), daysAgo(2500), slept.stays),
    );
    await at.keeper('hippo_sleep');
    expect(readEntry(at.root, slept.stays)).toBeNull();
    expect(await refusal(at, 'hippo_inspect', slept.goes)).toContain(`hippo dormant restore ${slept.stays}`);
  });
});

describe.each(WAYS)("over %s, an answer never tells of a note out of the caller's reach", (way) => {
  it('for a removed copy of a private note', async () => {
    const at = desk(way);
    const { goes, stays } = seedCopies(at.root, 'zzprivatecopy Birch gate codes hang', PRIVATE);
    await at.keeper('hippo_sleep');
    expect([readEntry(at.root, goes), readEntry(at.root, stays)?.id]).toEqual([null, stays]);
    expect(await readsAsUnknown(at, goes)).not.toContain(stays);
  });

  it('for a private note that a sleep set aside', async () => {
    const at = desk(way);
    const id = seedNote(at.root, 'zzprivatefax of the Birch person', { ...markedWrong, ...PRIVATE });
    await at.keeper('hippo_sleep');
    expect(readEntry(at.root, id)).toBeNull();
    expect(await readsAsUnknown(at, id)).not.toContain('hippo dormant restore');
  });

  it('for a replaced note whose newer one is private', async () => {
    const at = desk(way);
    const hidden = seedNote(at.root, 'zzhidden words of the Birch person', PRIVATE);
    const id = seedNote(at.root, 'zzold Alder pays on day ten', { supersededBy: hidden });
    for (const text of [
      (await at.agent('hippo_inspect', { id })).text,
      await refusal(at, 'hippo_supersede', id),
      (await at.agent('hippo_forget', { id })).text,
    ]) {
      expect(text).not.toMatch(new RegExp(`${hidden}|newer|replaced it|superseded by`));
    }
  });
});

it('over stdio, a note that went from the global store beside is found there', async () => {
  const birch = join(makeRoot('moved-elsewhere', { init: false }), 'birch-desk');
  mkdirSync(join(birch, '.git'), { recursive: true });
  const everyones = { originProject: '' };
  const { goes, stays } = seedCopies(home, 'zzglobal gate codes hang', everyones);
  const id = seedNote(home, 'zzglobal fax machine takes blue paper', { ...markedWrong, ...everyones });
  const other = seedCopies(home, 'zzglobal codes of Birch hang', { originProject: 'birch' });
  await stdioChat(birch, home)('hippo_sleep');
  const at = desk('stdio');
  expect((await at.agent('hippo_inspect', { id: goes })).text).toContain(`Memory ${stays} (in the global store)`);
  expect(await refusal(at, 'hippo_forget', id)).toContain(`hippo dormant restore ${id} --global`);
  expect(await readsAsUnknown(at, other.goes)).not.toContain(other.stays);
});

it('the command that an answer names brings the note back, also when the chat runs on the global store itself', async () => {
  const nowhere = makeRoot('moved-no-store', { init: false });
  const agent = stdioChat(nowhere, home);
  const id = seedNote(home, 'zzback the Birch fax machine takes blue paper', { ...markedWrong, originProject: '' });
  await agent('hippo_sleep');
  expect(readEntry(home, id)).toBeNull();
  const { text } = await agent('hippo_inspect', { id });
  const [, command = ''] = /hippo (dormant restore .*)$/.exec(text) ?? [];
  const env = { ...process.env, HIPPO_HOME: home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const { status, stderr } = await hippoRunAsync(command.split(' '), { cwd: nowhere, env });
  expect(status, stderr).toBe(0);
  expect(readEntry(home, id)?.id).toBe(id);
});
