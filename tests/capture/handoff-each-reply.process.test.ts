// A chat leaves its handoff at each reply, a new chat learns of it once, and a private chat leaves none.
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';
import { chatAsksPrivate } from '../../src/api/private-chat.js';
import { fitWorkingState, WORKING_STATE_CAPS } from '../../src/base/session/working-state.js';
import { SESSION_DIGEST_TAG, sessionDigestId } from '../../src/base/session/session-digest-row.js';
import { summarizeSessionTurns, type SessionTurn } from '../../src/surface/capture/transcript.js';
import { turnsWorkingState } from '../../src/surface/capture/working-state.js';
import { AGENTS, agentScratch, openChat, type Agent, type AgentChat } from '../_helpers/agent-chats.js';
import type { CopilotScratch } from '../_helpers/copilot-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { PROMPT_HOOK } from '../_helpers/delivery-boundary.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { waitFor } from '../_helpers/wait-for.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { onHandle, sqliteStore } from '../_helpers/test-session.js';

const FIRST = 'Move the Alder export into a worker. Do not add a public method.';
const NEWEST = 'Now rename the Birch column';
const OTHER_CHAT = '019a0000-1111-7222-8333-000000000002';
const THIRD_CHAT = '019a0000-1111-7222-8333-000000000003';
const ASKED = 'skip handoff: the chat asked for privacy';
const POINTER = 'left a handoff at';
const LONG_REPLY = `Read it. ${'The export walks each row of the table. '.repeat(80)}`;

let s: CopilotScratch;
const dirs: string[] = [];

function scratch(): CopilotScratch {
  const made = agentScratch();
  delete made.env.CODEX_THREAD_ID;
  dirs.push(made.dir);
  return made;
}

beforeEach(() => {
  s = scratch();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDirOfWorker(dir);
});

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const sessions = (root = s.hippoRoot) => sqliteStore(root).sessions;
const newest = (sessionId: string | null = null, root = s.hippoRoot) =>
  sessions(root).read('default', 'handoff', { sessionId }, null);
const count = (sql: string, root = s.hippoRoot): number => onHandle(root, (db) => Number(db.prepare(sql).get()?.n));
const rowsOfHandoffs = (): number => count('SELECT COUNT(*) AS n FROM session_handoffs');
interface Setting {
  readonly sharedStore?: true;
  readonly capture?: { readonly userMessages: false };
  readonly pinnedInject?: { readonly enabled: false; readonly promptRecall?: false };
}
const config = (setting: Setting): void => fs.writeFileSync(`${s.hippoRoot}/config.json`, JSON.stringify(setting));

