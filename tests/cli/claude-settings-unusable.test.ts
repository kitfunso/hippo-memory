// init, hook install, hook uninstall and setup each warn once when Claude Code's settings.json is not JSON hippo can edit, and leave the file as it was.
// init and setup also warn once for a tool whose files cannot be written, and set up the others; setup then exits with 1.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { HIPPO_CODEX_WRAPPER_MARKER } from '../../src/surface/hooks-install/rules/shared.js';
import { type InProcessResult, runInProcess } from '../_helpers/run-in-process.js';

const savedCwd = process.cwd();
let root: string;
let settings: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-unusable-'));
  fs.mkdirSync(path.join(root, 'repo'));
  fs.mkdirSync(path.join(root, 'empty-path'));
  fs.writeFileSync(path.join(root, 'repo', 'CLAUDE.md'), '# Rules\n');
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  settings = path.join(root, 'home', '.claude', 'settings.json');
});
afterEach(() => {
  process.chdir(savedCwd);
  fs.rmSync(root, { recursive: true, force: true });
});

// A PATH with no codex on it, and no schedule or git call, so the run touches nothing outside the fake home.
async function hippo(...args: string[]): Promise<string> {
  return (await hippoRun(args)).stdout;
}

async function hippoRun(args: string[], status = 0): Promise<InProcessResult> {
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HIPPO_SKIP_AUTO_INTEGRATIONS']) vi.stubEnv(key, undefined);
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('USERPROFILE', path.join(root, 'home'));
  vi.stubEnv('APPDATA', path.join(root, 'appdata'));
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'localappdata'));
  vi.stubEnv('HIPPO_HOME', path.join(root, 'global'));
  vi.stubEnv('PATH', path.join(root, 'empty-path'));
  process.chdir(path.join(root, 'repo'));
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args, '--no-schedule', '--no-learn']));
    // A verb that sets process.exitCode instead of exiting counts here, as in the real process.
    expect(r.status || Number(process.exitCode ?? 0), r.stderr).toBe(status);
    return r;
  } finally {
    process.exitCode = undefined;
  }
}

describe.each([
  ['null', 'null'],
  ['an array', '[]'],
  ['a null hooks value', '{"hooks":null}'],
  ['broken JSON', '{ "hooks": { "SessionEnd": [ }'],
])('a settings.json of %s', (_label, text) => {
  it.each([['init'], ['hook install claude-code'], ['hook uninstall claude-code'], ['setup']])(
    'hippo %s warns once and leaves it unchanged',
    async (command) => {
      fs.writeFileSync(settings, text);

      const out = await hippo(...command.split(' '));

      expect(out.match(/left unchanged/g)).toHaveLength(1);
      expect(out).toContain(settings);
      expect(out).toContain(
        command.startsWith('hook uninstall') ? 'hippo hook uninstall claude-code' : 'hippo hook install claude-code',
      );
      expect(out).not.toContain('already configured');
      expect(fs.readFileSync(settings, 'utf8')).toBe(text);
    },
  );
});

describe('a settings.json with the hippo plugin', () => {
  const plugin = (on: boolean): string => JSON.stringify({ enabledPlugins: { 'hippo-memory@hippo-memory': on } });

  it.each([['init'], ['setup']])(
    'gets no second set of hooks from hippo %s while the plugin is on',
    async (command) => {
      fs.writeFileSync(settings, plugin(true));
      const said = await hippo(command);
      expect(said).toContain('The hippo plugin is on in Claude Code');
      expect(said).toContain('claude plugin update hippo-memory@hippo-memory');
      expect(said).toContain('hippo hook install claude-code');
      expect(fs.readFileSync(settings, 'utf8')).toBe(plugin(true));
      fs.writeFileSync(settings, plugin(false));
      await hippo(command);
      expect(fs.readFileSync(settings, 'utf8')).toContain('hippo session-end');
    },
  );
});

describe('a settings.json that cannot be written', () => {
  it.each([['init'], ['setup']])('leaves the other agents their part of hippo %s', async (command) => {
    // A file where the folder must be fails for root too, unlike a read-only one.
    fs.rmSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(path.dirname(settings), '');
    fs.writeFileSync(path.join(root, 'repo', 'opencode.json'), '{}');
    fs.mkdirSync(path.join(root, 'home', '.config', 'opencode'), { recursive: true });

    const { stdout, stderr } = await (command === 'setup' ? hippoRun([command, '--all'], 1) : hippoRun([command]));

    expect(stderr).toContain(`${command} did not finish the claude-code files`);
    expect(stderr).toContain('hippo hook install claude-code');
    expect(stdout).toContain(path.join('.config', 'opencode', 'plugins', 'hippo.ts'));
  });
});

function put(text: string, ...parts: string[]): void {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const OPENCODE = ['home', '.config', 'opencode', 'plugins', 'hippo.ts'];
const JUNIE = ['home', '.junie', 'mcp', 'mcp.json'];

describe('a tool whose files cannot be written', () => {
  it.each<[string, string, string, string[], () => void]>([
    // A full folder stands where the launcher must move to: refused on every system, root included.
    [
      'setup',
      'codex',
      'the launcher cannot move',
      OPENCODE,
      () => {
        put('real codex', 'empty-path', 'codex');
        put('', 'empty-path', 'codex.hippo-real', 'full');
      },
    ],
    [
      'setup',
      'codex',
      'the wrapped Codex is gone',
      OPENCODE,
      () => put(HIPPO_CODEX_WRAPPER_MARKER, 'empty-path', 'codex'),
    ],
    ['setup', 'opencode', 'a file stands for its folder', JUNIE, () => put('', ...OPENCODE.slice(0, -1))],
    ['init', 'opencode', 'a file stands for its folder', JUNIE, () => put('', ...OPENCODE.slice(0, -1))],
  ])('hippo %s says so once for %s and sets up the rest: %s', async (command, tool, _why, rest, block) => {
    for (const dir of ['.codex', '.junie', path.join('.config', 'opencode')]) {
      fs.mkdirSync(path.join(root, 'home', dir), { recursive: true });
    }
    put('{}', 'repo', 'opencode.json');
    block();

    const { stdout, stderr } = await hippoRun([command], command === 'setup' ? 1 : 0);

    expect(stderr.split('\n').filter((line) => line.includes('did not finish'))).toEqual([
      expect.stringMatching(
        new RegExp(`^WARNING: ${command} did not finish the ${tool} files, .+ run \`hippo hook install ${tool}\`\\.$`),
      ),
    ]);
    expect(stdout.includes(`Not finished: ${tool}.`)).toBe(command === 'setup');
    expect(stdout).not.toContain('Done.');
    expect(fs.existsSync(path.join(root, ...rest))).toBe(true);
    expect(fs.readFileSync(settings, 'utf8')).toContain('hippo');
  });
});
