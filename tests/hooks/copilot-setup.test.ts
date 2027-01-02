// hippo setup gives Copilot one hooks file hippo owns, one key in the shared mcp-config.json and an instructions block,
// plus one key in each VS Code mcp.json and one instructions file; uninstall takes back only those.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copilotHomeDir } from '../../src/surface/hooks-install/rules/shared.js';
import { processHomes } from '../../src/host/agent-homes.js';
import { detectInstalledTools } from '../../src/surface/hooks-install/detect.js';
import { COPILOT_CLI_MCP, VSCODE_MCP } from '../../src/surface/hooks-install/rules/copilot.js';
import { mcpServerSnippet } from '../../src/surface/hooks-install/rules/mcp-config.js';
import { copilotPaths, installCopilot, uninstallCopilot } from '../../src/surface/hooks-install/copilot.js';
import { HOOKS } from '../../src/surface/hooks-install/rules/hook-blocks.js';
import { childEnv, withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';
import { vscodeDataFolders } from '../../src/base/util/agent-homes.js';
import { processEnv } from '../../src/base/util/env.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});
// The committed text installCopilot must write; edit it with the instructions in src/surface/hooks-install/rules/copilot.ts.
const COPILOT_INSTRUCTIONS = fs
  .readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'copilot', 'instructions.md'),
    'utf8',
  )
  .trim();
const VSCODE_INSTRUCTIONS = `---\napplyTo: "**"\n---\n${COPILOT_INSTRUCTIONS}\n`;
const START = '<!-- hippo:start -->';
const END = '<!-- hippo:end -->';
const BOM = String.fromCodePoint(0xfeff);
const HIPPO_SERVER = {
  type: 'local',
  command: process.platform === 'win32' ? 'hippo.cmd' : 'hippo',
  args: ['mcp'],
  env: {},
  tools: ['*'],
};
const USER_SERVER = { type: 'local', command: 'npx', args: ['@playwright/mcp@latest'], tools: ['*'] };

interface HookEntry {
  readonly type: string;
  readonly bash: string;
  readonly powershell: string;
  readonly timeoutSec: number;
}
interface HooksFile {
  readonly version: number;
  readonly hooks: Readonly<Record<string, readonly HookEntry[]>>;
}
interface CopilotFiles {
  readonly hooks: string;
  readonly mcp: string;
  readonly instructions: string;
}

const entry = (args: string, timeoutSec: number): HookEntry[] => [
  { type: 'command', bash: `hippo ${args}`, powershell: `hippo.cmd ${args}`, timeoutSec },
];

/** The command contract the runtime side implements; no command names a path. */
const CONTRACT_HOOKS: HooksFile = {
  version: 1,
  hooks: {
    sessionStart: entry('context --pinned-only --include-recent 5 --format copilot', 30),
    postToolUseFailure: entry('capture-error --runtime copilot', 30),
    preCompact: entry('pre-compact --runtime copilot', 30),
    PreCompact: entry('pre-compact --runtime copilot', 30),
    agentStop: entry('session-end --runtime copilot --turn', 30),
    sessionEnd: entry('session-end --runtime copilot', 30),
  },
};
const HOOK_LIST = 'sessionStart, postToolUseFailure, preCompact, PreCompact, agentStop, sessionEnd';
const VSCODE_SERVER = { type: 'stdio', command: process.platform === 'win32' ? 'hippo.cmd' : 'hippo', args: ['mcp'] };

const read = (file: string): string => fs.readFileSync(file, 'utf8');
const readJson = (file: string): JsonValue => JSON.parse(read(file));
const readHooks = (file: string): HooksFile => JSON.parse(read(file));
function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const copilotBlock = (eol = '\n'): string => `${START}${eol}${COPILOT_INSTRUCTIONS.replace(/\n/g, eol)}${eol}${END}`;

/** The text hippo 1.67.0 wrote, byte for byte, as it sits in users' copilot-instructions.md. */
const COPILOT_INSTRUCTIONS_1_67_0 = `## Project Memory (Hippo)

At the start of each task, call the \`hippo_recall\` tool with a short query that
names the task. Read the memories it returns before you write any code.

When you learn something that should outlive this session (a decision and its
reason, a user preference, why something failed), call the \`hippo_remember\`
tool right then, while you work, never as a closing step. Set \`error\` to true
for a failure. Leave out secrets and personal details.

The installed hooks load pinned memories when a session starts, store failed
tool calls and capture the session when it ends, so there is nothing to run
before you finish.`;