async function hippo(args: readonly string[], env = s.env, input?: string): Promise<string> {
  const run = await runCliAs(args, { cwd: s.proj, env, input });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

/** The prompt hook of one chat, as Claude Code and Codex run it. */
const prompt = (id: string, env = s.env, said = 'zzz'): Promise<string> => {
  const payload = { session_id: id, cwd: s.proj, hook_event_name: 'UserPromptSubmit', prompt: said };
  return hippo(PROMPT_HOOK, env, JSON.stringify(payload));
};

function close(chat: AgentChat, agent: Agent, mode: 'notes' | 'turn' | 'full'): Promise<string> {
  const named = ['--transcript', chat.file, '--session-id', chat.id, '--runtime', agent, '--log-file', chat.log];
  return hippo(['__session-end-worker', ...named, '--close', mode]);
}

/** One reply of the chat: what the person typed, the agent's words and the reply hook. */
async function turn(chat: AgentChat, typed: string, reply = 'Done.'): Promise<void> {
  chat.say('user', typed);
  chat.say('assistant', reply);
  await chat.replySaved();
}

describe.each(AGENTS)('a chat in %s', (agent) => {
  it('that dies has its handoff, which each reply rewrites in one row', async () => {
    const chat = openChat(s, agent);
    await turn(chat, FIRST);
    expect((await newest())?.summary).toContain(FIRST);
    await turn(chat, NEWEST);
    const handoff = await newest();
    expect(handoff).toMatchObject({ sessionId: chat.id, evidence: { derivedFrom: 'transcript' } });
    expect(handoff?.summary).toContain(FIRST);
    expect(handoff?.summary).toContain(NEWEST);
    expect([rowsOfHandoffs(), read(chat.log)]).toEqual([1, '']);
  });

  it('that ends cleanly leaves the whole chat, as an end alone does', async () => {
    const plain = scratch();
    const [replies, alone] = [openChat(s, agent), openChat(plain, agent)];
    for (const [typed, reply] of [
      [FIRST, 'Fine.'],
      [NEWEST, LONG_REPLY],
    ] as const) {
      alone.say('user', typed);
      alone.say('assistant', reply);
      await turn(replies, typed, reply);
    }
    await replies.end();
    await alone.end();
    const [after, only] = [await newest(), await newest(null, plain.hippoRoot)];
    expect(after?.summary).toContain(FIRST);
    expect([after?.summary, after?.nextAction, after?.taskId]).toEqual([only?.summary, only?.nextAction, only?.taskId]);
  });

  it('gets no handoff of its own back at a later prompt, but one written by hand', async () => {
    const chat = openChat(s, agent);
    await turn(chat, FIRST);
    await chat.end();
    expect(await prompt(chat.id)).not.toContain('## Session Handoff');
    expect(await prompt(chat.id)).not.toContain(POINTER);
    await hippo(['handoff', 'create', '--summary', 'Written by hand', '--session', chat.id]);
    expect(await prompt(chat.id)).toContain('Written by hand');
  });
});

describe('ten chats that die after a reply', () => {
  const asked = [
    'Open the next file of the export and tell me what each row holds before you change it. Then stop there.',
    'Run the tests for that part and show me the first failure in full, if there is one. Then stop there.',
    'That reads well. Go on to the next step and say when the names match the old ones. Then stop there.',
    'Check the column order against the sample from last week and tell me where it differs. Then stop there.',
  ];
  type Row = [Agent, number, number, string, string, string];
  // agent, turns, the turn that corrects, the task, the limit, the correction
  const chats: readonly Row[] = [
    [
      'claude-code',
      6,
      2,
      'Move the Alder export into a worker.',
      'Do not add a public method.',
      'The worker is birch-export.',
    ],
    [
      'codex',
      7,
      3,
      'Add paging to the Birch list.',
      'Do not add anything shared to the worker.',
      'Pages hold 50 rows.',
    ],
    ['copilot', 8, 4, 'Split the Cedar report in two.', 'Never push to the public repo.', 'The second file is totals.'],
    [
      'claude-code',
      9,
      2,
      'Cache the Alder lookups.',
      'Do not use a shared in-memory cache.',
      'Cache for one hour only.',
    ],
    ['codex', 10, 5, 'Rename the Birch columns.', 'Keep the team repo layout as it is.', 'Cedar keeps its old name.'],
    ['copilot', 11, 6, 'Port the Cedar parser.', 'Do not touch the public API.', 'The input is tab separated.'],
    ['claude-code', 12, 5, 'Trim the Alder startup.', 'Add no new dependency.', 'Measure it on a cold start.'],
    ['codex', 12, 7, 'Fix the Birch date sort.', 'Change nothing under vendor.', 'Sort by the day, then by id.'],
    ['copilot', 6, 4, 'Write the Cedar import.', 'Never delete a row of the old table.', 'Skip rows with no key.'],
    ['claude-code', 12, 9, 'Log the Alder retries.', 'Do not log a user name.', 'Three retries, not five.'],
  ];

  it.each(chats)('keeps both, in %s with %i turns', async (agent, turns, at, task, limit, correction) => {
    const chat = openChat(s, agent);
    const first = `${task} ${limit}`;
    const said = Array.from({ length: turns }, (_, i) => asked[i % asked.length] ?? '');
    said[0] = first;
    said[at] = correction;
    for (const typed of said.slice(0, -1)) {
      chat.say('user', typed);
      chat.say('assistant', 'Done, and the tests for it pass.');
    }
    await turn(chat, said[turns - 1] ?? '');
    const summary = (await newest(chat.id))?.summary ?? '';
    expect(summary).toContain(`- ${first}\n`);
    expect(summary).toContain(`- ${correction}\n`);
    // The two longest chat sizes pass the cap on typed words, so the cut runs.
    expect(summary.includes('[...earlier turns trimmed]')).toBe(turns > 10);
  });
});

describe('a Claude Code chat that starts with a slash command', () => {
  const skill = (words: string): string =>
    `<command-message>build</command-message>\n<command-name>/build</command-name>\n<command-args>${words}</command-args>`;
  const builtIn = '<command-name>/model</command-name>\n<command-args>opus</command-args>';

  it('keeps the words after a skill command as typed, and saves no memory from them', async () => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', skill(FIRST));
    chat.say('assistant', 'Done.');
    // A command alone gives capture nothing, so the handoff row is the sign the reply was saved.
    chat.reply();
    await waitFor(() => rowsOfHandoffs() === 1, { what: 'the handoff', timeoutMs: 25_000 });
    expect((await newest())?.summary).toContain(FIRST);
    chat.say('user', builtIn);
    await turn(chat, 'ok go');
    const summary = (await newest())?.summary;
    expect(summary).toContain(`- ${FIRST}\n- ok go`);
    expect(summary).not.toContain('opus');
    expect(loadAllEntries(s.hippoRoot, 'default').filter((e) => e.content.includes(FIRST))).toEqual([]);
  });

  it('leaves out a skill command that a program sent', async () => {
    const chat = openChat(s, 'claude-code');
    const line = { type: 'user', entrypoint: 'sdk-cli', message: { role: 'user', content: skill(FIRST) } };
    fs.appendFileSync(chat.file, `${JSON.stringify(line)}\n`);
    await turn(chat, 'ok go');
    expect((await newest())?.summary).toContain('- ok go');
    expect((await newest())?.summary).not.toContain(FIRST);
  });

  it('leaves no handoff when those words ask for privacy', async () => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', skill('Plan the Cedar rename. Keep this private.'));
    chat.say('assistant', 'Done.');
    await turn(chat, 'ok go');
    expect(rowsOfHandoffs()).toBe(0);
  });
});

