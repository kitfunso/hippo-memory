// `hippo init --scan` installs the user-level agent hooks once and leaves every scanned repo's files as they were.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCli } from '../../src/cli.js';
import { noClaudeOnPath } from '../_helpers/fake-claude.js';
import { runInProcess } from '../_helpers/run-in-process.js';
const START = '<!-- hippo:start -->';

const savedCwd = process.cwd();
let home: string;
let alpha: string;
let beta: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-scan-'));
  alpha = path.join(home, 'code', 'alpha');
  beta = path.join(home, 'code', 'beta');
  // Plain init in either repo would append its block to these files.
  for (const repo of [alpha, beta]) {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Claude rules\n');
  }
  fs.writeFileSync(path.join(beta, 'AGENTS.md'), '# Agents\n');
  fs.writeFileSync(path.join(beta, 'opencode.json'), '{}\n');
});
afterEach(() => {
  process.chdir(savedCwd);
  fs.rmSync(home, { recursive: true, force: true });
});

// Without --no-schedule the run would register a real OS task, without --no-learn it would run git.
async function hippo(cwd: string, ...args: string[]): Promise<string> {
  return (await run(0, cwd, ...args)).stdout;
}

async function run(exit: number, cwd: string, ...args: string[]) {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HIPPO_HOME', path.join(home, 'global'));
  noClaudeOnPath();
  process.chdir(cwd);
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args, '--no-schedule', '--no-learn']));
    // A verb that sets process.exitCode instead of exiting fails here, as the real process would on exit.
    expect(r.status || Number(process.exitCode ?? 0), r.stderr).toBe(exit);
    return r;
  } finally {
    process.exitCode = undefined;
  }
}

/** Each top-level file of a repo with its text, so a patched or new instruction file shows up. */
function files(repo: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(repo, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [entry.name, fs.readFileSync(path.join(repo, entry.name), 'utf8')]),
  );
}

const inHome = (...parts: string[]) => fs.existsSync(path.join(home, ...parts));

describe('hippo init --scan', () => {
  it('scans the home folder for ~, which PowerShell and cmd pass on as typed', async () => {
    const out = await hippo(alpha, 'init', '--scan', '~', '--no-hooks', '--no-embeddings');
    expect(out).toContain(`Scanning ${home} for git repositories`);
    expect(out).toContain('Found 2 repositories');
  });

  it('installs the Claude Code hooks and the OpenCode plugin once and patches no repo file', async () => {
    const before = [files(alpha), files(beta)];
    const out = await hippo(home, 'init', '--scan', home);
    const settings = fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('hippo session-end');
    expect(settings).toContain('hippo context --pinned-only');
    expect(inHome('.config', 'opencode', 'plugins', 'hippo.ts')).toBe(true);
    expect(out.match(/Auto-installed hippo session-end SessionEnd hook/g)).toHaveLength(1);
    expect([files(alpha), files(beta)]).toEqual(before);
    expect(fs.existsSync(path.join(alpha, '.hippo', 'hippo.db'))).toBe(true);
  });

  it('--no-hooks installs no hook and still creates the stores', async () => {
    const out = await hippo(home, 'init', '--scan', home, '--no-hooks');
    expect(inHome('.claude')).toBe(false);
    expect(inHome('.config', 'opencode')).toBe(false);
    expect(out).not.toContain('Auto-installed');
    expect(fs.existsSync(path.join(beta, '.hippo', 'hippo.db'))).toBe(true);
  });
});

describe('hippo init --scan over a repository that cannot be read', () => {
  it('names it, exits 1 and still sets up the others and the hooks', async () => {
    fs.mkdirSync(path.join(alpha, '.hippo'));
    fs.writeFileSync(path.join(alpha, '.hippo', 'config.json'), '{ broken');
    const { stdout, stderr } = await run(1, home, 'init', '--scan', home);
    expect(stderr).toMatch(/alpha +failed: .*config\.json could not be loaded/);
    expect(stdout).toContain('2 repositories, 0 new lessons learned, 1 failed.');
    expect(stdout).toContain('Auto-installed hippo session-end SessionEnd hook');
    expect(fs.existsSync(path.join(beta, '.hippo', 'hippo.db'))).toBe(true);
  });
});

describe('plain hippo init', () => {
  it('stops below a parent store, leaves it unchanged, and carries on with --use-parent', async () => {
    await hippo(alpha, 'init', '--no-hooks');
    const sub = path.join(alpha, 'packages', 'a');
    fs.mkdirSync(sub, { recursive: true });
    const parent = () => [files(path.join(alpha, '.hippo')), files(path.join(home, 'global'))];
    const before = parent();
    await expect(hippo(sub, 'init')).rejects.toThrow(/store in a parent folder.*Nothing was changed.*--use-parent/s);
    expect(parent()).toEqual(before);
    expect(fs.readdirSync(sub)).toEqual([]);
    expect(await hippo(sub, 'init', '--use-parent', '--no-hooks')).toContain('Already initialized at');

    const global = path.join(home, 'global');
    await expect(hippo(path.join(alpha, '.hippo'), 'init', '--no-hooks')).rejects.toThrow(/Nothing was changed/);
    expect(fs.existsSync(path.join(global, 'hippo.db'))).toBe(false);
    await hippo(home, 'init', '--global', '--no-hooks');
    expect(await hippo(global, 'init', '--no-hooks')).toContain('Already initialized global store at');
    expect(fs.existsSync(path.join(global, '.hippo'))).toBe(false);
    fs.mkdirSync(path.join(sub, '.hippo'));
    await hippo(sub, 'init', '--no-hooks');
    expect(fs.existsSync(path.join(sub, '.hippo', 'hippo.db'))).toBe(true);
    expect(files(path.join(alpha, '.hippo'))).toEqual(before[0]);
  });

  it('says how to get hooks when the project has no agent file', async () => {
    fs.rmSync(path.join(alpha, 'CLAUDE.md'));
    const hint = 'No agent config found in this project. Run `hippo setup`';
    expect(await hippo(alpha, 'init')).toContain(hint);
    expect(await hippo(beta, 'init')).not.toContain(hint);
  });

  it('adds the Claude Code hooks in a project with no agent file when Claude Code is on the machine', async () => {
    fs.rmSync(path.join(alpha, 'CLAUDE.md'));
    fs.mkdirSync(path.join(home, '.claude'));
    expect(await hippo(alpha, 'init')).not.toContain('No agent config found');
    expect(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).toContain('hippo session-rules');
    expect(fs.existsSync(path.join(alpha, 'CLAUDE.md'))).toBe(false);
  });

  it('installs the OpenCode plugin on the run that patches AGENTS.md, with one block for every agent', async () => {
    await hippo(beta, 'init');
    expect(fs.readFileSync(path.join(beta, 'AGENTS.md'), 'utf8').split(START)).toHaveLength(2);
    expect(fs.readFileSync(path.join(beta, 'CLAUDE.md'), 'utf8')).toContain(START);
    expect(inHome('.config', 'opencode', 'plugins', 'hippo.ts')).toBe(true);
  });
});
