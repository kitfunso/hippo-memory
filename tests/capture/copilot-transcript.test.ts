// Copilot event logs read line by line: turns and working state from a tail, sub-agent and injected lines skipped, the CLI log found by id.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runCapture } from '../../src/surface/capture/command.js';
import { userMessageItems } from '../../src/surface/capture/user-messages.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { collectSessionTurns } from '../../src/surface/capture/transcript.js';
import { transcriptWorkingState } from '../../src/surface/capture/working-state.js';
import { copilotTranscriptFor, copilotTurn } from '../../src/surface/capture/copilot-transcript.js';
import { copilotEventsJsonl, copilotEventsTail, writeCopilotSessionLog } from '../_helpers/copilot-hooks.js';

const TASK = 'fix the flaky login test in auth.spec.ts';
const DECISION =
  'We decided to keep the retry budget at three attempts for the login client. Next I will rerun the auth suite.';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-copilot-transcript-'));
  vi.stubEnv('COPILOT_HOME', path.join(dir, '.copilot'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a Copilot events.jsonl tail with no first line', () => {
  // events.jsonl: VS Code's sessionTranscriptService.ts line format (scratchpad copilot-details 1a), plus copilot-sdk streaming-events.md's agentId.
  it('gives the human and main-agent turns from a tail that starts mid-line', () => {
    expect(collectSessionTurns(copilotEventsTail())).toEqual([
      { role: 'user', text: TASK, at: '2026-10-07T12:00:01.000Z', lineId: 'e2' },
      {
        role: 'assistant',
        text: 'Looking at the login client first.',
        at: '2026-10-07T12:00:03.000Z',
        lineId: 'e4',
      },
      { role: 'assistant', text: DECISION, at: '2026-10-07T12:00:04.000Z', lineId: 'e7' },
    ]);
  });

  it('gives a working state whose task and next step skip the injected and sub-agent lines after them', () => {
    const file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(file, copilotEventsTail());
    const logged: string[] = [];
    const state = transcriptWorkingState(file, (m) => logged.push(m));
    expect(logged).toEqual([]);
    expect(state).not.toBeNull();
    expect(state?.task).toBe(TASK);
    expect(state?.next_step).toBe(DECISION);
    expect(state?.summary).toContain(DECISION);
    expect(state?.summary).not.toContain('Sub-agent report');
    expect(state?.summary).not.toContain('pdf skill');
  });

  it('reads the whole log the same way', () => {
    expect(collectSessionTurns(copilotEventsJsonl())).toEqual(collectSessionTurns(copilotEventsTail()));
  });
});

describe('copilotTurn', () => {
  it('skips a sub-agent line by agentId or by the deprecated parentToolCallId', () => {
    expect(copilotTurn({ type: 'assistant.message', data: { content: 'x' }, agentId: 'explore-1' })).toBeNull();
    expect(copilotTurn({ type: 'assistant.message', data: { content: 'x', parentToolCallId: 'call_2' } })).toBeNull();
    expect(copilotTurn({ type: 'assistant.message', data: { content: 'x' }, agentId: '' })).toEqual({
      role: 'assistant',
      text: 'x',
    });
  });

  it('skips a user message a skill, another agent or autopilot wrote', () => {
    for (const data of [
      { content: 'x', source: 'skill-pdf' },
      { content: 'x', source: 'agent-42' },
      { content: 'x', isAutopilotContinuation: true },
    ]) {
      expect(copilotTurn({ type: 'user.message', data })).toBeNull();
    }
    expect(copilotTurn({ type: 'user.message', data: { content: ' x ', source: 'user' } })).toEqual({
      role: 'user',
      text: 'x',
    });
  });

  it('gives nothing for other event types, blank content or a missing data object', () => {
    expect(copilotTurn({ type: 'tool.execution_complete', data: { content: 'x' } })).toBeNull();
    expect(copilotTurn({ type: 'assistant.message', data: { content: '   ' } })).toBeNull();
    expect(copilotTurn({ type: 'user.message' })).toBeNull();
    expect(copilotTurn({ type: 'user', data: { content: 'x' } })).toBeNull();
  });
});

