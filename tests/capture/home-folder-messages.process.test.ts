// A session run in the home folder writes to the global store, which every project reads.
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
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

async function endInHome(args: string[]): Promise<string[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: globalRoot, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
  const run = await runCliAs([...args, '--log-file', path.join(home, 'end.log')], { cwd: home, env });
  expect(run.status).toBe(0);
  return loadAllEntries(globalRoot, 'default').map((entry) => entry.content);
}

function writeTranscript(name: string, lines: readonly object[]): string {
  const file = path.join(home, name);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

function expectDecisionOnly(saved: readonly string[]): void {
  expect(saved.filter((content) => content.includes('Zebedee'))).toEqual([]);
  expect(saved.filter((content) => content.includes('Postgres'))).toHaveLength(1);
}

describe('a session that ran in the home folder', () => {
  it('saves its decisions from Claude Code and no typed message', async () => {
    const transcript = writeTranscript('claude.jsonl', [
      { type: 'user', message: { role: 'user', content: TYPED } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: DECISION }] } },
    ]);
    expectDecisionOnly(await endInHome(['__session-end-worker', '--transcript', transcript, '--session-id', 's1']));
  });

  it('saves its decisions from Codex and no typed message', async () => {
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const message = (role: string, type: string, text: string) => ({
      type: 'response_item',
      payload: { type: 'message', role, content: [{ type, text }] },
    });
    writeTranscript(path.join('.codex', 'sessions', 'rollout-s2.jsonl'), [
      { type: 'session_meta', payload: { id: 's2', cwd: home } },
      message('user', 'input_text', TYPED),
      message('assistant', 'output_text', DECISION),
    ]);
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), JSON.stringify({ session_id: 's2' }) + '\n');
    expectDecisionOnly(await endInHome(['__codex-session-end-worker', '--codex-home', codexHome]));
  });
});