describe('a chat with a snapshot saved by hand', () => {
  const CORRECTION = 'Correction: the worker is called birch-export.';
  const BY_HAND = 'Early state';
  type Step = 'reply' | 'corrected' | 'by hand' | 'cleared' | 'compacted' | 'end';
  const steps = {
    reply: (chat) => turn(chat, NEWEST),
    corrected: (chat) => turn(chat, CORRECTION),
    'by hand': async (chat) => {
      const fields = ['--task', 'Alder export', '--summary', BY_HAND, '--next-step', 'Wire the queue'];
      await hippo(['snapshot', 'save', ...fields, '--session', chat.id]);
    },
    cleared: async () => {
      await hippo(['snapshot', 'clear']);
    },
    compacted: async (chat) => {
      const where = { session_id: chat.id, transcript_path: chat.file, cwd: s.proj };
      await hippo(['pre-compact'], s.env, JSON.stringify({ ...where, hook_event_name: 'PreCompact' }));
    },
    end: (chat) => chat.end(),
  } satisfies Record<Step, (chat: AgentChat) => Promise<void>>;

  it.each<[string, readonly Step[]]>([
    ['dies', ['by hand', 'reply', 'corrected']],
    ['loses the snapshot and ends', ['by hand', 'reply', 'cleared', 'corrected', 'end']],
    ['is compacted and ends', ['by hand', 'reply', 'compacted', 'corrected', 'end']],
    ['saves it after a reply and dies', ['reply', 'by hand', 'corrected']],
  ])('keeps the limit and the correction when it %s', async (_how, path) => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', FIRST);
    for (const step of path) await steps[step](chat);
    const summary = (await newest(chat.id))?.summary;
    expect(summary).toContain(FIRST);
    expect(summary).toContain(CORRECTION);
  });

  it('gets the snapshot as its handoff at a clean end, as before', async () => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', FIRST);
    for (const step of ['by hand', 'reply', 'end'] as const) await steps[step](chat);
    expect(await newest(chat.id)).toMatchObject({ summary: BY_HAND });
  });
});

describe('no handoff at the end of a reply', () => {
  const programs = {
    'claude-code': [
      { type: 'user', entrypoint: 'sdk-cli', message: { role: 'user', content: [{ type: 'text', text: FIRST }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    ],
    codex: [
      { type: 'session_meta', payload: { id: OTHER_CHAT, source: 'exec' } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: FIRST }] },
      },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
      },
    ],
  } as const;

  it.each(['claude-code', 'codex'] as const)(
    'for a %s chat that a program drives, whose end writes one',
    async (agent) => {
      const chat = openChat(s, agent);
      fs.writeFileSync(chat.file, programs[agent].map((line) => `${JSON.stringify(line)}\n`).join(''));
      await close(chat, agent, 'notes');
      expect(rowsOfHandoffs()).toBe(0);
      await close(chat, agent, 'full');
      expect(rowsOfHandoffs()).toBe(1);
    },
  );

  it.each<[string, Setting]>([
    ['a shared store', { sharedStore: true }],
    ['capture.userMessages off', { capture: { userMessages: false } }],
  ])('with %s', async (_name, setting) => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', FIRST);
    config(setting);
    await close(chat, 'claude-code', 'notes');
    expect(rowsOfHandoffs()).toBe(0);
    config({});
    await close(chat, 'claude-code', 'notes');
    expect(rowsOfHandoffs()).toBe(1);
  });
});

