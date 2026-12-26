// A window can be saved early, by another window of its folder closing; its own close reads it again.
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadActiveTaskSnapshot, loadAllEntries, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const message = (role: string, type: string, text: string): string =>
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } }) + '\n';

describe('a Codex session saved twice', () => {
  it('leaves the next session a handoff, and adds only the rest the second time, with no double rows', async () => {
    const root = makeRoot('codex-twice', { init: false });
    const project = path.join(root, 'project');
    const store = path.join(project, '.hippo');
    const codexHome = path.join(root, '.codex');
    initTestStore(store);
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const rollout = path.join(codexHome, 'sessions', 'rollout-s1.jsonl');
    const meta = JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: project } }) + '\n';
    const request = message('user', 'input_text', 'My manager Zebedee wants the plan by Friday');
    fs.writeFileSync(rollout, meta + request + message('user', 'input_text', 'ok'));
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), JSON.stringify({ session_id: 's1' }) + '\n');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HIPPO_HOME: path.join(root, 'global'),
      HOME: root,
      USERPROFILE: root,
    };
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.HIPPO_SESSION_ID;
    const close = async (): Promise<string[]> => {
      const args = ['__codex-session-end-worker', '--codex-home', codexHome, '--log-file', path.join(root, 'end.log')];
      expect((await runCliAs(args, { cwd: project, env })).status).toBe(0);
      return loadAllEntries(store, 'default')
        .map((entry) => entry.content)
        .sort();
    };

    const early = await close();
    expect(early).toEqual(['My manager Zebedee wants the plan by Friday']);
    const handoff = (await runCliAs(['handoff', 'latest'], { cwd: project, env })).stdout;
    expect(handoff).toContain('s1');
    expect(handoff).toContain('- Task: My manager Zebedee wants the plan');
    const snapshot = { task: 'Write the plan', summary: 's', nextStep: 'n', source: 'cli', sessionId: 's1' };
    saveActiveTaskSnapshot(store, 'default', snapshot);
    fs.appendFileSync(rollout, message('user', 'input_text', 'My landlord Quillon raises the rent in March'));
    expect(await close()).toEqual(['My landlord Quillon raises the rent in March', ...early]);
    expect(loadActiveTaskSnapshot(store, 'default')).toBeNull();
  });
});
