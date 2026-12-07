// Every command that imports agent memories, run through the built CLI in a scratch home (plan design 11).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { claudeFolderName } from '../../src/domain/agent-memories/claude-code.js';
import { isInitialized, resolveProjectIdentity } from '../../src/host/project-identity.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { runCliCommand } from '../../src/surface/cli/cli-runtime.js';
import { handleImport } from '../../src/surface/cli/memory-import.js';
import { globalLink } from '../_helpers/moved-global.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { removeDirOfWorker } from '../_helpers/remove-dir.js';
import { waitFor } from '../_helpers/wait-for.js';

const HIPPO_BIN = resolve(__dirname, '..', '..', 'bin', 'hippo.js');
const dirs: string[] = [];

afterEach(() => {
  // A detached import worker that post-compact started may still hold its folder as its cwd.
  for (const dir of dirs.splice(0)) removeDirOfWorker(dir);
});

function tmp(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'hippo-agentmem-cli-')));
  dirs.push(dir);
  return dir;
}

interface Box {
  readonly home: string;
  readonly global: string;
  readonly project: string;
}

function box(): Box {
  const project = tmp();
  execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
  return { home: tmp(), global: join(tmp(), 'global'), project };
}

function env(b: Box, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: b.home,
    USERPROFILE: b.home,
    APPDATA: join(b.home, 'AppData', 'Roaming'),
    HIPPO_HOME: b.global,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
  for (const key of [
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'XDG_DATA_HOME',
    'HIPPO_AGENT_MEMORY_TOOLS',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
  ]) {
    delete out[key];
  }
  return { ...out, ...extra };
}

function hippoSpawned(
  b: Box,
  cwd: string,
  args: string[],
  opts: { extra?: Record<string, string>; input?: string } = {},
): string {
  return execFileSync(process.execPath, [HIPPO_BIN, ...args], {
    cwd,
    env: env(b, opts.extra),
    input: opts.input ?? '',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

/** In process, as hippoSpawned would run it: stdout back, or a throw on a non-zero exit. The first case keeps the spawn. */
async function hippo(
  b: Box,
  cwd: string,
  args: string[],
  opts: { extra?: Record<string, string>; input?: string } = {},
): Promise<string> {
  const r = await runCliAs(args, { cwd, env: env(b, opts.extra), input: opts.input ?? '' });
  if (r.status !== 0) throw new Error(`hippo ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

function note(dir: string, file: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\nname: ${file}\ntype: feedback\n---\n${body}\n`, 'utf8');
}

const projectNotes = (b: Box, project = b.project): string =>
  join(b.home, '.claude', 'projects', claudeFolderName(project), 'memory');

/** Claude Code's user folder is whatever `autoMemoryDirectory` in its user settings names. */
function userNotes(b: Box): string {
  const dir = join(b.home, 'automem');
  mkdirSync(join(b.home, '.claude'), { recursive: true });
  writeFileSync(join(b.home, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: dir }), 'utf8');
  return dir;
}

type MemoryEntryRow = ReturnType<typeof loadAllEntries>[number];

const imported = (root: string): string[] =>
  isInitialized(root)
    ? loadAllEntries(root, 'default')
        .filter((e) => e.source?.startsWith('agent-memory:'))
        .map((e) => e.content)
        .sort()
    : [];

const PROJECT_NOTE = 'Run the schema check before this service deploys.';
const USER_NOTE = 'The user prefers short replies with the answer first.';

describe('hippo init', () => {
  it('imports the project notes into the local store and the user notes into the global store, on every run', () => {
    const b = box();
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);

    const out = hippoSpawned(b, b.project, ['init', '--no-hooks', '--no-schedule']);
    expect(out).toContain('Imported 2 agent memories (Claude Code 2).');
    expect(imported(join(b.project, '.hippo'))).toEqual([PROJECT_NOTE]);
    expect(imported(b.global)).toEqual([USER_NOTE]);

    const later = 'The staging database moved to the eu-central region.';
    note(projectNotes(b), 'staging.md', later);
    expect(hippoSpawned(b, b.project, ['init', '--no-hooks', '--no-schedule'])).toContain(
      'Imported 1 agent memory (Claude Code 1).',
    );
    expect(imported(join(b.project, '.hippo'))).toEqual([PROJECT_NOTE, later].sort());
  });

  it('imports nothing with --no-learn, or with the tools variable set to none', async () => {
    const b = box();
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);

    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule', '--no-learn']);
    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule'], { extra: { HIPPO_AGENT_MEMORY_TOOLS: 'none' } });
    expect(imported(join(b.project, '.hippo'))).toEqual([]);
    expect(imported(b.global)).toEqual([]);
  });

  it('--global runs the user pass, also on a global store that already exists', async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--global', '--no-learn']);
    note(userNotes(b), 'voice.md', USER_NOTE);

    expect(await hippo(b, b.project, ['init', '--global'])).toContain('Already initialized global store');
    expect(imported(b.global)).toEqual([USER_NOTE]);
    expect(isInitialized(join(b.project, '.hippo'))).toBe(false);
  });

  it("--scan runs each repository's project pass, then the user pass once, in one line", async () => {
    const b = box();
    const scan = tmp();
    const repos = ['alpha', 'beta'].map((name) => {
      const repo = join(scan, name);
      mkdirSync(repo);
      execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
      note(projectNotes(b, repo), 'own.md', `The ${name} service pins its toolchain in the lockfile.`);
      return repo;
    });
    note(userNotes(b), 'voice.md', USER_NOTE);

    const out = await hippo(b, scan, ['init', '--scan', scan, '--no-schedule', '--days', '1']);
    expect(out.match(/Imported \d+ agent memor/g)).toEqual(['Imported 3 agent memor']);
    expect(out).toContain('Imported 3 agent memories (Claude Code 3).');
    for (const [i, repo] of repos.entries()) {
      expect(imported(join(repo, '.hippo'))).toEqual([
        `The ${['alpha', 'beta'][i]} service pins its toolchain in the lockfile.`,
      ]);
    }
    expect(imported(b.global)).toEqual([USER_NOTE]);
  });
});

