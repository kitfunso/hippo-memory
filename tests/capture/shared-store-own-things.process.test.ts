// A shared store takes one person's chat, commits or agent notes only when that person asks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runDailyMaintenance } from '../../src/surface/cli/scheduler.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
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

const RULE = 'From now on, always install with `yarn`';
const REMOTE = 'github.com/example/billing';
const OTHER_REMOTE = 'github.com/example/ledger';
const CHAT_START = [['context', '--pinned-only'], ['session-rules']];
type Turn = readonly ['user' | 'assistant', string];

describe('a rule typed on a shared store', () => {
  // Two people's checkouts of one repository, another repository and a folder with no remote, all of one name.
  let ana: string;
  let bob: string;
  let other: string;
  let plain: string;

  function linked(owner: string, repository?: string): string {
    const dir = path.join(home, owner, 'billing');
    fs.mkdirSync(dir, { recursive: true });
    if (repository) {
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args]);
      git('init', '-q');
      git('remote', 'add', 'origin', `https://github.com/example/${repository}.git`);
    }
    fs.symlinkSync(store, path.join(dir, '.hippo'), 'junction');
    return dir;
  }

  beforeEach(() => {
    delete env.HIPPO_TENANT;
    delete env.HIPPO_CAPTURE_SCRIPTED;
    [ana, bob] = [linked('ana', 'billing'), linked('bob', 'billing')];
    [other, plain] = [linked('carl', 'ledger'), linked('dee')];
  });

  function chat(id: string, turns: readonly Turn[], day = 1, cwd?: string): string {
    const file = path.join(home, `${id}.jsonl`);
    const lines = turns.map(([role, text]) => {
      const content = role === 'user' ? text : [{ type: 'text', text }];
      return { type: role, cwd, timestamp: `2026-01-0${day}T10:00:00.000Z`, message: { role, content } };
    });
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    return file;
  }

  const endChat = (cwd: string, id: string, turns: readonly Turn[], day?: number): Promise<void> =>
    hippo(['__session-end-worker', '--transcript', chat(id, turns, day), '--session-id', id], cwd);

  const type = (cwd: string, id: string, text: string, day?: number): Promise<void> =>
    endChat(cwd, id, [['user', text]], day);

  async function printed(args: readonly string[], cwd: string): Promise<string> {
    const run = await runCliAs(args, { cwd, env });
    expect(run.status).toBe(0);
    return run.stdout;
  }

  /** Both chat-start hooks print `text` in `cwd`, or neither does. */
  async function expectAtStart(cwd: string, text: string, shown = true): Promise<void> {
    for (const args of CHAT_START) {
      const out = await printed(args, cwd);
      if (shown) expect(out).toContain(text);
      else expect(out).not.toContain(text);
    }
  }

  const rowsOf = (text: string) =>
    loadAllEntries(store, 'default').filter((e) => e.source !== 'session-digest' && e.content.includes(text));

  /** What the home store of the person at this PC holds. */
  const atHome = () => loadAllEntries(path.join(home, 'global'), 'default');

  const namesOf = (text: string) =>
    rowsOf(text)
      .map((e) => e.originProject)
      .sort();

  function seed(content: string, originProject: string | null, scope: string | null = null): string {
    const row = createMemory(content, {
      tags: ['rule', 'captured', 'from-user'],
      source: 'capture',
      confidence: 'observed',
      pinned: true,
      scope,
    });
    writeEntry(store, { ...row, originProject });
    return row.id;
  }

  it('shows at each chat start of its repository, and in no other folder of that name', async () => {
    await type(ana, 's1', RULE);
    expect(namesOf(RULE)).toEqual([REMOTE]);
    await expectAtStart(ana, RULE);
    await expectAtStart(bob, RULE);
    await expectAtStart(other, RULE, false);
    await expectAtStart(plain, RULE, false);
  });

  const codexWorker = async (): Promise<void> => {
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
    const typed = { type: 'message', role: 'user', content: [{ type: 'input_text', text: RULE }] };
    const lines = [
      { type: 'session_meta', payload: { id: 's1', cwd: ana } },
      { type: 'response_item', payload: typed },
    ];
    const rollout = path.join(codexHome, 'sessions', 'rollout-s1.jsonl');
    fs.writeFileSync(rollout, lines.map((line) => JSON.stringify(line) + '\n').join(''));
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), JSON.stringify({ session_id: 's1' }) + '\n');
    await hippo(['__codex-session-end-worker', '--codex-home', codexHome], ana);
  };
  const lastSession = (): Promise<void> =>
    hippo(['capture', '--last-session', '--transcript', chat('s1', [['user', RULE]])], ana);

  it.each([
    ['the Codex worker', codexWorker],
    ['capture --last-session', lastSession],
  ])('takes the remote id through %s', async (_, save) => {
    await save();
    expect(namesOf(RULE)).toEqual([REMOTE]);
  });

  const projectFile = (): void => {
    for (const dir of [ana, bob, other, plain]) {
      fs.writeFileSync(path.join(dir, '.hippo-project.json'), JSON.stringify({ id: 'billing' }));
    }
  };
  const remoteRuleOff = (): void => {
    fs.mkdirSync(path.join(home, 'global'), { recursive: true });
    const config = JSON.stringify({ projectIdentity: { remote: false } });
    fs.writeFileSync(path.join(home, 'global', 'config.json'), config);
  };

  it.each([
    ['a project file gives the folder name', projectFile],
    ['projectIdentity.remote is false', remoteRuleOff],
  ])('still takes the remote id when %s', async (_, arrange) => {
    arrange();
    await type(ana, 's1', RULE);
    expect(namesOf(RULE)).toEqual([REMOTE]);
    await expectAtStart(bob, RULE);
    await expectAtStart(other, RULE, false);
    await expectAtStart(plain, RULE, false);
  });

  it('typed in two repositories gives each its own row', async () => {
    await type(ana, 's1', RULE);
    await type(other, 's2', RULE);
    expect(namesOf(RULE)).toEqual([REMOTE, OTHER_REMOTE]);
    await expectAtStart(ana, RULE);
    await expectAtStart(other, RULE);
  });

  it.each([
    ['hippo remember', () => hippo(['remember', RULE], ana)],
    ['an earlier release', async () => void seed(RULE, null)],
  ])('is not stopped by the same words saved with no name by %s', async (_, save) => {
    await save();
    await type(ana, 's1', RULE);
    expect(namesOf(RULE)).toEqual([REMOTE, null].sort());
    await expectAtStart(bob, RULE);
  });

  it("is replaced by a second member's correction, in its own repository only", async () => {
    const correction = 'From now on, use `pnpm`, `yarn` is no longer used';
    await type(ana, 's1', RULE);
    await type(other, 's2', RULE);
    await type(bob, 's3', correction, 2);
    const byName = new Map(rowsOf(RULE).map((e) => [e.originProject, e.supersededBy]));
    expect(byName.get(REMOTE)).toBe(rowsOf(correction)[0]?.id);
    expect(byName.get(OTHER_REMOTE)).toBeFalsy();
    for (const dir of [ana, bob]) {
      await expectAtStart(dir, correction);
      await expectAtStart(dir, RULE, false);
    }
    await expectAtStart(other, RULE);
  });

  it('stays forgotten when the same chat is saved again', async () => {
    await type(ana, 's1', RULE);
    await expectAtStart(bob, RULE);
    await hippo(['forget', rowsOf(RULE)[0].id], ana);
    const again = ['capture', '--last-session', '--transcript', path.join(home, 's1.jsonl')];
    expect(await printed(again, bob)).toContain('1 rejected');
    await expectAtStart(bob, RULE, false);
  });

  it('once forgotten is not said again when its chat ends', async () => {
    const turns: readonly Turn[] = [
      ['user', RULE],
      ['assistant', 'I will always install with `yarn` in this repository. The build of the Alder service is green.'],
    ];
    const file = chat('s1', turns, 1, ana);
    await hippo(['capture', '--last-session', '--transcript', file], ana);
    await hippo(['forget', rowsOf(RULE)[0].id], ana);
    await hippo(['__session-end-worker', '--transcript', file, '--session-id', 's1'], ana);
    expect([...loadAllEntries(store, 'default'), ...atHome()]).toEqual([]);
  });

  it('does not come back from an old chat after a supersede of its unnamed row', async () => {
    const fresh = 'From now on, always run `vitest` before a push';
    await hippo(['supersede', seed(RULE, null), 'From now on, always install with `bun`'], ana);
    const old = chat('s1', [
      ['user', RULE],
      ['user', fresh],
    ]);
    await hippo(['capture', '--last-session', '--transcript', old], ana);
    expect(namesOf(fresh)).toEqual([REMOTE]);
    expect(namesOf(RULE)).toEqual([null]);
  });

  const reply = 'Never deploy the Quartz job on a Friday';
  const note = 'We decided to keep the Alder table in one file';
  const pinned = 'Always sign the Harrier release by hand';
  const piped = 'Never ship the Osprey build without notes';
  const sameChat: readonly Turn[] = [
    ['user', note],
    ['assistant', reply],
  ];
  const pipe = async (): Promise<void> => {
    expect(hippoRun(['capture', '--stdin'], { cwd: ana, env, input: piped }).status).toBe(0);
  };

  const foundChat = async (): Promise<void> => {
    env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
    const folder = path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'some-folder');
    fs.mkdirSync(folder, { recursive: true });
    fs.renameSync(chat('s1', [['user', RULE]]), path.join(folder, 's1.jsonl'));
    await hippo(['capture', '--last-session'], ana);
  };

  it('takes no line of the reply, as the agent said it', async () => {
    await endChat(ana, 's1', sameChat);
    expect([...loadAllEntries(store, 'default'), ...atHome()].map((e) => e.content)).toEqual([note]);
  });

  it('sends the text of capture --stdin, which the agent can have written, to the home store', async () => {
    await pipe();
    expect(loadAllEntries(store, 'default')).toEqual([]);
    expect(atHome().map((e) => [e.content, e.originProject])).toEqual([[piped, REMOTE]]);
  });

  it.each([
    ['an unpinned note of the chat', note, () => endChat(ana, 's1', sameChat)],
    ['remember --pin', pinned, () => hippo(['remember', pinned, '--pin'], ana)],
    ['a typed rule in a folder with no remote', RULE, () => type(plain, 's1', RULE)],
    ['a typed rule in a chat that capture found by itself', RULE, foundChat],
  ])('leaves %s with no name', async (_, text, save) => {
    await save();
    expect(namesOf(text)).toEqual([null]);
  });

  it('opens no note that a scope closed', async () => {
    const open = 'Always keep the Harrier release ledger open';
    const restricted = 'Always keep the Harrier payroll ledger sealed';
    const personal = 'Always keep the Harrier salary ledger sealed';
    seed(open, REMOTE);
    seed(restricted, REMOTE, 'team:private:payroll');
    seed(personal, REMOTE, 'personal:private:user:ana');
    const recalls = [
      ['recall', 'Harrier ledger'],
      ['recall', 'Harrier ledger', '--cross-project'],
    ];
    for (const args of [...CHAT_START, ...recalls]) {
      const [here, there] = [await printed(args, bob), await printed(args, other)];
      expect(here).toContain(open);
      for (const text of [restricted, personal]) expect(here + there).not.toContain(text);
    }
    expect(await printed(['recall', 'Harrier ledger', '--cross-project'], other)).toContain(open);
  });
});
