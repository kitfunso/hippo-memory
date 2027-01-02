// A reply's end saves what the person typed, for each agent whose hooks hippo installs, through the built CLI.
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';
import { closeHippoDb, getHippoDbPath, openHippoDb } from '../../src/db/index.js';
import { USER_MESSAGE_TAG } from '../../src/base/memory/entry.js';
import { AGENTS, agentScratch, cursorFile, openChat, type Agent, type AgentChat } from '../_helpers/agent-chats.js';
import type { CopilotScratch } from '../_helpers/copilot-hooks.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { holdStoreWriteLock, releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { waitFor } from '../_helpers/wait-for.js';

const CHOICE = 'We decided to keep the Alder table in one file';
const LATER = 'We decided to drop the Birch cache next week';
const AGENTS_OWN = 'We decided to keep the Cedar queue in one table';
const CAPTURE_FAILED = 'session-end: capture failed';

let s: CopilotScratch;
let holder: ChildProcess | null = null;
const dirs: string[] = [];

function scratch(): CopilotScratch {
  const made = agentScratch();
  dirs.push(made.dir);
  return made;
}

beforeEach(() => {
  s = scratch();
});

afterEach(async () => {
  await releaseStoreWriteLock(holder);
  holder = null;
  for (const dir of dirs.splice(0)) removeDirOfWorker(dir);
});

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const allRows = (root: string, tenant = 'default') => loadAllEntries(root, tenant);
/** The notes; a session digest repeats their words in one row of its own. */
const rows = (root = s.hippoRoot, tenant = 'default') =>
  allRows(root, tenant).filter((e) => e.source !== 'session-digest');
const decisions = (root = s.hippoRoot): number => rows(root).filter((e) => e.tags.includes('decision')).length;
const holding = (text: string, root = s.hippoRoot): number => rows(root).filter((e) => e.content.includes(text)).length;

/** Handoffs and session digests: what a whole close leaves beside its notes. */
function closeRows(root = s.hippoRoot): number {
  const db = openHippoDb(root);
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM session_handoffs').get();
    return Number(row?.n) + allRows(root).length - rows(root).length;
  } finally {
    closeHippoDb(db);
  }
}

/** A note as its text and its kind, without what differs per run. */
const kinds = (root: string): string[] =>
  rows(root)
    .map((e) => `${e.content} | ${e.kind} | ${[...e.tags].sort().join()} | ${e.source} | ${e.pinned}`)
    .sort();

/** Leaves the store as a sleep that merged `text` into another note leaves it. */
function mergeNote(text: string): void {
  const found = rows().filter((e) => e.content.includes(text));
  expect(found.length).toBeGreaterThan(0);
  for (const entry of found) writeEntry(s.hippoRoot, { ...entry, content: `Merged note number ${entry.id}` });
}

function worker(chat: AgentChat, agent: Agent, extra: string[] = [], env = s.env) {
  const named = ['--transcript', chat.file, '--session-id', chat.id, '--runtime', agent, '--log-file', chat.log];
  return runCliAs(['__session-end-worker', ...named, '--close', 'notes', ...extra], { cwd: s.proj, env });
}