describe('installCopilot and uninstallCopilot', () => {
  let fake: FakeHomeHandle;
  let copilotHome: string;
  let files: CopilotFiles;
  let vscodeData: string;
  beforeEach(() => {
    fake = withFakeHome('hippo-copilot-');
    copilotHome = path.join(fake.home, 'copilot-home');
    vscodeData = path.join(fake.home, 'vscode-data');
    vi.stubEnv('COPILOT_HOME', copilotHome);
    vi.stubEnv('HIPPO_HOME', path.join(fake.home, 'hippo-global'));
    // VS Code's own override, so its User folders sit under the fake home on every platform.
    vi.stubEnv('VSCODE_APPDATA', vscodeData);
    files = {
      hooks: path.join(copilotHome, 'hooks', 'hippo.json'),
      mcp: path.join(copilotHome, 'mcp-config.json'),
      instructions: path.join(copilotHome, 'copilot-instructions.md'),
    };
    // The Copilot CLI's folder, there before setup; the VS Code-only tests take it away.
    fs.mkdirSync(copilotHome);
  });
  afterEach(() => {
    fake.cleanup();
  });

  interface VscodeUserFiles {
    readonly dir: string;
    readonly mcp: string;
    readonly instructions: string;
  }

  /** Makes a VS Code User folder for the edition, as VS Code does on first run, and returns the files hippo writes there. */
  function vscodeUser(edition = 'Code'): VscodeUserFiles {
    const dir = path.join(vscodeData, edition, 'User');
    fs.mkdirSync(dir, { recursive: true });
    return { dir, mcp: path.join(dir, 'mcp.json'), instructions: path.join(dir, 'prompts', 'hippo.instructions.md') };
  }

  it('writes the contract hooks file, the hippo MCP server and the instructions block into an empty COPILOT_HOME', () => {
    expect(installCopilot()).toMatchObject({ hooks: true, mcp: 'added', instructions: 'written' });
    expect(readHooks(files.hooks)).toEqual(CONTRACT_HOOKS);
    expect(readJson(files.mcp)).toEqual({ mcpServers: { hippo: HIPPO_SERVER } });
    expect(read(files.instructions)).toBe(`${copilotBlock()}\n`);
    expect(COPILOT_INSTRUCTIONS).toContain('`hippo_recall`');
    expect(COPILOT_INSTRUCTIONS).toContain('`hippo_remember`');
  });

  it('changes no byte in any of the three files on a second install', () => {
    installCopilot();
    const once = Object.values(files).map(read);
    expect(installCopilot()).toMatchObject({ hooks: false, mcp: 'present', instructions: 'present' });
    expect(Object.values(files).map(read)).toEqual(once);
  });

  it.each([
    ['a partial table', '{"version":1,"hooks":{"sessionStart":[]}}'],
    [
      'the earlier table whose sessionEnd named a quoted log path',
      JSON.stringify({
        version: 1,
        hooks: {
          ...CONTRACT_HOOKS.hooks,
          sessionEnd: entry("session-end --runtime copilot --log-file '/home/you/.hippo/logs/copilot-sleep.log'", 30),
        },
      }),
    ],
  ])("rewrites hippo's own hooks file when it holds %s", (_label, text) => {
    writeFile(files.hooks, text);
    expect(installCopilot().hooks).toBe(true);
    expect(readHooks(files.hooks)).toEqual(CONTRACT_HOOKS);
  });

  it('no hook command names a path, so neither shell has anything to quote', () => {
    installCopilot();
    const commands = Object.values(readHooks(files.hooks).hooks).flatMap((hooks) =>
      hooks.flatMap((h) => [h.bash, h.powershell]),
    );
    expect(commands).toHaveLength(12);
    for (const command of commands) {
      expect(command).not.toMatch(/['"\\/]|--log-file/);
      expect(command).not.toContain(fake.home);
    }
  });

  it("keeps the user's other MCP servers and top-level keys", () => {
    writeFile(files.mcp, JSON.stringify({ theme: 'dark', mcpServers: { playwright: USER_SERVER } }));
    expect(installCopilot().mcp).toBe('added');
    expect(readJson(files.mcp)).toEqual({
      theme: 'dark',
      mcpServers: { playwright: USER_SERVER, hippo: HIPPO_SERVER },
    });
  });

  it('reads an mcp-config.json saved with a byte order mark and writes it back with the mark', () => {
    writeFile(files.mcp, BOM + JSON.stringify({ mcpServers: { playwright: USER_SERVER } }));
    expect(installCopilot().mcp).toBe('added');
    expect(read(files.mcp).startsWith(BOM)).toBe(true);
    expect(JSON.parse(read(files.mcp).slice(BOM.length))).toEqual({
      mcpServers: { playwright: USER_SERVER, hippo: HIPPO_SERVER },
    });
  });

  it.each([
    ['comments', '{\n  // my servers\n  "mcpServers": {}\n}\n'],
    ['a trailing comma', '{ "mcpServers": {}, }'],
    ['invalid JSON', '{ "mcpServers": '],
    ['a top-level list', '[]'],
    ['mcpServers that is not an object', '{"mcpServers":[]}'],
  ])('refuses an mcp-config.json holding %s, leaves it untouched and still installs the rest', (_label, text) => {
    writeFile(files.mcp, text);
    expect(installCopilot()).toMatchObject({ hooks: true, mcp: 'unreadable', instructions: 'written' });
    expect(read(files.mcp)).toBe(text);
    expect(uninstallCopilot()).toMatchObject({ hooks: true, mcp: 'unreadable', instructions: 'removed' });
    expect(read(files.mcp)).toBe(text);
    expect(JSON.parse(`{${mcpServerSnippet(COPILOT_CLI_MCP)}}`)).toEqual({ hippo: HIPPO_SERVER });
  });

  it('reports a filesystem error on mcp-config.json with its own message, not as unreadable JSON, and still installs the rest', () => {
    fs.mkdirSync(files.mcp, { recursive: true });
    const failed = { failed: expect.stringContaining('EISDIR') };
    expect(installCopilot()).toMatchObject({ hooks: true, mcp: failed, instructions: 'written' });
    expect(uninstallCopilot()).toMatchObject({ hooks: true, mcp: failed, instructions: 'removed' });
    expect(fs.statSync(files.mcp).isDirectory()).toBe(true);
  });

  it('reports an mcp-config.json another program holds open as a failure, and still installs the rest', () => {
    writeFile(files.mcp, '{}\n');
    // writeFileAtomic resolves an existing file to its real path before it writes.
    const target = fs.realpathSync(files.mcp);
    const busy = (op: string): Error =>
      Object.assign(new Error(`EBUSY: resource busy or locked, ${op}`), { code: 'EBUSY', syscall: 'open' });
    const rename = fs.renameSync.bind(fs);
    const write = fs.writeFileSync.bind(fs);
    // EXDEV is not retried, so the write falls back to in place and fails with EBUSY.
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === target) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });
      }
      rename(from, to);
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementation((dest, data, options) => {
      if (dest === target) throw busy('open');
      write(dest, data, options);
    });
    syncBuiltinESMExports();

    const failed = { failed: expect.stringContaining('is in use by another program') };
    expect(installCopilot()).toMatchObject({ hooks: true, mcp: failed, instructions: 'written' });
    expect(read(files.mcp)).toBe('{}\n');
  });

  it('a Node argument error, which has a code but no syscall, is thrown and not reported as a failure', () => {
    writeFile(files.mcp, '{}\n');
    const target = fs.realpathSync(files.mcp);
    const rename = fs.renameSync.bind(fs);
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === target) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });
      }
      rename(from, to);
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementation((dest, data, options) => {
      if (dest === target) throw Object.assign(new TypeError('bad arg'), { code: 'ERR_INVALID_ARG_TYPE' });
      write(dest, data, options);
    });
    syncBuiltinESMExports();

    expect(() => installCopilot()).toThrow('ERR_INVALID_ARG_TYPE');
  });

  it.each([
    ['another command', { command: 'node', args: ['C:/forks/hippo/mcp.js'], tools: ['*'] }],
    ['other args', { command: 'hippo', args: ['mcp', '--global'], tools: ['*'] }],
  ])('never overwrites or removes a "hippo" MCP key with %s, which hippo did not write', (_label, server) => {
    const text = JSON.stringify({ mcpServers: { hippo: server } });
    writeFile(files.mcp, text);
    expect(installCopilot().mcp).toBe('user-owned');
    expect(uninstallCopilot().mcp).toBe('user-owned');
    expect(read(files.mcp)).toBe(text);
  });

  it.each([
    ['an env of its own', { ...HIPPO_SERVER, env: { HIPPO_HOME: '/srv/hippo' } }],
    ['a key setup never writes', { ...HIPPO_SERVER, cwd: '/work' }],
  ])('keeps a "hippo" MCP key with %s that runs hippo mcp, and never changes it', (_label, server) => {
    const text = JSON.stringify({ mcpServers: { hippo: server } });
    writeFile(files.mcp, text);
    expect(installCopilot().mcp).toBe('kept');
    expect(uninstallCopilot().mcp).toBe('kept');
    expect(read(files.mcp)).toBe(text);
  });

  it("uninstall removes only hippo's hooks file, its MCP key and its block, and a second uninstall finds nothing", () => {
    const userHooks = path.join(copilotHome, 'hooks', 'mine.json');
    const userHooksText = JSON.stringify({
      version: 1,
      hooks: { sessionStart: [{ type: 'command', bash: 'echo hi', powershell: 'echo hi', timeoutSec: 5 }] },
    });
    writeFile(userHooks, userHooksText);
    writeFile(files.mcp, JSON.stringify({ mcpServers: { playwright: USER_SERVER } }));
    writeFile(files.instructions, '# My rules\n\nUse tabs.\n');
    installCopilot();

    expect(uninstallCopilot()).toMatchObject({ hooks: true, mcp: 'removed', instructions: 'removed' });
    expect(fs.existsSync(files.hooks)).toBe(false);
    expect(read(userHooks)).toBe(userHooksText);
    expect(readJson(files.mcp)).toEqual({ mcpServers: { playwright: USER_SERVER } });
    // The blank line install put before the block stays: uninstall takes the block and one line break, and no other byte.
    expect(read(files.instructions)).toBe('# My rules\n\nUse tabs.\n\n');
    expect(uninstallCopilot()).toMatchObject({ hooks: false, mcp: 'absent', instructions: 'absent' });
  });

  it('uninstall deletes an instructions file that held only the block, and drops an emptied mcpServers', () => {
    installCopilot();
    uninstallCopilot();
    expect(fs.existsSync(files.instructions)).toBe(false);
    expect(readJson(files.mcp)).toEqual({});
  });

  it('uninstall deletes an instructions file left with only whitespace around the block', () => {
    writeFile(files.instructions, `\n \r\n${copilotBlock()}\n\t\n`);
    expect(uninstallCopilot().instructions).toBe('removed');
    expect(fs.existsSync(files.instructions)).toBe(false);
  });

  it("replaces hippo's own Copilot block in the file's own CRLF endings, and changes no byte outside the markers", () => {
    const loose = `${START}\r\n\r\n${COPILOT_INSTRUCTIONS.replace(/\n/g, '\r\n')}\r\n\r\n\r\n${END}`;
    writeFile(files.instructions, `# My rules\r\n\r\n${loose}\r\nAfter.\r\n`);
    expect(installCopilot().instructions).toBe('written');
    expect(read(files.instructions)).toBe(`# My rules\r\n\r\n${copilotBlock('\r\n')}\r\nAfter.\r\n`);
  });

  it("appends the block after the user's text when the file has none", () => {
    writeFile(files.instructions, '# Mine');
    installCopilot();
    expect(read(files.instructions)).toBe(`# Mine\n\n${copilotBlock()}\n`);
  });

  it('upgrades the block an older hippo wrote, and uninstall removes that block whether or not setup ran again', () => {
    const old = `# Mine\n\n${START}\n${COPILOT_INSTRUCTIONS_1_67_0}\n${END}\n`;
    writeFile(files.instructions, old);
    expect(installCopilot().instructions).toBe('written');
    expect(read(files.instructions)).toBe(`# Mine\n\n${copilotBlock()}\n`);
    expect(uninstallCopilot().instructions).toBe('removed');
    expect(read(files.instructions)).toBe('# Mine\n\n');

    writeFile(files.instructions, old);
    expect(uninstallCopilot().instructions).toBe('removed');
    expect(read(files.instructions)).toBe('# Mine\n\n');
  });

  it.each([
    ['an edited block', `# Mine\r\n\r\n${START}\r\nmy own hippo notes\r\n${END}\r\nAfter.\r\n`],
    ["another agent's block in a shared file", `# Shared\n\n${START}\n${HOOKS['claude-code'].content}\n${END}\n`],
  ])('install and uninstall keep %s byte for byte and add no second block', (_label, text) => {
    writeFile(files.instructions, text);
    expect(installCopilot().instructions).toBe('kept');
    expect(read(files.instructions)).toBe(text);
    expect(uninstallCopilot().instructions).toBe('kept');
    expect(read(files.instructions)).toBe(text);
  });

  it('a start marker with no end marker changes nothing on install or uninstall', () => {
    const text = `# Mine\n\n${START}\nhalf a block\n`;
    writeFile(files.instructions, text);
    expect(installCopilot().instructions).toBe('unclosed');
    expect(read(files.instructions)).toBe(text);
    expect(uninstallCopilot().instructions).toBe('unclosed');
    expect(read(files.instructions)).toBe(text);
  });

  it.each([
    [
      'CRLF text either side, extra blank lines kept',
      `# Mine\r\n\r\n\r\n${copilotBlock('\r\n')}\r\n\r\nAfter.  \r\n\r\n`,
      '# Mine\r\n\r\n\r\n\r\nAfter.  \r\n\r\n',
    ],
    ['a block at the end with no line break after it', `Top\n${copilotBlock()}`, 'Top'],
    ['a block first in the file', `${copilotBlock()}\nBelow.`, 'Below.'],
  ])('uninstall splices out only the block and one line break: %s', (_label, text, left) => {
    writeFile(files.instructions, text);
    expect(uninstallCopilot().instructions).toBe('removed');
    expect(read(files.instructions)).toBe(left);
  });

  it('the Copilot folder is $COPILOT_HOME when set, else .copilot under os.homedir() whatever HOME says', () => {
    expect(copilotPaths().hooks).toBe(files.hooks);
    expect(copilotHomeDir({ home: os.homedir(), env: { COPILOT_HOME: copilotHome } })).toBe(copilotHome);
    vi.stubEnv('COPILOT_HOME', '');
    vi.stubEnv('HOME', path.join(fake.home, 'corporate-home'));
    expect(copilotHomeDir(processHomes())).toBe(path.join(os.homedir(), '.copilot'));
    expect(copilotPaths().hooks).toBe(path.join(os.homedir(), '.copilot', 'hooks', 'hippo.json'));
  });

  it('detects Copilot only when its config folder exists, as a json-hook tool', () => {
    fs.rmSync(copilotHome, { recursive: true });
    const copilot = () => detectInstalledTools().find((t) => t.name === 'copilot');
    expect(copilot()).toMatchObject({ kind: 'json-hook', detected: false, configDir: copilotHome });
    writeFile(copilotHome, 'not a folder');
    expect(copilot()?.detected).toBe(false);
    fs.rmSync(copilotHome);
    fs.mkdirSync(copilotHome);
    expect(copilot()?.detected).toBe(true);
    vi.stubEnv('COPILOT_HOME', '');
    expect(copilot()).toMatchObject({ detected: false, configDir: path.join(fake.home, '.copilot') });
    fs.mkdirSync(path.join(fake.home, '.copilot'));
    expect(copilot()?.detected).toBe(true);
  });

  it('detects Copilot from a VS Code User folder alone, and not from a VS Code data folder without one', () => {
    fs.rmSync(copilotHome, { recursive: true });
    const copilot = () => detectInstalledTools().find((t) => t.name === 'copilot');
    expect(copilot()?.detected).toBe(false);
    fs.mkdirSync(path.join(vscodeData, 'Code'), { recursive: true });
    expect(copilot()?.detected).toBe(false);
    vscodeUser();
    expect(copilot()?.detected).toBe(true);
    expect(fs.existsSync(copilotHome)).toBe(false);
  });

  it('adds the server under "servers" and writes prompts/hippo.instructions.md in each VS Code User folder, and uninstall takes back only those', () => {
    const stable = vscodeUser();
    const insiders = vscodeUser('Code - Insiders');
    writeFile(stable.mcp, JSON.stringify({ servers: { playwright: USER_SERVER }, inputs: [] }));
    const statuses = (result: ReturnType<typeof installCopilot> | ReturnType<typeof uninstallCopilot>) =>
      result.vscode.map((v) => [v.paths.userDir, v.mcp, v.instructions]);

    expect(statuses(installCopilot())).toEqual([
      [stable.dir, 'added', 'written'],
      [insiders.dir, 'added', 'written'],
    ]);
    expect(readJson(stable.mcp)).toEqual({ servers: { playwright: USER_SERVER, hippo: VSCODE_SERVER }, inputs: [] });
    expect(readJson(insiders.mcp)).toEqual({ servers: { hippo: VSCODE_SERVER } });
    expect(read(stable.instructions)).toBe(VSCODE_INSTRUCTIONS);
    expect(statuses(installCopilot())).toEqual([
      [stable.dir, 'present', 'present'],
      [insiders.dir, 'present', 'present'],
    ]);

    expect(statuses(uninstallCopilot())).toEqual([
      [stable.dir, 'removed', 'removed'],
      [insiders.dir, 'removed', 'removed'],
    ]);
    expect(readJson(stable.mcp)).toEqual({ servers: { playwright: USER_SERVER }, inputs: [] });
    expect(readJson(insiders.mcp)).toEqual({});
    expect(fs.existsSync(stable.instructions)).toBe(false);
  });

  it.each([
    ['comments', '{\n  // mine\n  "servers": {}\n}\n'],
    ['a trailing comma', '{\n  "servers": {},\n}\n'],
  ])(
    'refuses a VS Code mcp.json with %s, leaves it untouched, and still writes the instructions file',
    (_label, text) => {
      const user = vscodeUser();
      writeFile(user.mcp, text);
      expect(installCopilot().vscode[0]).toMatchObject({ mcp: 'unreadable', instructions: 'written' });
      expect(uninstallCopilot().vscode[0]).toMatchObject({ mcp: 'unreadable', instructions: 'removed' });
      expect(read(user.mcp)).toBe(text);
      expect(JSON.parse(`{${mcpServerSnippet(VSCODE_MCP)}}`)).toEqual({ hippo: VSCODE_SERVER });
    },
  );

  it.each([
    ['empty', ''],
    ['whitespace-only', '\r\n  \n'],
  ])('takes an %s VS Code mcp.json as one with no servers yet', (_label, text) => {
    const user = vscodeUser();
    writeFile(user.mcp, text);
    expect(installCopilot().vscode[0].mcp).toBe('added');
    expect(readJson(user.mcp)).toEqual({ servers: { hippo: VSCODE_SERVER } });
  });

  it('keeps a VS Code "hippo" server carrying an env of its own on install and uninstall', () => {
    const user = vscodeUser();
    const text = JSON.stringify({ servers: { hippo: { ...VSCODE_SERVER, env: { HIPPO_HOME: '/srv/hippo' } } } });
    writeFile(user.mcp, text);
    expect(installCopilot().vscode[0].mcp).toBe('kept');
    expect(uninstallCopilot().vscode[0].mcp).toBe('kept');
    expect(read(user.mcp)).toBe(text);
  });

  it('keeps a VS Code "hippo-memory" server that runs hippo mcp, on install and uninstall, and changes no byte', () => {
    const user = vscodeUser();
    const text = JSON.stringify({ servers: { 'hippo-memory': { command: 'hippo', args: ['mcp'] } } });
    writeFile(user.mcp, text);
    expect(installCopilot().vscode[0].mcp).toBe('kept');
    expect(read(user.mcp)).toBe(text);
    expect(uninstallCopilot().vscode[0].mcp).toBe('kept');
    expect(read(user.mcp)).toBe(text);
  });

  it.each([
    ['another server name', 'my-hippo'],
    ['the hippo key', 'hippo'],
  ])(
    'reports maybeHippo and leaves Copilot CLI and VS Code MCP files untouched when npx mentions hippo-memory under %s',
    (_label, key) => {
      const user = vscodeUser();
      const cliText = JSON.stringify({
        mcpServers: { [key]: { type: 'local', command: 'npx', args: ['-y', 'hippo-memory', 'mcp'] } },
      });
      const vscodeText = JSON.stringify({
        servers: { [key]: { type: 'stdio', command: 'npx', args: ['-p', 'hippo-memory@3.16.0', 'hippo', 'mcp'] } },
      });
      writeFile(files.mcp, cliText);
      writeFile(user.mcp, vscodeText);

      const installed = installCopilot();
      expect(installed.mcp).toEqual({ maybeHippo: key, tableKey: 'mcpServers' });
      expect(installed.vscode[0].mcp).toEqual({ maybeHippo: key, tableKey: 'servers' });
      expect(read(files.mcp)).toBe(cliText);
      expect(read(user.mcp)).toBe(vscodeText);

      const removed = uninstallCopilot();
      expect(removed.mcp).toEqual({ maybeHippo: key, tableKey: 'mcpServers' });
      expect(removed.vscode[0].mcp).toEqual({ maybeHippo: key, tableKey: 'servers' });
      expect(read(files.mcp)).toBe(cliText);
      expect(read(user.mcp)).toBe(vscodeText);
    },
  );

  it('with only VS Code writes the hooks, both Copilot home files and the VS Code files, and changes no byte again', () => {
    fs.rmSync(copilotHome, { recursive: true });
    const user = vscodeUser();
    expect(installCopilot()).toMatchObject({ mcp: 'added', instructions: 'written', vscode: [{ mcp: 'added' }] });
    const written = [files.hooks, files.mcp, files.instructions, user.mcp, user.instructions];
    const bytes = written.map(read);
    expect(installCopilot()).toMatchObject({ mcp: 'present', instructions: 'present', vscode: [{ mcp: 'present' }] });
    expect(written.map(read)).toEqual(bytes);
  });

  it('keeps a hippo.instructions.md that is not the text hippo writes, on install and uninstall', () => {
    const user = vscodeUser();
    const text = '---\napplyTo: "**"\n---\nmy own notes\n';
    writeFile(user.instructions, text);
    expect(installCopilot().vscode[0].instructions).toBe('kept');
    expect(uninstallCopilot().vscode[0].instructions).toBe('kept');
    expect(read(user.instructions)).toBe(text);
  });

  it('names VS Code profile folders and writes into the default profile only', () => {
    const user = vscodeUser();
    const profile = path.join(user.dir, 'profiles', '-6a1b2c3d');
    fs.mkdirSync(profile, { recursive: true });
    expect(installCopilot().vscode[0].paths.profiles).toEqual([profile]);
    expect(fs.readdirSync(profile)).toEqual([]);
  });
});