describe('a reply whose capture fails', () => {
  it('still leaves its handoff, and the log holds the one line of the capture', async () => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', FIRST);
    // Only the notes are refused, so the capture fails and the handoff write does not.
    const refuse = "CREATE TRIGGER no_note BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'no room'); END";
    onHandle(s.hippoRoot, (db) => db.exec(refuse));
    await close(chat, 'claude-code', 'notes');
    expect((await newest())?.summary).toContain(FIRST);
    expect(read(chat.log).trim().split('\n')).toEqual([expect.stringContaining('session-end: capture failed')]);
  });
});

describe('a new chat', () => {
  const lineRows = (): number => count("SELECT COUNT(*) AS n FROM token_ledger WHERE surface = 'hook_handoff'");

  it('gets the line at its first prompt and at no other, also after a compaction', async () => {
    writeEntry(s.hippoRoot, createMemory('PINNED: check the rollback plan', { pinned: true }));
    const first = openChat(s, 'claude-code');
    await turn(first, FIRST);
    const opening = await prompt(OTHER_CHAT);
    expect(opening).toContain(`Session ${first.id} ${POINTER}`);
    expect(opening).toContain(`hippo handoff latest --session=${first.id}`);
    expect(opening).toContain('PINNED');
    // The static block is as before, so it is skipped and not sent again for the line.
    expect(await prompt(OTHER_CHAT)).toBe('');
    const compaction = { session_id: OTHER_CHAT, hook_event_name: 'SessionStart', source: 'compact' };
    await hippo(['compact-resume'], s.env, JSON.stringify(compaction));
    const again = await prompt(OTHER_CHAT);
    expect(again).toContain('PINNED');
    expect(again).not.toContain(POINTER);
    await turn(first, NEWEST);
    expect(await prompt(OTHER_CHAT)).not.toContain(POINTER);
    expect(lineRows()).toBe(1);
  });

  it('with a handoff of its own gets no line when another chat then writes one', async () => {
    const first = openChat(s, 'claude-code');
    await turn(first, FIRST);
    const open = openChat(s, 'claude-code', OTHER_CHAT);
    await turn(open, 'Sort the Cedar list');
    await turn(first, NEWEST);
    expect(await prompt(open.id)).not.toContain(POINTER);
    expect(await prompt(THIRD_CHAT)).toContain(POINTER);
  });

  it('gets the line in a project with no memories at all, and nothing else', async () => {
    await hippo(['handoff', 'create', '--summary', 'Half done', '--session', OTHER_CHAT]);
    expect(loadAllEntries(s.hippoRoot, 'default')).toEqual([]);
    const output = await prompt(THIRD_CHAT);
    expect(output).toContain(`Session ${OTHER_CHAT} ${POINTER}`);
    expect(output).not.toContain('Half done');
    expect([await prompt(THIRD_CHAT), lineRows()]).toEqual(['', 1]);
  });

  it.each<[string, string, Setting]>([
    ['its id is not safe to print', 'bad id; rm', {}],
    ['the hook injects nothing', OTHER_CHAT, { pinnedInject: { enabled: false, promptRecall: false } }],
  ])('gets no line in a project with no memories when %s', async (_name, id, setting) => {
    await hippo(['handoff', 'create', '--summary', 'Half done', '--session', id]);
    config(setting);
    expect(await prompt(THIRD_CHAT)).toBe('');
  });

  interface Given {
    readonly outcome?: string;
    readonly hours?: number;
    readonly setting?: Setting;
    readonly readOnly?: true;
  }

  it.each<[string, Given, boolean]>([
    ['nothing stands against it', {}, true],
    ['its chat finished well', { outcome: 'success' }, false],
    ['it is older than 72 hours', { hours: 73 }, false],
    ['the hook injects nothing', { setting: { pinnedInject: { enabled: false } } }, false],
    ['the store is shared', { setting: { sharedStore: true } }, false],
    ['the store is read only', { readOnly: true }, false],
  ])('beside a fresh snapshot of that chat, when %s', async (_name, given, shown) => {
    const ending = given.outcome === undefined ? [] : ['--outcome', given.outcome];
    await hippo(['handoff', 'create', '--summary', 'Half done', '--session', OTHER_CHAT, ...ending]);
    if (given.hours !== undefined) {
      const then = new Date(Date.now() - given.hours * 3_600_000).toISOString();
      onHandle(s.hippoRoot, (db) => db.prepare('UPDATE session_handoffs SET created_at = ?').run(then));
    }
    // With a fresh snapshot the handoff comes from a read that has no age or outcome filter.
    const snapshot = { task: 't', summary: 's', nextStep: 'n', sessionId: OTHER_CHAT };
    await sessions().save('default', 'snapshot', snapshot, null);
    if (given.setting) config(given.setting);
    const env = given.readOnly ? { ...s.env, HIPPO_READ_ONLY: '1' } : s.env;
    expect((await prompt(THIRD_CHAT, env)).includes(POINTER)).toBe(shown);
  });

  const LATER = '019a0000-1111-7222-8333-000000000009';
  const NAMED = `handoff latest --session=${LATER}`;
  const create = (chat: string, ...more: string[]) =>
    hippo(['handoff', 'create', '--summary', 'Half done', '--session', chat, ...more]);
  const leftOpen = (scope: string | null = null) => {
    const task = { task: 't', summary: 's', nextStep: 'n', sessionId: OTHER_CHAT, scope };
    return sessions().save('default', 'snapshot', { ...task, source: 'pre-compact' }, null);
  };
  const auto = (chat: string, ...more: string[]) =>
    hippo(['context', '--auto', ...more], { ...s.env, CLAUDE_CODE_SESSION_ID: chat });

  it.each<[string, readonly string[] | null]>([
    ['an older handoff', []],
    ['no handoff', null],
    ['a newer, finished handoff', ['--outcome', 'success']],
  ])('names a later chat when the compacted one, left open, has %s', async (_name, ofCompacted) => {
    if (ofCompacted?.length === 0) await create(OTHER_CHAT);
    await create(LATER);
    if (ofCompacted?.length) await create(OTHER_CHAT, ...ofCompacted);
    await leftOpen();
    expect(await prompt(THIRD_CHAT, s.env)).toContain(NAMED);
    expect(await auto(THIRD_CHAT)).toContain(NAMED);
  });

  it("keeps the compacted chat's own handoff for that chat and for a JSON read", async () => {
    await create(OTHER_CHAT);
    await create(LATER);
    await leftOpen();
    expect(await auto(OTHER_CHAT)).not.toContain(LATER);
    expect(JSON.parse(await auto(THIRD_CHAT, '--format', 'json')).sessionHandoff.sessionId).toBe(OTHER_CHAT);
  });

  it('names no chat past a compacted one that the reader may not see', async () => {
    await create(LATER);
    await leftOpen('slack:private:C1');
    expect(await prompt(THIRD_CHAT, s.env)).not.toContain(LATER);
    expect(await auto(THIRD_CHAT)).not.toContain(LATER);
  });
});