it.each([
  ['notes', [os.constants.priority.PRIORITY_BELOW_NORMAL]],
  ['full', []],
])('a %s worker asks for the priority %j', async (close, asked) => {
  const chat = openChat(s, 'claude-code');
  chat.say('user', CHOICE);
  // Stubbed, since a process cannot always raise its priority again.
  const spy = vi.spyOn(os, 'setPriority').mockImplementation(() => undefined);
  syncBuiltinESMExports();
  try {
    expect((await worker(chat, 'claude-code', ['--close', close])).status).toBe(0);
    expect(rows().map((e) => e.content)).toContain(CHOICE);
    expect(spy.mock.calls.flat()).toEqual(asked);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
});

describe.each(AGENTS)('a reply in %s', (agent) => {
  it('keeps what the person typed when the chat dies, and nothing else', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    chat.say('assistant', AGENTS_OWN);
    await chat.replySaved();
    expect(holding(CHOICE)).toBeGreaterThan(0);
    expect([holding(AGENTS_OWN), closeRows(), read(chat.log)]).toEqual([0, 0, '']);

    await chat.end();
    expect(holding(AGENTS_OWN)).toBe(1);
    expect(closeRows()).toBeGreaterThan(0);
    expect(read(chat.log)).not.toBe('');
  });

  it('leaves the same notes with the same kinds as an end save alone', async () => {
    const plain = scratch();
    const talk = [
      ['user', 'Use pnpm instead of npm'],
      ['assistant', AGENTS_OWN],
      ['user', 'Fix the bug in src/alder.ts. Add a test for it'],
      ['assistant', 'The bug is gone and the test is there.'],
      ['user', LATER],
      ['assistant', 'Good.'],
    ] as const;
    const [replies, alone] = [openChat(s, agent), openChat(plain, agent)];
    for (const [role, text] of talk) {
      replies.say(role, text);
      alone.say(role, text);
      if (role === 'assistant') await replies.replySaved();
    }
    await replies.end();
    await alone.end();
    expect(kinds(s.hippoRoot)).toEqual(kinds(plain.hippoRoot));
    expect(holding('pnpm')).toBeGreaterThan(0);
    expect(rows().filter((e) => e.content.includes('Add a test') && !e.tags.includes(USER_MESSAGE_TAG))).toEqual([]);
  });

  it('is not saved again at the end, after a sleep merged its note', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    chat.say('assistant', 'Fine.');
    // Another spelling of the same file, as a linked home folder gives it.
    const link = path.join(s.dir, 'linked');
    fs.symlinkSync(path.dirname(chat.file), link, 'junction');
    const linked = path.join(link, path.basename(chat.file));
    chat.reply(agent === 'copilot' ? { transcriptPath: linked } : { transcript_path: linked });
    await waitFor(() => read(cursorFile(s, chat.id)) !== '', { what: 'the reply save', timeoutMs: 25_000 });
    mergeNote(CHOICE);
    await chat.end();
    expect(holding(CHOICE)).toBe(0);
    expect(closeRows()).toBeGreaterThan(0);
  });

  it.each([
    ['a damaged store', 'hippo.db'],
    ['a config file that is no JSON', 'config.json'],
  ])('that meets %s writes one log line', async (_name, damaged) => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    fs.writeFileSync(path.join(s.hippoRoot, damaged), 'neither JSON nor a database '.repeat(500));
    expect((await worker(chat, agent)).status).toBe(0);
    expect(read(chat.log).trim().split('\n')).toEqual([expect.stringContaining(CAPTURE_FAILED)]);
    expect(read(cursorFile(s, chat.id))).toBe('');
  });

  it('of a chat that was closed and opened again is saved once', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    chat.say('assistant', 'Fine.');
    await chat.end();
    mergeNote(CHOICE);
    chat.say('user', LATER);
    chat.say('assistant', 'Fine again.');
    await chat.replySaved();
    await chat.end();
    expect(holding(CHOICE)).toBe(0);
    expect(rows().filter((e) => e.tags.includes('decision') && e.content.includes('Birch'))).toHaveLength(1);
  });

  it("writes nothing for a sub-agent's Stop, which carries its parent's session id", async () => {
    const [sub, own] = [openChat(s, agent), openChat(s, agent, '019a0000-1111-7222-8333-000000000002')];
    sub.say('user', CHOICE);
    own.say('user', LATER);
    sub.reply({ agent_id: 'agent-7' });
    await own.replySaved();
    expect(holding(CHOICE)).toBe(0);
    const files = fs.readdirSync(path.join(s.dir, '.hippo', 'sessions'));
    expect(files.filter((name) => name.startsWith(sub.id))).toEqual([]);
  });

  const backlog = [CHOICE, ...Array.from({ length: 24 }, (_, i) => `Now look at file number ${i} please`)];

  it('extracts the first of 25 typed messages at a reply save', async () => {
    const chat = openChat(s, agent);
    chat.say('user', ...backlog);
    await chat.replySaved();
    expect(decisions()).toBe(1);
  });

  it('extracts the first of 25 typed messages at an end that had no reply save', async () => {
    const chat = openChat(s, agent);
    chat.say('user', ...backlog);
    await chat.end();
    expect(decisions()).toBe(1);
  });

  it("reads only the agent's last 10 replies at an end", async () => {
    const chat = openChat(s, agent);
    const early = 'We decided to use the Alder queue for the jobs';
    const late = 'We decided to use the Birch table for the runs';
    const replies = [early, ...Array.from({ length: 10 }, (_, i) => `File ${i} is read.`), late];
    for (const [i, reply] of replies.entries()) {
      chat.say('user', `Now look at file number ${i} please`);
      chat.say('assistant', reply);
    }
    await chat.end();
    expect([holding('Alder queue'), holding('Birch table') > 0]).toEqual([0, true]);
  });

  it('keeps one note and one message row of a turn that a repeated prompt makes it read twice', async () => {
    const chat = openChat(s, agent);
    chat.say('user', 'continue', CHOICE, 'continue');
    await chat.replySaved();
    chat.say('user', LATER);
    await chat.replySaved();
    const about = rows().filter((e) => e.content.includes('Alder'));
    expect(about.filter((e) => e.tags.includes('decision'))).toHaveLength(1);
    expect(about.filter((e) => e.tags.includes(USER_MESSAGE_TAG))).toHaveLength(1);
  });

  it('writes nothing for a chat with no chat file named', async () => {
    const [hidden, named] = [openChat(s, agent), openChat(s, agent, '019a0000-1111-7222-8333-000000000002')];
    hidden.say('user', CHOICE);
    named.say('user', LATER);
    for (const none of [null, '']) hidden.reply({ transcript_path: none, transcriptPath: none });
    await named.replySaved();
    expect(holding(LATER)).toBeGreaterThan(0);
    expect(holding(CHOICE)).toBe(0);
    const files = fs.readdirSync(path.join(s.dir, '.hippo', 'sessions'));
    expect(files.filter((name) => name.startsWith(hidden.id))).toEqual([]);
  });

  it.each([
    ['capture.userMessages off', { capture: { userMessages: false } }],
    ['a shared store', { sharedStore: true }],
  ])('writes nothing with %s', async (_name, config) => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    fs.writeFileSync(path.join(s.hippoRoot, 'config.json'), JSON.stringify(config));
    expect((await worker(chat, agent)).status).toBe(0);
    expect([rows(), read(cursorFile(s, chat.id)), read(chat.log)]).toEqual([[], '', '']);
    fs.writeFileSync(path.join(s.hippoRoot, 'config.json'), '{}');
    expect((await worker(chat, agent)).status).toBe(0);
    expect(holding(CHOICE)).toBeGreaterThan(0);
  });

  it('is written for the tenant of the hook, and no other tenant reads it', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    await worker(chat, agent, [], { ...s.env, HIPPO_TENANT: 'alder' });
    expect(rows(s.hippoRoot, 'alder').length).toBeGreaterThan(0);
    expect(rows(s.hippoRoot, 'default')).toEqual([]);
  });

  it('in a folder with no store of its own keeps the folder as the origin of the note', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    fs.renameSync(s.hippoRoot, path.join(s.dir, 'moved-store'));
    await worker(chat, agent);
    const found = rows(s.globalRoot);
    expect(found.length).toBeGreaterThan(0);
    for (const entry of found) expect(entry.originProject).toBeTruthy();
  });
});