interface Machine {
  root: string;
  home: string;
  copilot: string;
}
const machines: string[] = [];
afterEach(() => {
  while (machines.length) fs.rmSync(machines.pop()!, { recursive: true, force: true });
});

function machine(): Machine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-copilot-cli-'));
  machines.push(root);
  const m = { root, home: path.join(root, "o'brien x"), copilot: path.join(root, 'copilot-home') };
  for (const dir of [m.home, path.join(root, 'empty-path')]) fs.mkdirSync(dir, { recursive: true });
  return m;
}

// A PATH with no codex on it, because setup renames a codex launcher it finds there. In process, so coverage sees setup.
async function hippo(m: Machine, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(path|codex_home|claude_config_dir|hippo_skip_auto_integrations|xdg_config_home|vscode_portable)$/i.test(key)
    ) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: m.home,
    USERPROFILE: m.home,
    APPDATA: path.join(m.root, 'appdata'),
    LOCALAPPDATA: path.join(m.root, 'localappdata'),
    VSCODE_APPDATA: path.join(m.root, 'vscode-data'),
    HIPPO_HOME: path.join(m.root, 'global'),
    COPILOT_HOME: m.copilot,
    PATH: path.join(m.root, 'empty-path'),
  });
  const r = await runCliAs(args, { cwd: m.root, env });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