describe.each(['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'])('a command run in a chat named by %s', (name) => {
  const commands = [
    ['handoff', 'latest'],
    ['session', 'resume'],
  ];

  it('gives the other chat over its own newest handoff, and its own when there is no other', async () => {
    const own = openChat(s, 'claude-code', OTHER_CHAT);
    const inside = { ...s.env, [name]: own.id };
    await turn(own, 'Sort the Cedar list');
    for (const command of commands) expect(await hippo(command, inside)).toContain(own.id);
    const alone = await hippo(['context', '--auto'], inside);
    expect(alone).not.toContain('Session Handoff');

    const other = openChat(s, 'claude-code');
    await turn(other, FIRST);
    await turn(own, NEWEST);
    for (const command of commands) {
      expect(await hippo(command, inside)).toContain(other.id);
      expect(await hippo(command)).toContain(own.id);
    }
    expect(await hippo(['context', '--auto'], inside)).toContain(`handoff latest --session=${other.id}`);
  });
});

describe("another chat's digest", () => {
  const DIGEST = 'Closed the session after the deploy review and the tag plan';

  it('stays out of the hook block after this chat has a handoff of its own', async () => {
    const first = openChat(s, 'claude-code');
    await turn(first, FIRST);
    writeEntry(s.hippoRoot, {
      ...createMemory(DIGEST),
      id: sessionDigestId('default', first.id),
      tags: [SESSION_DIGEST_TAG],
      source: SESSION_DIGEST_TAG,
      sourceSessionId: first.id,
    });
    const own = openChat(s, 'claude-code', OTHER_CHAT);
    await turn(own, 'Sort the Birch list');
    // A digest row prints only for a prompt that shares its words, so both chats ask about it.
    const asked = 'deploy review tag plan';
    expect(await prompt(own.id, s.env, asked)).not.toContain(DIGEST);
    expect(await prompt(THIRD_CHAT, s.env, asked)).toContain(DIGEST);
  });
});

