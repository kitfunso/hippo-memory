// A session run in the home folder writes to the global store, which every project reads.
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { loadActiveTaskSnapshot, loadAllEntries, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { makeRoot, openStoreAt } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';

const TYPED = 'My manager Zebedee wants the layoffs plan by Friday';
const DECISION = 'We decided to use Postgres for the billing queue';

let home: string;
let globalRoot: string;

beforeEach(() => {
  home = makeRoot('home-messages', { init: false });
  globalRoot = path.join(home, '.hippo');
  initTestStore(globalRoot);
});

async function endIn(cwd: string, args: string[]): Promise<string[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: globalRoot, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
  const run = await runCliAs([...args, '--log-file', path.join(home, 'end.log')], { cwd, env });
  expect(run.status).toBe(0);
  return loadAllEntries(globalRoot, 'default').map((entry) => entry.content);
}

function handoffs(): string {
  const db = openStoreAt(globalRoot);
  try {
    return JSON.stringify(db.prepare('SELECT * FROM session_handoffs').all());
  } finally {
    db.close();
  }
}

function writeTranscript(name: string, lines: readonly object[]): string {
  const file = path.join(home, name);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

function expectDecisionOnly(saved: readonly string[]): void {
  expect(saved.filter((content) => content.includes('Zebedee'))).toEqual([]);
  expect(saved).toContain(DECISION);
}

function claudeSession(): string[] {
  const transcript = writeTranscript('claude.jsonl', [
    { type: 'user', message: { role: 'user', content: TYPED } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: DECISION }] } },
  ]);
  return ['__session-end-worker', '--transcript', transcript, '--session-id', 's1'];
}

function codexSession(cwd: string): string[] {
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const message = (role: string, type: string, text: string) => ({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type, text }] },
  });
  writeTranscript(path.join('.codex', 'sessions', 'rollout-s2.jsonl'), [
    { type: 'session_meta', payload: { id: 's2', cwd } },
    message('user', 'input_text', TYPED),
    message('assistant', 'output_text', DECISION),
  ]);
  fs.writeFileSync(path.join(codexHome, 'history.jsonl'), JSON.stringify({ session_id: 's2' }) + '\n');
  return ['__codex-session-end-worker', '--codex-home', codexHome];
}

describe('a session that ran in the home folder', () => {
  it('saves its decisions from Claude Code and no typed message', async () => {
    expectDecisionOnly(await endIn(home, claudeSession()));
  });

  it('saves its decisions from Codex and no typed message', async () => {
    expectDecisionOnly(await endIn(home, codexSession(home)));
  });

  it('keeps a hand-over note that quotes the task', async () => {
    await endIn(home, claudeSession());
    expect(handoffs()).toContain('Zebedee');
  });
});

describe('a session that ran in a git folder with no store', () => {
  let folder: string;

  beforeEach(() => {
    folder = path.join(makeRoot('no-store', { init: false }), 'northwind');
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  });

  it.each([
    ['Claude Code', claudeSession],
    ['Codex', () => codexSession(folder)],
  ])('writes no hand-over note from %s and keeps the decision under the project', async (_host, session) => {
    expectDecisionOnly(await endIn(folder, session()));
    expect(handoffs()).toBe('[]');
    const decision = loadAllEntries(globalRoot, 'default').find((entry) => entry.content === DECISION);
    expect(decision?.originProject).toMatch(/^northwind~/);
  });

  it('writes no hand-over note from its own snapshot, and closes the snapshot', async () => {
    const snapshot = { task: TYPED, summary: 's', nextStep: 'n', source: 'cli', sessionId: 's1' };
    saveActiveTaskSnapshot(globalRoot, 'default', snapshot);
    await endIn(folder, claudeSession());
    expect(handoffs()).toBe('[]');
    expect(loadActiveTaskSnapshot(globalRoot, 'default')).toBeNull();
  });
});