describe('hippo setup and hippo hook with Copilot', () => {
  it('setup skips Copilot and creates nothing when its folder is missing, and installs all three files once it exists', async () => {
    const m = machine();
    expect(await hippo(m, 'setup', '--no-schedule', '--no-learn')).toContain(
      `copilot        not detected at ${m.copilot} -- skipping`,
    );
    expect(fs.existsSync(m.copilot)).toBe(false);

    fs.mkdirSync(m.copilot);
    const out = await hippo(m, 'setup', '--no-schedule', '--no-learn');
    expect(out).toContain(`Installed hippo's Copilot hooks (${HOOK_LIST})`);
    expect(out).toContain('VS Code Copilot runs new hooks in a new chat session.');
    expect(out).not.toContain('chat.useHooks');
    expect(readHooks(path.join(m.copilot, 'hooks', 'hippo.json'))).toEqual(CONTRACT_HOOKS);
    expect(readJson(path.join(m.copilot, 'mcp-config.json'))).toEqual({ mcpServers: { hippo: HIPPO_SERVER } });
    expect(read(path.join(m.copilot, 'copilot-instructions.md'))).toContain(START);
    expect(await hippo(m, 'setup', '--no-schedule', '--no-learn')).toContain("hippo's Copilot hooks are already in");
  });

  it('setup --dry-run names the three files and writes none', async () => {
    const m = machine();
    fs.mkdirSync(m.copilot);
    expect(await hippo(m, 'setup', '--dry-run', '--no-schedule', '--no-learn')).toContain(
      `[dry-run] would install hooks in ${path.join(m.copilot, 'hooks', 'hippo.json')}, ` +
        `the MCP server in ${path.join(m.copilot, 'mcp-config.json')} and the hippo block in ` +
        path.join(m.copilot, 'copilot-instructions.md'),
    );
    expect(fs.readdirSync(m.copilot)).toEqual([]);
  });

  it('setup prints the snippet to add by hand when mcp-config.json has comments, and leaves it as it was', async () => {
    const m = machine();
    const text = '{\n  // mine\n  "mcpServers": {}\n}\n';
    writeFile(path.join(m.copilot, 'mcp-config.json'), text);
    const out = await hippo(m, 'setup', '--no-schedule', '--no-learn');
    expect(out).toContain(`add this under "mcpServers" by hand: ${mcpServerSnippet(COPILOT_CLI_MCP)}`);
    expect(read(path.join(m.copilot, 'mcp-config.json'))).toBe(text);
  });

  it('hook install and uninstall copilot round-trip, and hook list names it', async () => {
    const m = machine();
    fs.mkdirSync(m.copilot);
    expect(await hippo(m, 'hook', 'list')).toContain('copilot');
    await hippo(m, 'hook', 'install', 'copilot');
    expect(fs.existsSync(path.join(m.copilot, 'hooks', 'hippo.json'))).toBe(true);
    const out = await hippo(m, 'hook', 'uninstall', 'copilot');
    expect(out).toContain("Removed hippo's Copilot hooks file");
    expect(out).toContain('Removed the "hippo" MCP server');
    expect(fs.existsSync(path.join(m.copilot, 'hooks', 'hippo.json'))).toBe(false);
    expect(await hippo(m, 'hook', 'uninstall', 'copilot')).toContain(
      'No hippo Copilot hooks, MCP server or instructions found.',
    );
  });

  it('setup on a machine with only VS Code installs the hooks and both VS Code files, and names the hook version and the profiles it left alone', async () => {
    const m = machine();
    const user = path.join(m.root, 'vscode-data', 'Code', 'User');
    fs.mkdirSync(path.join(user, 'profiles', 'work'), { recursive: true });
    const out = await hippo(m, 'setup', '--no-schedule', '--no-learn');
    expect(out).toContain(`Installed hippo's Copilot hooks (${HOOK_LIST})`);
    expect(out).toContain(
      'hooks need VS Code 1.109.3 or later with chat.useHooks on (the default); older versions get the MCP server and the instructions file only',
    );
    expect(out).toContain(`Found VS Code profiles (work) under ${path.join(user, 'profiles')}`);
    expect(readJson(path.join(m.copilot, 'mcp-config.json'))).toEqual({ mcpServers: { hippo: HIPPO_SERVER } });
    expect(read(path.join(m.copilot, 'copilot-instructions.md'))).toContain(START);
    expect(readHooks(path.join(m.copilot, 'hooks', 'hippo.json'))).toEqual(CONTRACT_HOOKS);
    expect(readJson(path.join(user, 'mcp.json'))).toEqual({ servers: { hippo: VSCODE_SERVER } });
    expect(read(path.join(user, 'prompts', 'hippo.instructions.md'))).toBe(VSCODE_INSTRUCTIONS);
    expect(fs.readdirSync(path.join(user, 'profiles', 'work'))).toEqual([]);

    const removed = await hippo(m, 'hook', 'uninstall', 'copilot');
    expect(removed).toContain(`Removed the "hippo" MCP server from ${path.join(user, 'mcp.json')}`);
    expect(removed).toContain(
      `Removed the hippo instructions file ${path.join(user, 'prompts', 'hippo.instructions.md')}`,
    );
  });

  it('init with VS Code alone installs Copilot and names the undo command, and uninstall takes back only hippo', async () => {
    const m = machine();
    const mcp = path.join(m.root, 'vscode-data', 'Code', 'User', 'mcp.json');
    writeFile(mcp, JSON.stringify({ servers: { playwright: USER_SERVER } }));
    const home = [path.join(m.copilot, 'mcp-config.json'), path.join(m.copilot, 'copilot-instructions.md')];
    const init = ['init', '--no-schedule', '--no-learn', '--no-embeddings'];
    const wrote = (await hippo(m, ...init)).split('\n').find((line) => line.includes('Copilot: wrote'))!;
    expect(wrote).toContain(mcp);
    for (const file of home) expect(wrote).toContain(file);
    expect(wrote).toContain('Remove them: hippo hook uninstall copilot');
    const files = [...home, mcp, path.join(m.copilot, 'hooks', 'hippo.json')];
    const bytes = files.map(read);
    expect(await hippo(m, ...init)).not.toContain('Copilot: wrote');
    expect(files.map(read)).toEqual(bytes);

    await hippo(m, 'hook', 'uninstall', 'copilot');
    expect(readJson(mcp)).toEqual({ servers: { playwright: USER_SERVER } });
    expect(fs.existsSync(path.join(m.copilot, 'hooks', 'hippo.json'))).toBe(false);
    expect(
      home
        .filter((file) => fs.existsSync(file))
        .map(read)
        .join(''),
    ).not.toContain('hippo');
  });

  it('init with no VS Code and no Copilot folder writes nothing for Copilot', async () => {
    const m = machine();
    expect(await hippo(m, 'init', '--no-schedule', '--no-learn', '--no-embeddings')).not.toContain('Copilot');
    expect(fs.existsSync(m.copilot)).toBe(false);
    expect(fs.existsSync(path.join(m.root, 'vscode-data'))).toBe(false);
  });

  it('setup prints the "servers" snippet when a VS Code mcp.json has comments, and --dry-run names the VS Code files', async () => {
    const m = machine();
    const user = path.join(m.root, 'vscode-data', 'Code', 'User');
    const text = '{\n  // mine\n  "servers": {}\n}\n';
    writeFile(path.join(user, 'mcp.json'), text);
    expect(await hippo(m, 'setup', '--dry-run', '--no-schedule', '--no-learn')).toContain(
      `[dry-run] would add the MCP server to ${path.join(user, 'mcp.json')} and write ${path.join(user, 'prompts', 'hippo.instructions.md')}`,
    );
    expect(fs.existsSync(m.copilot)).toBe(false);
    expect(await hippo(m, 'setup', '--no-schedule', '--no-learn')).toContain(
      `add this under "servers" by hand: ${mcpServerSnippet(VSCODE_MCP)}`,
    );
    expect(read(path.join(user, 'mcp.json'))).toBe(text);
  });

  it.each([
    ['an edited block', `${START}\nmy own hippo notes\n${END}\n`, 'Kept the hippo block in'],
    [
      'a start marker with no end',
      `${START}\nhalf a block\n`,
      `has ${START} with no ${END}, so hippo left it unchanged`,
    ],
  ])(
    'setup leaves copilot-instructions.md holding %s as it was and says so in one line',
    async (_label, text, line) => {
      const m = machine();
      const file = path.join(m.copilot, 'copilot-instructions.md');
      writeFile(file, text);
      const out = await hippo(m, 'setup', '--no-schedule', '--no-learn');
      expect(out.split('\n').filter((l) => l.includes(line))).toHaveLength(1);
      expect(read(file)).toBe(text);
    },
  );

  it('setup ends on a line that fits a dry run and a machine with no tool', async () => {
    const m = machine();
    const lastLine = async (...flags: string[]): Promise<string | undefined> =>
      (await hippo(m, 'setup', '--no-schedule', '--no-learn', ...flags)).trim().split('\n').at(-1);
    expect(await lastLine()).toBe('Done. Found no AI tool that hippo setup can add hooks to.');
    fs.mkdirSync(m.copilot);
    expect(await lastLine('--dry-run')).toBe('Dry run: nothing was changed.');
    expect(fs.readdirSync(m.copilot)).toEqual([]);
  });

  it('setup names the rule page only when it set the hooks of Claude Code', async () => {
    const m = machine();
    const setup = (...flags: string[]): Promise<string> => hippo(m, 'setup', '--no-schedule', '--no-learn', ...flags);
    fs.mkdirSync(m.copilot);
    expect(await setup()).not.toContain('hippo rules build');
    fs.mkdirSync(path.join(m.home, '.claude'));
    expect(await setup('--dry-run')).not.toContain('hippo rules build');
    expect((await setup()).trim().split('\n').slice(-2)).toEqual([
      'hippo keeps a page of your own rules: by itself on a Claude plan, or with hippo rules build on your plan or key',
      'Done. Restart your AI tool to activate the hooks.',
    ]);
  });

  it('setup reports a filesystem error on mcp-config.json with its own message and goes on to finish', async () => {
    const m = machine();
    fs.mkdirSync(path.join(m.copilot, 'mcp-config.json'), { recursive: true });
    const out = await hippo(m, 'setup', '--no-schedule', '--no-learn');
    expect(out).toMatch(/WARNING: hippo could not use .*mcp-config\.json \(EISDIR/);
    expect(out).toContain('Wrote the hippo block ->');
    expect(out).toContain('Done. Restart your AI tool');
  });
});

it("under the test helpers, the VS Code mcp.json that init would use sits in the test's own folder", () => {
  const fake = withFakeHome('hippo-vscode-guard-');
  const child = childEnv({ HOME: fake.home, USERPROFILE: fake.home });
  const mcpFiles = [
    ...vscodeDataFolders({ env: processEnv(), home: os.homedir(), platform: process.platform }),
    ...vscodeDataFolders({ env: child, home: fake.home, platform: process.platform }),
  ].map((dir) => path.join(dir, 'User', 'mcp.json'));
  for (const file of [...mcpFiles, copilotPaths().mcpConfig, child.COPILOT_HOME!]) {
    expect(path.relative(fake.home, file).startsWith('..'), file).toBe(false);
  }
  fake.cleanup();
});