describe('hippo setup', () => {
  it('imports the user notes into the global store; --dry-run writes nothing', async () => {
    const b = box();
    note(userNotes(b), 'voice.md', USER_NOTE);

    expect(await hippo(b, b.project, ['setup', '--dry-run', '--no-schedule'])).toContain(
      '[dry-run] Imported 1 agent memory (Claude Code 1).',
    );
    expect(imported(b.global)).toEqual([]);

    expect(await hippo(b, b.project, ['setup', '--no-schedule'])).toContain('Imported 1 agent memory (Claude Code 1).');
    expect(imported(b.global)).toEqual([USER_NOTE]);
  });
});

describe('hippo sleep', () => {
  it('imports new notes, skips them on --no-learn, and writes nothing on --dry-run', async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule', '--no-learn']);
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    const local = join(b.project, '.hippo');

    expect(await hippo(b, b.project, ['sleep', '--dry-run'])).toContain('import --agents --dry-run');
    await hippo(b, b.project, ['sleep', '--no-learn']);
    expect(imported(local)).toEqual([]);

    expect(await hippo(b, b.project, ['sleep'])).toContain('Imported 1 agent memory (Claude Code 1).');
    expect(imported(local)).toEqual([PROJECT_NOTE]);
  });

  it('on a shared store, init and sleep skip learning with one line each and import nothing', async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule', '--no-learn']);
    const local = join(b.project, '.hippo');
    writeFileSync(join(local, 'config.json'), JSON.stringify({ sharedStore: true }));
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);

    const skipped = "Shared store: skipped learning from this account's git commits and coding agents' own memories.";
    for (const args of [['init', '--no-hooks', '--no-schedule'], ['sleep'], ['sleep', '--dry-run']]) {
      const out = await hippo(b, b.project, args);
      expect(out.split(skipped), args.join(' ')).toHaveLength(2);
      expect(out).not.toContain('Imported');
    }
    expect(imported(local)).toEqual([]);
    expect(imported(b.global)).toEqual([]);
  });
});