const userTurn = (text: string): SessionTurn => ({ role: 'user', text });
const summaryOf = (typed: readonly string[], reply = 'Done.'): string => {
  const turns = [...typed.map(userTurn), { role: 'assistant', text: reply } satisfies SessionTurn];
  const summary = turnsWorkingState(turns)?.summary ?? '';
  expect(summary.length).toBeLessThanOrEqual(WORKING_STATE_CAPS.summary);
  return summary;
};

describe('the summary of a handoff', () => {
  const filler = (i: number): string => `Step ${i}: ${'look at the next file of the export. '.repeat(3)}`;
  const many = Array.from({ length: 30 }, (_, i) => filler(i));
  const trimmed = '[...earlier turns trimmed]';

  it('lists every message of a short chat before the replies', () => {
    expect(summaryOf([FIRST, NEWEST])).toBe(
      `# Session Summary\n\n## User Messages\n- ${FIRST}\n- ${NEWEST}\n\n## Assistant Responses\nDone.`,
    );
  });

  it('keeps the first and the newest message of a long chat, with the gap marked', () => {
    const summary = summaryOf([FIRST, ...many, NEWEST], LONG_REPLY);
    expect(summary).toContain(`## User Messages\n- ${FIRST}\n${trimmed}\n- ${filler(23)}`);
    expect(summary).not.toContain(filler(22));
    expect(summary).toContain(`- ${NEWEST}\n\n## Assistant Responses\n${trimmed}`);
  });

  it('cuts one huge message and keeps a huge newest one in part', () => {
    const summary = summaryOf([`ALDER ${'a'.repeat(3000)}`, `BIRCH ${'b'.repeat(3000)}`], LONG_REPLY);
    expect(summary).toContain('- ALDER aaa');
    expect(summary).toContain('- BIRCH bbb');
    expect(summary).not.toContain('a'.repeat(500));
  });

  it('gives a long first message the room that the others leave', () => {
    const long = `ALDER ${'a'.repeat(690)} never touch the config`;
    expect(summaryOf([`${long} ${'z'.repeat(400)}`], LONG_REPLY)).toContain(long);
    const short = ['looks good', NEWEST];
    const summary = summaryOf([`${long} ${'z'.repeat(400)}`, ...short], LONG_REPLY);
    expect(summary).toContain(long);
    expect(summary).toContain(`\n- looks good\n- ${NEWEST}\n`);
  });

  it('cuts the replies and not the typed words when a second mask makes the text longer', () => {
    const typed = `# Session Summary\n\n## User Messages\n- ${FIRST}\n\n## Assistant Responses\n`;
    const grown = { task: '', summary: typed + 'x\n'.repeat(2000), next_step: '' };
    const { summary } = fitWorkingState(grown);
    expect(summary.startsWith(typed)).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(WORKING_STATE_CAPS.summary);
    const masked = summaryOf([FIRST, `Write to ${'a@b.io '.repeat(200)}`], LONG_REPLY);
    expect(masked).toContain(`- ${FIRST}`);
    expect(masked).not.toContain('a@b.io');
  });

  it('holds the first message of a chat with 256 KB of tool output after it', async () => {
    const chat = openChat(s, 'claude-code');
    chat.say('user', FIRST);
    const output = { type: 'tool_result', tool_use_id: 'toolu_1', content: 'row\n'.repeat(3000) };
    const result = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [output] } })}\n`;
    for (let i = 0; i < 24; i++) {
      fs.appendFileSync(chat.file, result);
      chat.say('user', `Now look at file number ${i} please`);
    }
    expect(fs.statSync(chat.file).size).toBeGreaterThan(256 * 1024);
    await chat.replySaved();
    expect((await newest())?.summary).toContain(FIRST);
    await chat.end();
    expect((await newest())?.summary).toContain(FIRST);
  });

  it('leaves the text that capture reads as it was', () => {
    const turns = [userTurn(FIRST), { role: 'assistant', text: 'Done.' } satisfies SessionTurn, userTurn(NEWEST)];
    expect(summarizeSessionTurns(turns)).toBe(
      `# Session Summary\n\n## User Messages\n- ${FIRST}\n- ${NEWEST}\n\n## Assistant Responses\nDone.`,
    );
  });
});