// Each waits out the 5 s store wait, so they run side by side, each with its own scratch: `s` is one per file.
describe.concurrent.each(AGENTS)('a reply in %s', (agent) => {
  it('that cannot be saved writes one log line, and the end saves the note once', async ({ onTestFinished }) => {
    const own = agentScratch();
    let held: ChildProcess | null = null;
    onTestFinished(async () => {
      await releaseStoreWriteLock(held);
      removeDirOfWorker(own.dir);
    });
    const chat = openChat(own, agent);
    chat.say('user', CHOICE);
    chat.say('assistant', 'Fine.');
    held = await holdStoreWriteLock(getHippoDbPath(own.hippoRoot), 60_000);
    chat.reply();
    await waitFor(() => read(chat.log).includes(CAPTURE_FAILED), { what: 'the failed save', timeoutMs: 25_000 });
    expect(read(chat.log).trim().split('\n')).toHaveLength(1);
    await releaseStoreWriteLock(held);
    expect([holding(CHOICE, own.hippoRoot), read(cursorFile(own, chat.id))]).toEqual([0, '']);
    await chat.end();
    expect(decisions(own.hippoRoot)).toBe(1);
  });
});

it('saves a VS Code reply for `hippo session-end --turn`, the line the help names, with no --runtime', async () => {
  const chat = openChat(s, 'copilot');
  chat.say('user', CHOICE);
  chat.say('assistant', 'We decided to use the Alder queue for the jobs');
  for (let i = 0; i < 10; i++) chat.say('assistant', `File ${i} is read.`);
  const stop = { session_id: chat.id, transcript_path: chat.file, cwd: s.proj, hook_event_name: 'Stop' };
  const run = await hippoRunAsync(['session-end', '--turn'], { cwd: s.proj, env: s.env, input: JSON.stringify(stop) });
  expect(run.status, run.stderr).toBe(0);
  await waitFor(() => holding(CHOICE) > 0, { what: 'the turn save', timeoutMs: 25_000 });
  // Only the agent's last 10 messages of a reply are read.
  expect(holding('Alder queue')).toBe(0);
});

