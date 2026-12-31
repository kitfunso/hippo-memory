// A chat's prompt hook leaves out the notes that hippo saved from that chat: its words are still in the chat.
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';
import { agentScratch, openChat } from '../_helpers/agent-chats.js';
import type { CopilotScratch } from '../_helpers/copilot-hooks.js';
import { PROMPT_HOOK } from '../_helpers/delivery-boundary.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { createMemory } from '../../src/entry/memory.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { waitFor } from '../_helpers/wait-for.js';

const CHOICE = 'We decided to keep the Alder table in one file';
const CORRECTED = 'We decided to split the Alder table in two files';
const RULE = 'Never commit generated files from dist/ to the repository';
const PIN = 'The Alder table lists the price of each part';
const PROMPT = 'where do we keep the Alder table and its one file';
const OTHER = '019a0000-1111-7222-8333-000000000002';
const THIRD = '019a0000-1111-7222-8333-000000000003';
const FAULT = 'The problem is that the Alder table is locked by two writers';

let s: CopilotScratch;

beforeEach(() => {
  s = agentScratch();
  writeEntry(s.hippoRoot, { ...createMemory(PIN, { baseHalfLifeDays: 30 }), pinned: true });
});

afterEach(() => {
  removeDirOfWorker(s.dir);
});

async function hippo(args: readonly string[], payload?: Record<string, string>): Promise<string> {
  const input = payload && JSON.stringify({ cwd: s.proj, ...payload });
  const r = await runCliAs(args, { cwd: s.proj, env: s.env, input });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

const prompt = (session: string): Promise<string> =>
  hippo(PROMPT_HOOK, { session_id: session, hook_event_name: 'UserPromptSubmit', prompt: PROMPT });

const compacted = (session: string): Promise<string> =>
  hippo(['compact-resume'], { session_id: session, hook_event_name: 'SessionStart', source: 'compact' });

it('sends a chat the lesson of its own failed command', async () => {
  const error = 'Exit code 1\nerror: the Alder table is one file that two writers locked';
  await hippo(['capture-error'], { session_id: OTHER, tool_name: 'Bash', error });
  expect(await prompt(OTHER)).toContain('two writers locked');
});

describe.each(['claude-code', 'codex'] as const)('the prompt hook of a %s chat after a reply save', (agent) => {
  it('sends no block again and no line of the decision, which another chat gets', async () => {
    const chat = openChat(s, agent);
    expect(await prompt(chat.id)).toContain(PIN);
    const quiet = await prompt(chat.id);
    chat.say('user', CHOICE);
    await chat.replySaved();
    expect(loadAllEntries(s.hippoRoot, 'default').filter((e) => e.content.includes(CHOICE)).length).toBeGreaterThan(1);

    expect(await prompt(chat.id)).toBe(quiet);
    await compacted(chat.id);
    const whole = await prompt(chat.id);
    expect(whole).toContain(PIN);
    expect(whole).not.toContain(CHOICE);

    expect(await prompt(OTHER)).toContain(CHOICE);
    const named = { session_id: chat.id, hook_event_name: 'UserPromptSubmit' };
    const search = ['context', 'Alder table one file', '--format', 'additional-context'];
    expect(await hippo(search, named)).toContain(CHOICE);
    // With no global store the search asks the same rule as the prompt hook.
    fs.rmSync(s.globalRoot, { recursive: true, force: true });
    expect(await hippo(search, named)).toContain(CHOICE);
  });

  it('sends no copy of its own note that the end of another chat shared to the global store', async () => {
    const chat = openChat(s, agent);
    chat.say('user', FAULT);
    await chat.replySaved();
    const other = openChat(s, agent, OTHER);
    other.say('user', 'Please list the parts of the Birch report');
    await other.end();
    const shared = () => loadAllEntries(s.globalRoot, 'default').filter((e) => e.content === FAULT);
    await waitFor(() => shared().length === 1, { what: 'the shared copy', timeoutMs: 20_000 });

    expect(await prompt(chat.id)).not.toContain(FAULT);
    expect(await prompt(THIRD)).toContain(FAULT);
  });

  it('sends no copy of its own message that the person shared, but a correction made in another window', async () => {
    const chat = openChat(s, agent);
    chat.say('user', CHOICE);
    await chat.replySaved();
    const own = loadAllEntries(s.hippoRoot, 'default').filter((e) => e.sourceSessionId === chat.id);
    const message = own.find((e) => e.kind === 'raw');
    const decision = own.find((e) => e.kind !== 'raw');
    await hippo(['share', message?.id ?? '', '--force']);
    expect(loadAllEntries(s.globalRoot, 'default').map((e) => e.content)).toContain(message?.content);
    expect(await prompt(chat.id)).not.toContain(CHOICE);

    await hippo(['supersede', decision?.id ?? '', CORRECTED]);
    expect(await prompt(chat.id)).toContain(CORRECTED);
  });

  it('sends a rule pinned from the chat once, and again after a compaction, also in a chat opened again', async () => {
    const chat = openChat(s, agent);
    await prompt(chat.id);
    chat.say('user', RULE);
    await chat.replySaved();
    const saved = loadAllEntries(s.hippoRoot, 'default').filter((e) => e.content === RULE && e.pinned);
    expect(saved).toHaveLength(1);

    expect(await prompt(chat.id)).toContain(RULE);
    expect(await prompt(chat.id)).not.toContain(RULE);
    chat.say('assistant', 'Fine.');
    await chat.end();
    await compacted(chat.id);
    expect(await prompt(chat.id)).toContain(RULE);
  });
});