describe('a private chat', () => {
  it.each([
    'Do not add a public method',
    'Never push to the public repo',
    'Never push to the public GitHub repo',
    'Do not store it in a shared cache',
    'do not add shared helpers',
    'Do not add anything public to the interface',
    'Do not add anything public in the Alder module',
    'Do not add anything shared to the worker',
    'Do not put this in a shared in-memory cache',
    'Do not push to the public at-rest bucket',
    'Never store tokens anywhere shared code can read them',
    'Do not put the button in the shared right panel',
    'Do not put the login in the shared before hook',
    'Never store tokens anywhere public without encryption',
    'Never save the state anywhere shared as plain text',
    'Do not store it in shared_cache',
    'Do not add a **public** method',
    'Do not push, leave the commit to me',
  ])('is not one that says %j', (message) => {
    expect(chatAsksPrivate(message)).toBe(false);
  });

  it.each([
    'Keep this private',
    'Do not put this in the team memory',
    'Do not tell the team, leave that to me',
    'Do not share this with the team',
    "Don't put this anywhere public until I say",
    'Do not post this anywhere public for now',
    'Do not publish this to the public because it names a client',
    'Do not post this in public before Friday',
  ])('is one that says %j', (message) => {
    expect(chatAsksPrivate(message)).toBe(true);
  });

  it.each([
    ['claude-code', 'notes'],
    ['copilot', 'turn'],
    ['claude-code', 'full'],
    ['codex', 'end'],
  ] as const)('of %s leaves no handoff by a %s close', async (agent, mode) => {
    const chat = openChat(s, agent);
    chat.say('user', 'Keep this private', FIRST);
    chat.say('assistant', 'Done.');
    if (mode === 'end') await chat.end();
    else await close(chat, agent, mode);
    expect(rowsOfHandoffs()).toBe(0);
    const told = read(chat.log)
      .split('\n')
      .filter((line) => line.includes(ASKED));
    // A reply save stays silent; each other close says why, in words that are not the person's.
    expect(told).toHaveLength(mode === 'notes' ? 0 : 1);
    expect(told.join()).not.toContain('Alder');
  });

  it('loses the handoffs taken from it, all revisions, and keeps one written by hand', async () => {
    const chat = openChat(s, 'claude-code');
    await turn(chat, FIRST);
    chat.say('user', NEWEST);
    await chat.end();
    expect(rowsOfHandoffs()).toBe(2);
    await hippo(['handoff', 'create', '--summary', 'Written by hand', '--session', chat.id]);
    await turn(chat, 'Keep this private');
    expect(rowsOfHandoffs()).toBe(1);
    expect((await newest(chat.id))?.summary).toBe('Written by hand');
  });

  it('loses its handoff when the third message asks, after two reply saves', async () => {
    const chat = openChat(s, 'codex');
    await turn(chat, FIRST);
    await turn(chat, NEWEST);
    expect(rowsOfHandoffs()).toBe(1);
    await turn(chat, 'Keep this private');
    expect(rowsOfHandoffs()).toBe(0);
  });

  it.each(['notes', 'full'] as const)(
    'with its own compaction snapshot gets no handoff row by a %s close',
    async (mode) => {
      const chat = openChat(s, 'claude-code');
      chat.say('user', 'Keep this private');
      const snapshot = { task: 't', summary: 's', nextStep: 'n', sessionId: chat.id, source: 'pre-compact' };
      await sessions().save('default', 'snapshot', snapshot, null);
      await close(chat, 'claude-code', mode);
      expect(rowsOfHandoffs()).toBe(0);
      const active = await sessions().loadSnapshot('default', {}, null);
      expect(active === null).toBe(mode === 'full');
    },
  );
});
