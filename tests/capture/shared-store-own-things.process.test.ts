// A shared store takes one person's chat, commits or agent notes only when that person asks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDailyMaintenance } from '../../src/surface/cli/scheduler.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';

let home: string;
let project: string;
let store: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = fs.realpathSync.native(makeRoot('shared-own-things', { init: false }));
  project = path.join(home, 'scan', 'team');
  store = path.join(project, '.hippo');
  initTestStore(store);
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ sharedStore: true }));
  env = {
    ...process.env,
    HIPPO_HOME: path.join(home, 'global'),
    HOME: home,
    USERPROFILE: home,
    HIPPO_AGENT_MEMORY_TOOLS: 'claude-code',
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
});

async function hippo(args: readonly string[], cwd = project): Promise<void> {
  expect((await runCliAs(args, { cwd, env })).status).toBe(0);
}

const saved = (): string[] => loadAllEntries(store, 'default').map((entry) => entry.content);

/** Writes one Claude Code memory note for the project and returns its session's transcript path. */
function claudeNote(): string {
  const notes = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(path.join(notes, 'memory'), { recursive: true });
  const note = '---\nname: private-note\ntype: feedback\n---\nMy private view: the Quillon vendor costs too much.\n';
  fs.writeFileSync(path.join(notes, 'memory', 'private_note.md'), note);
  return path.join(notes, 's.jsonl');
}

function commitFix(): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args]);
  git('init', '-q');
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'a');
  git('commit', '-q', '--allow-empty', '-m', 'fix: never retry the billing webhook because it double charges');
}

async function endSession(): Promise<void> {
  const transcript = path.join(home, 's1.jsonl');
  const typed = { role: 'user', content: 'my private view is that the Zebedee contract ends in May' };
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'Noted, I will plan for it.' }] };
  const lines = [
    { type: 'user', message: typed },
    { type: 'assistant', message: reply },
  ];
  fs.writeFileSync(transcript, lines.map((line) => JSON.stringify(line) + '\n').join(''));
  await hippo(['__session-end-worker', '--transcript', transcript, '--session-id', 's1']);
}

function handoffs(): string {
  const db = openHippoDb(store);
  try {
    return JSON.stringify(db.prepare('SELECT * FROM session_handoffs').all());
  } finally {
    closeHippoDb(db);
  }
}

describe('a shared store', () => {
  it('saves no typed message at session end, as a memory or in a handoff', async () => {
    await endSession();
    expect(saved()).toEqual([]);
    expect(handoffs()).toBe('[]');
  });

  it('saves no typed message in the handoff of a Codex session', async () => {
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const text = 'my private view is that the Zebedee contract ends in May';
    const typed = { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
    const lines = [
      { type: 'session_meta', payload: { id: 's1', cwd: project } },
      { type: 'response_item', payload: typed },
    ];
    const rollout = path.join(codexHome, 'sessions', 'rollout-s1.jsonl');
    fs.writeFileSync(rollout, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), JSON.stringify({ session_id: 's1' }) + '\n');
    const log = path.join(home, 'end.log');
    await hippo(['__codex-session-end-worker', '--codex-home', codexHome, '--log-file', log]);
    expect(fs.readFileSync(log, 'utf8')).toContain('skip: no snapshot or transcript for session');
    expect(handoffs()).toBe('[]');
  });

  it('differs from an own store, which keeps its handoff', async () => {
    fs.writeFileSync(path.join(store, 'config.json'), '{}');
    await endSession();
    expect(handoffs()).toContain('Zebedee');
  });

  it('takes agent notes from `import --agents`, not from the note-written worker', async () => {
    const log = path.join(home, 'import.log');
    await hippo(['__note-import-worker', '--transcript', claudeNote(), '--cwd', project, '--log-file', log]);
    expect(saved()).toEqual([]);
    expect(fs.readFileSync(log, 'utf8')).toContain('Shared store: skipped learning');
    await hippo(['import', '--agents']);
    expect(saved().join()).toContain('Quillon');
  });

  it('learns no commits and imports no notes from `init --scan`', async () => {
    commitFix();
    claudeNote();
    await hippo(['init', '--scan', path.join(home, 'scan'), '--no-hooks', '--no-schedule'], home);
    expect(saved()).toEqual([]);
  });

  it('with a config.json that cannot be read does not stop the daily job for later projects', () => {
    const [first, last] = ['first', 'last'].map((name) => path.join(home, name));
    for (const dir of [first, last]) initTestStore(path.join(dir, '.hippo'));
    fs.writeFileSync(path.join(store, 'config.json'), '{ "sharedStore": true, }');
    const run = vi.fn();
    runDailyMaintenance([first, project, last], run);
    expect(run.mock.calls.map(([cwd, args]) => [path.basename(String(cwd)), args[0]])).toEqual([
      ['first', 'learn'],
      ['first', 'sleep'],
      ['team', 'sleep'],
      ['last', 'learn'],
      ['last', 'sleep'],
    ]);
  });

  it('is slept but not learned into by the daily job, unlike an unshared store', () => {
    const own = path.join(home, 'own');
    initTestStore(path.join(own, '.hippo'));
    const run = vi.fn();
    runDailyMaintenance([project, own], run);
    expect(run.mock.calls.map(([cwd, args]) => [path.basename(String(cwd)), args[0]])).toEqual([
      ['team', 'sleep'],
      ['own', 'learn'],
      ['own', 'sleep'],
    ]);
  });
});