describe('copilotTranscriptFor', () => {
  it('finds <COPILOT_HOME>/session-state/<id>/events.jsonl', () => {
    const file = writeCopilotSessionLog(path.join(dir, '.copilot'), 'copilot-sess-1', copilotEventsJsonl());
    expect(copilotTranscriptFor('copilot-sess-1')).toBe(file);
  });

  it('gives null for a missing log or an id that could leave session-state', () => {
    writeCopilotSessionLog(path.join(dir, '.copilot'), 'copilot-sess-1', copilotEventsJsonl());
    expect(copilotTranscriptFor('other-session')).toBeNull();
    for (const id of ['..', '../copilot-sess-1', 'a/b', 'a\\b', '']) expect(copilotTranscriptFor(id)).toBeNull();
  });
});

describe('a transcript with no line id', () => {
  const RULE = 'Never commit directly to `main`';
  const OTHER = 'The staging box is rebuilt every Monday morning.';

  it.each([
    ['plain', `No: ${RULE}. Please fix it.`],
    ['bold, with an address', `No: **${RULE}**. Tell dev@example.invalid about it.`],
    ['long enough to be cut', `No: ${RULE}. ${'Please keep the change small. '.repeat(90)}`],
  ])('gives the rule and its message one hash, and each message its own: %s', async (_name, typed) => {
    vi.stubEnv('HIPPO_HOME', makeRoot('copilot-global'));
    const { root } = makeStore('copilot-project');
    const events = [typed, OTHER].map((content) => JSON.stringify({ type: 'user.message', data: { content } }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: collectSessionTurns(events.join('\n')),
      sessionId: 'cop-1',
      saveMessages: true,
      dryRun: false,
      global: false,
    });
    const rows = loadAllEntries(root, 'default');
    const [rule] = rows.filter((e) => e.content === RULE);
    const messages = rows.filter((e) => e.kind === 'raw');
    const refs = messages.map((e) => e.artifactRef);
    expect(messages).toHaveLength(2);
    expect(new Set(refs).size).toBe(2);
    for (const ref of refs) expect(ref).toMatch(/^session:cop-1\/[0-9a-f]+$/);
    expect(rule.artifactRef).toBe(messages.find((e) => e.content.startsWith('No:'))?.artifactRef);
  });
});

describe('the reference of a captured message', () => {
  const RULE = 'Never commit directly to `main`';
  const event = (content: string, id?: string) => JSON.stringify({ type: 'user.message', data: { content }, id });

  const capture = async (
    jsonl: string,
    over: { sessionId?: string; transcriptPath?: string; sessionTurns?: undefined },
  ) => {
    vi.stubEnv('HIPPO_HOME', makeRoot('copilot-ref-global'));
    const { root } = makeStore('copilot-ref');
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: collectSessionTurns(jsonl),
      saveMessages: true,
      dryRun: false,
      global: false,
      ...over,
    });
    return loadAllEntries(root, 'default');
  };

  it('names the session by the transcript that capture finds by itself', async () => {
    const projects = path.join(dir, 'projects', 'p');
    fs.mkdirSync(projects, { recursive: true });
    const content = `No: ${RULE}. Please fix it.`;
    const line = { type: 'user', uuid: 'line-3', message: { role: 'user', content } };
    fs.writeFileSync(path.join(projects, 'found-7.jsonl'), JSON.stringify(line));
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    const rows = await capture('', { sessionTurns: undefined });
    expect(rows.map((e) => e.artifactRef)).toEqual(['session:found-7/line-3', 'session:found-7/line-3']);
  });

  it.each([
    ['the folder name of a Copilot log', ['cop-9', 'events.jsonl'], 'cop-9'],
    ['the session id in a Codex file name', ['rollout-2026-12-29T01-02-03-s1.jsonl'], 's1'],
  ])('holds the id of its line, under %s', async (_name, parts, id) => {
    const transcriptPath = path.join(dir, ...parts);
    const rows = await capture(event(`No: ${RULE}. Please fix it.`, 'e2'), { transcriptPath });
    expect(rows.map((e) => e.artifactRef)).toEqual([`session:${id}/e2`, `session:${id}/e2`]);
  });

  it('tells apart two long messages that differ only after the cut', async () => {
    const start = 'Please keep the change small. '.repeat(90);
    const jsonl = [`${start}\nNo: ${RULE}.`, `${start}\nThe staging box is rebuilt on Monday.`]
      .map((content) => event(content))
      .join('\n');
    const [first, second] = userMessageItems(collectSessionTurns(jsonl), (text) => text, 'cop-1');
    expect(first.content).toBe(second.content);
    expect(first.artifactRef).not.toBe(second.artifactRef);
    const rows = await capture(jsonl, { sessionId: 'cop-1' });
    expect(rows.find((e) => e.content === RULE)?.artifactRef).toBe(first.artifactRef);
  });
});