describe('an end that comes while a reply save runs', () => {
  it.each(['claude-code', 'copilot'] as const)('(%s) still runs the whole close and leaves its log', async (agent) => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    chat.say('assistant', AGENTS_OWN);
    holder = await holdStoreWriteLock(getHippoDbPath(s.hippoRoot), 60_000);
    chat.reply();
    const lock = path.join(s.dir, '.hippo', 'sessions', `${chat.id}.lock.db`);
    await waitFor(() => fs.existsSync(lock) && !fs.existsSync(lock.replace('.lock.db', '.queued')), {
      what: 'the run',
    });
    const ended = chat.end();
    await releaseStoreWriteLock(holder);
    await ended;
    expect([holding(AGENTS_OWN), decisions()]).toEqual([1, 2]);
    expect(closeRows()).toBeGreaterThan(0);
  });
});

describe('a Codex reply save', () => {
  const compaction = (chat: AgentChat): string[] => {
    const named = ['--transcript', chat.file, '--session-id', chat.id, '--runtime', 'codex'];
    return ['__session-end-worker', ...named, '--log-file', chat.log, '--close', 'turn'];
  };

  it('leaves the words of the agent to the next compaction save', async () => {
    const chat = openChat(s, 'codex');
    chat.say('user', CHOICE);
    chat.say('assistant', AGENTS_OWN);
    await chat.replySaved();
    await runCliAs(compaction(chat), { cwd: s.proj, env: s.env });
    expect(holding(AGENTS_OWN)).toBe(1);
  });

  it('reads the first of 25 typed messages in a chat it has not read before', async () => {
    const chat = openChat(s, 'codex');
    chat.say('user', CHOICE, ...Array.from({ length: 24 }, (_, i) => `Now look at file number ${i} please`));
    await chat.replySaved();
    await runCliAs(compaction(chat), { cwd: s.proj, env: s.env });
    expect(decisions()).toBe(1);
  });

  it("writes nothing for a sub-agent's reply", async () => {
    const [sub, own] = [openChat(s, 'codex'), openChat(s, 'codex', '019a0000-1111-7222-8333-000000000002')];
    const meta = { type: 'session_meta', payload: { id: sub.id, source: { subagent: 'review' } } };
    fs.writeFileSync(sub.file, `${JSON.stringify(meta)}\n`);
    sub.say('user', CHOICE);
    own.say('user', LATER);
    sub.reply();
    await own.replySaved();
    expect(holding(CHOICE)).toBe(0);
    const files = fs.readdirSync(path.join(s.dir, '.hippo', 'sessions'));
    expect(files.filter((name) => name.startsWith(sub.id))).toEqual([]);
  });

  it('and the end of the chat at the same moment keep one note', async () => {
    const chat = openChat(s, 'codex');
    chat.say('user', CHOICE);
    fs.writeFileSync(path.join(s.dir, '.codex', 'history.jsonl'), `${JSON.stringify({ session_id: chat.id })}\n`);
    holder = await holdStoreWriteLock(getHippoDbPath(s.hippoRoot), 60_000);
    const args = ['__codex-session-end-worker', '--codex-home', path.join(s.dir, '.codex'), '--log-file', chat.log];
    const end = hippoRunAsync(args, { cwd: s.proj, env: s.env });
    // Its sleep gives up first; after that line the end reads the store for its own save, as the reply save does.
    // On a Mac the sleep needs 40 s to give up, so the wait ends just before the holder's 60 s.
    await waitFor(() => read(chat.log).includes('sleep failed'), { what: 'the sleep', timeoutMs: 55_000 });
    chat.reply();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await releaseStoreWriteLock(holder);
    expect((await end).status).toBe(0);
    await waitFor(() => read(cursorFile(s, chat.id)) !== '', { what: 'the reply save', timeoutMs: 25_000 });
    expect(decisions()).toBe(1);
    expect(read(chat.log)).not.toContain(CAPTURE_FAILED);
  }, 90_000);
});
