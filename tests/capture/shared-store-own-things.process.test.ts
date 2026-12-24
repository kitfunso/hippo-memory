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

describe('a shared store', () => {
  it('saves no typed message at session end', async () => {
    const transcript = path.join(home, 's1.jsonl');
    const typed = { role: 'user', content: 'my private view is that the Zebedee contract ends in May' };
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: typed }) + '\n');
    await hippo(['__session-end-worker', '--transcript', transcript, '--session-id', 's1']);
    expect(saved()).toEqual([]);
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