describe('hippo import --agents', () => {
  it("--dry-run prints each tool's home and folders and what would change, and writes nothing", async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule', '--no-learn']);
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    const local = join(b.project, '.hippo');

    const dry = await hippo(b, b.project, ['import', '--agents', '--dry-run']);
    expect(dry).toContain('Agent memories (dry run, nothing written):');
    expect(dry).toContain(`Claude Code: ${join(b.home, '.claude')}`);
    expect(dry).toContain('1 note');
    expect(dry).toContain('would be 1 new');
    expect(dry).toContain(`Codex: ${join(b.home, '.codex')} (no memory folders found)`);
    expect(imported(local)).toEqual([]);

    expect(await hippo(b, b.project, ['import', '--agents'])).toContain('1 new');
    expect(imported(local)).toEqual([PROJECT_NOTE]);
  });

  it("--global imports the home folder's notes into the global store as user-global", async () => {
    const b = box();
    const HOME_NOTE = 'The home folder note says the laptop backs up at noon.';
    note(projectNotes(b, b.home), 'backup.md', HOME_NOTE);

    const dry = await hippo(b, b.project, ['import', '--agents', '--global', '--dry-run']);
    expect(dry.toLowerCase()).toContain(`project ${projectNotes(b, b.home)}: 1 note`.toLowerCase());
    await hippo(b, b.project, ['import', '--agents', '--global']);
    expect(imported(b.global)).toEqual([HOME_NOTE]);
    expect(loadAllEntries(b.global, 'default').find((e) => e.content === HOME_NOTE)?.originProject).toBe('');
  });

  it('--global keeps the home and user notes in the global store the command started with, after the HIPPO_HOME link moves', async ({
    skip,
  }) => {
    const home = globalLink('agentmem-global');
    if (home === null) return skip('this machine cannot make a folder link');
    const b = { ...box(), global: home.link };
    const HOME_NOTE = 'The home folder note says the laptop backs up at noon.';
    note(projectNotes(b, b.home), 'backup.md', HOME_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);
    const stubbed = env(b);
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'HIPPO_HOME', 'HIPPO_SKIP_AUTO_INTEGRATIONS']) {
      vi.stubEnv(key, stubbed[key]);
    }
    for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'HIPPO_AGENT_MEMORY_TOOLS']) {
      vi.stubEnv(key, undefined);
    }
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCliCommand(async () => {
        home.move();
        await handleImport({
          hippoRoot: join(b.project, '.hippo'),
          tenantId: 'default',
          args: [],
          flags: { agents: true, global: true },
        });
      });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
    expect([imported(home.started), imported(home.moved)]).toEqual([[HOME_NOTE, USER_NOTE].sort(), []]);
  });

  it('in a folder without a store, imports as session end does: the project notes into the global store under its origin', async () => {
    const b = box();
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);

    const dry = await hippo(b, b.project, ['import', '--agents', '--dry-run']);
    expect(dry.toLowerCase()).toContain(`project ${projectNotes(b)}: 1 note`.toLowerCase());
    expect(dry).toContain('would be 2 new');
    expect(imported(b.global)).toEqual([]);

    await hippo(b, b.project, ['import', '--agents']);
    const byText = new Map(
      loadAllEntries(b.global, 'default')
        .filter((e) => e.source?.startsWith('agent-memory:'))
        .map((e) => [e.content, e.originProject]),
    );
    expect(byText.get(PROJECT_NOTE)).toBe(resolveProjectIdentity(b.project).name);
    expect(byText.get(USER_NOTE)).toBe('');
    expect(isInitialized(join(b.project, '.hippo'))).toBe(false);
  });
});

describe('hooks in a folder without a store', () => {
  it('post-compact reads only the transcript folder, into the global store with the project as origin', async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--global', '--no-learn']);
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);
    const sub = join(b.project, 'packages', 'api');
    mkdirSync(sub, { recursive: true });
    const session = join(b.home, '.claude', 'projects', claudeFolderName(sub));
    const transcriptNote = 'The session folder note says the queue drains at midnight.';
    note(join(session, 'memory'), 'queue.md', transcriptNote);
    const transcript = join(session, 's1.jsonl');
    writeFileSync(transcript, '', 'utf8');

    const payload = JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: sub, trigger: 'auto' });
    await hippo(b, sub, ['post-compact'], { input: payload });

    const importedRows = () => loadAllEntries(b.global, 'default').filter((e) => e.source?.startsWith('agent-memory:'));
    await waitFor(() => importedRows().length > 0, {
      timeoutMs: 20_000,
      what: 'the detached worker imports the folder',
      retryOnThrow: true,
    });
    const rows = importedRows();
    expect(rows.map((e) => e.content)).toEqual([transcriptNote]);
    const origin = resolveProjectIdentity(b.project).name;
    expect(origin).not.toBe('');
    expect(rows[0].originProject).toBe(origin);
  });

  it('session end imports the project and transcript notes with the project as origin, then the user pass', async () => {
    const b = box();
    await hippo(b, b.project, ['init', '--global', '--no-learn']);
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    note(userNotes(b), 'voice.md', USER_NOTE);
    const sub = join(b.project, 'packages', 'api');
    mkdirSync(sub, { recursive: true });
    const session = join(b.home, '.claude', 'projects', claudeFolderName(sub));
    const transcriptNote = 'The session folder note says the queue drains at midnight.';
    note(join(session, 'memory'), 'queue.md', transcriptNote);
    const transcript = join(session, 's1.jsonl');
    writeFileSync(transcript, '', 'utf8');

    await hippo(b, sub, ['__session-end-worker', '--transcript', transcript, '--session-id', 's1']);

    const rows = loadAllEntries(b.global, 'default').filter((e) => e.source?.startsWith('agent-memory:'));
    const origin = resolveProjectIdentity(b.project).name;
    const byText = new Map(rows.map((e) => [e.content, e.originProject]));
    expect([...byText.keys()].sort()).toEqual([PROJECT_NOTE, USER_NOTE, transcriptNote].sort());
    expect(byText.get(PROJECT_NOTE)).toBe(origin);
    expect(byText.get(transcriptNote)).toBe(origin);
    expect(byText.get(USER_NOTE)).toBe('');
    expect(isInitialized(join(b.project, '.hippo'))).toBe(false);
  });

  it('a worktree and its main checkout share one global row of the Claude folder they share, and a worktree that gets a store leaves it to the main checkout', async () => {
    const b = box();
    const git = (cwd: string, ...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
    };
    git(b.project, 'commit', '-q', '--allow-empty', '-m', 'base');
    const worktree = join(tmp(), 'feature-wt');
    git(b.project, 'worktree', 'add', '-q', worktree);
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    const [main, wt] = [resolveProjectIdentity(b.project).name, resolveProjectIdentity(worktree).name];
    expect(wt).toBe(main);

    await hippo(b, b.project, ['import', '--agents']);
    await hippo(b, worktree, ['import', '--agents']);
    const origins = (): string[] =>
      (isInitialized(b.global) ? loadAllEntries(b.global, 'default') : [])
        .filter((e) => e.content === PROJECT_NOTE)
        .map((e) => e.originProject ?? '')
        .sort();
    expect(origins()).toEqual([main]);

    await hippo(b, worktree, ['init', '--no-hooks', '--no-schedule']);
    expect(origins()).toEqual([main]);
    expect(imported(join(worktree, '.hippo'))).toEqual([PROJECT_NOTE]);
  });

  it('handover finds the global copies a folder with no git wrote as user-global before its store existed', async () => {
    const b = box();
    const plain = tmp();
    note(projectNotes(b, plain), 'schema.md', PROJECT_NOTE);
    await hippo(b, plain, ['import', '--agents']);
    const globalRows = (): MemoryEntryRow[] =>
      (isInitialized(b.global) ? loadAllEntries(b.global, 'default') : []).filter((e) => e.content === PROJECT_NOTE);
    expect(globalRows().map((e) => e.originProject)).toEqual(['']);

    await hippo(b, plain, ['init', '--no-hooks', '--no-schedule']);
    expect(imported(join(plain, '.hippo'))).toEqual([PROJECT_NOTE]);
    expect(globalRows()).toEqual([]);
  });

  it('handover finds the global copies filed under a name merged into the project', async () => {
    const b = box();
    const id = (name: string): void =>
      writeFileSync(join(b.project, '.hippo-project.json'), JSON.stringify({ id: name }));
    id('old-id');
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    await hippo(b, b.project, ['import', '--agents']);
    id('new-id');
    await hippo(b, b.project, ['projects', 'merge', 'old-id', 'new-id', '--global', '--apply']);
    expect(imported(b.global)).toEqual([PROJECT_NOTE]);

    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule']);
    expect(imported(join(b.project, '.hippo'))).toEqual([PROJECT_NOTE]);
    expect(imported(b.global)).toEqual([]);
  });

  it('handover leaves the global copy of a note the new local store could not read', async () => {
    const b = box();
    note(projectNotes(b), 'schema.md', PROJECT_NOTE);
    await hippo(b, b.project, ['import', '--agents']);
    expect(imported(b.global)).toEqual([PROJECT_NOTE]);

    note(projectNotes(b), 'schema.md', `${PROJECT_NOTE}\n${'x'.repeat(300 * 1024)}`);
    await hippo(b, b.project, ['init', '--no-hooks', '--no-schedule']);
    expect(imported(join(b.project, '.hippo'))).toEqual([]);
    expect(imported(b.global)).toEqual([PROJECT_NOTE]);
  });
});
