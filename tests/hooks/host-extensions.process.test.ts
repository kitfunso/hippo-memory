// The OpenClaw plugin and the Pi extension, loaded as their hosts load them, against a stand-in hippo that logs its calls.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hippoOut } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';

interface HostContext {
  readonly cwd?: string;
  readonly workspaceDir?: string;
  readonly sessionId?: string;
}
type Section = { readonly appendSystemContext?: string } | undefined;
type Handler = (event: { readonly systemPrompt?: string }, ctx: HostContext) => Section | Promise<Section>;
type Handlers = Record<string, Handler>;

const HOSTS = { openclaw: '../../extensions/openclaw-plugin/index.js', pi: '../../extensions/pi-extension/index.js' };
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const startDir = process.cwd();
let dir: string;
let warned: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-extension-'));
  warned = [];
  fs.mkdirSync(path.join(dir, 'project', '.hippo'), { recursive: true });
  vi.stubEnv('HIPPO_CALLS', path.join(dir, 'calls'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  process.chdir(startDir);
  removeDirOfWorker(dir);
});

/** An npm folder on PATH whose hippo runs `body`, a script that sees its arguments as `args`. */
function hippoOnPath(body: string): void {
  const npm = path.join(dir, 'npm');
  const script = path.join(npm, 'node_modules', 'hippo-memory', 'bin', 'hippo.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  const log = "require('node:fs').appendFileSync(process.env.HIPPO_CALLS, args.slice(0, 2).join(' ') + '\\n');";
  fs.writeFileSync(script, `#!/usr/bin/env node\nconst args = process.argv.slice(2);${log}${body}`, { mode: 0o755 });
  if (process.platform !== 'win32') fs.symlinkSync(script, path.join(npm, 'hippo'));
  vi.stubEnv('PATH', [npm, path.dirname(process.execPath)].join(path.delimiter));
}

const calls = (): string[] => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n');

interface Tool {
  readonly name: string;
  readonly execute: (id: string, params: { readonly text: string }) => Promise<unknown>;
}

async function load(host: keyof typeof HOSTS, tools: Tool[] = [], ctx: HostContext = {}): Promise<Handlers> {
  vi.resetModules();
  const { default: register } = await import(HOSTS[host]);
  const handlers: Handlers = {};
  register({
    config: { plugins: { entries: { 'hippo-memory': { config: { autoSleep: true } } } } },
    on: (name: string, handler: Handler) => (handlers[name] = handler),
    registerTool: (tool: Tool | ((ctx: HostContext) => Tool)) =>
      tools.push(typeof tool === 'function' ? tool(ctx) : tool),
    registerCommand: () => {},
    logger: { warn: (line: string) => warned.push(line) },
  });
  return handlers;
}

describe('a hippo that npm installed as hippo.cmd', () => {
  it.each(['openclaw', 'pi'] as const)('is started through its script by the %s extension', async (host) => {
    hippoOnPath("console.log('a pinned rule about deploys')");
    // The open project's own script stays silent, so an empty PATH entry that reads it leaves no call.
    const own = path.join(dir, 'project', 'node_modules', 'hippo-memory', 'bin', 'hippo.js');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '');
    process.chdir(path.join(dir, 'project'));
    // Windows splits PATH at `;`. On a POSIX host the second half still gives the shell its node.
    vi.stubEnv('PATH', `;${path.join(dir, 'npm')};${path.delimiter}${path.dirname(process.execPath)}`);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const handlers = await load(host);
    const ctx = { cwd: path.join(dir, 'project'), workspaceDir: path.join(dir, 'project'), sessionId: 's' };
    await (handlers['before_prompt_build'] ?? handlers['session_start']!)({}, ctx);
    expect(calls()).toContain('context --auto');
  });
});

describe('the sleep at the end of a session', () => {
  it.each(['openclaw', 'pi'] as const)(
    'is marked as one that no person waits for by the %s extension',
    async (host) => {
      const hook =
        "require('node:fs').appendFileSync(process.env.HIPPO_CALLS, `hook ${process.env.HIPPO_SESSION_HOOK}\\n`)";
      hippoOnPath(`if (args[0] === 'sleep') ${hook}; else console.log('Remembered [mem_1]')`);
      const ctx = { cwd: path.join(dir, 'project'), workspaceDir: path.join(dir, 'project'), sessionId: 's' };
      const tools: Tool[] = [];
      const handlers = await load(host, tools, ctx);
      const remember = tools.find((tool) => tool.name === 'hippo_remember')!;
      // OpenClaw sleeps once a session saved ten notes.
      if (host === 'openclaw') for (let i = 0; i < 10; i++) await remember.execute('t', { text: `note ${i}` });
      await (handlers['session_end'] ?? handlers['session_shutdown']!)({}, ctx);
      await waitFor(() => calls().some((call) => call.startsWith('hook')), { what: 'a sleep', timeoutMs: 20_000 });
      expect(calls().slice(-2)).toEqual([expect.stringMatching(/^sleep/), 'hook 1']);
    },
  );
});

describe('a copy of the OpenClaw plugin that an update left', () => {
  it('is gone from a home folder with an accent, and a folder that it links to keeps its files', async () => {
    const home = path.join(dir, 'José');
    const copy = path.join(home, '.openclaw', 'extensions', 'hippo-memory.bak-1');
    const linked = path.join(dir, 'project', 'notes.md');
    fs.mkdirSync(path.join(copy, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'dist', 'index.js'), '');
    fs.writeFileSync(linked, '');
    fs.symlinkSync(path.dirname(linked), path.join(copy, 'project'), 'junction');
    vi.stubEnv('USERPROFILE', home);
    await load('openclaw');
    expect([fs.existsSync(copy), fs.existsSync(linked), warned]).toEqual([false, true, []]);
  });
});

describe('the OpenClaw memory section', () => {
  const build = (handlers: Handlers): ReturnType<Handler> =>
    handlers['before_prompt_build']!({}, { sessionId: 's', workspaceDir: path.join(dir, 'project') });

  it('stands in the prompt of every message and is read from the store once', async () => {
    hippoOnPath("console.log('a pinned rule about deploys')");
    const handlers = await load('openclaw');
    const section = { appendSystemContext: '\n\n## Project Memory (Hippo)\na pinned rule about deploys' };
    expect([build(handlers), build(handlers)]).toEqual([section, section]);
    expect(calls()).toEqual(['session log', 'context --auto']);
  });

  it.each([
    ['the store has nothing to give', ''],
    ['the project has no store', "console.error('No hippo store at /project/.hippo');process.exit(1)"],
  ])('is left out when %s, and comes with the first note', async (_when, body) => {
    hippoOnPath(body);
    const handlers = await load('openclaw');
    expect(build(handlers)).toEqual({});
    expect(warned).toEqual([]);
    fs.rmSync(path.join(dir, 'npm'), { recursive: true });
    hippoOnPath("console.log('a pinned rule about deploys')");
    expect(build(handlers)).toHaveProperty('appendSystemContext');
    expect(calls()).toEqual(['session log', 'context --auto', 'context --auto']);
  });

  it('is read again after five minutes, as no recall, and stays when that read fails', async () => {
    vi.stubEnv('HIPPO_READ_ONLY', '');
    hippoOnPath("console.log('notes, read only: ' + (process.env.HIPPO_READ_ONLY || 'no'))");
    const handlers = await load('openclaw');
    const read = (only: string) => ({ appendSystemContext: expect.stringContaining(`read only: ${only}`) });
    expect(build(handlers)).toEqual(read('no'));
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
    expect(build(handlers)).toEqual(read('1'));
    now.mockReturnValue(Date.now() + 5 * 60_000);
    fs.rmSync(path.join(dir, 'npm'), { recursive: true });
    hippoOnPath("throw new Error('the store is locked')");
    expect(build(handlers)).toEqual(read('1'));
    expect(warned.join()).toContain('the store is locked');
  });

  it('never holds the error of a hippo that failed, and comes back once hippo answers', async () => {
    hippoOnPath("if (args[0] === 'context') throw new Error('the store is locked')");
    const handlers = await load('openclaw');
    expect(build(handlers)).toEqual({});
    expect(warned.join()).toContain('the store is locked');
    fs.rmSync(path.join(dir, 'npm'), { recursive: true });
    hippoOnPath("console.log('a pinned rule about deploys')");
    expect(build(handlers)).toHaveProperty('appendSystemContext');
    expect(calls()).toEqual(['session log', 'context --auto', 'context --auto']);
  });
});

describe('the Pi memory section', () => {
  const prompts = async (body: string): Promise<unknown[]> => {
    hippoOnPath(body);
    const handlers = await load('pi');
    await handlers['session_start']!({}, { cwd: path.join(dir, 'project') });
    const event = { systemPrompt: 'You are Pi.' };
    return [await handlers['before_agent_start']!(event, {}), await handlers['before_agent_start']!(event, {})];
  };

  it('joins the system prompt of every prompt through the one event Pi reads it from', async () => {
    const section = { systemPrompt: expect.stringMatching(/^You are Pi\.\n\n## Project Memory[^]*a pinned rule/) };
    expect(await prompts("console.log('a pinned rule about deploys')")).toEqual([section, section]);
  });

  it('does not depend on a store in the folder Pi starts in', async () => {
    hippoOnPath("if (args[0] === 'status') process.exit(1);");
    expect(Object.keys(await load('pi'))).toContain('session_start');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('never holds the error of a hippo that failed', async () => {
    const failing = "if (args[0] === 'context') throw new Error('the store is locked')";
    expect(await prompts(failing)).toEqual([undefined, undefined]);
    expect(vi.mocked(console.error).mock.calls.join()).toContain('the store is locked');
  });
});

describe('what the OpenCode plugin runs after each reply', () => {
  it('sleeps only once the new memories reach the auto-sleep threshold', async () => {
    const [cwd, logFile] = [path.join(dir, 'project'), path.join(dir, '.hippo', 'logs', 'last-sleep.log')];
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, HIPPO_HOME: path.join(dir, '.hippo') };
    const run = (...args: string[]): string => hippoOut(args, { cwd, env, input: '' });
    const reply = async (line: string): Promise<void> => {
      run('session-end', '--runtime', 'opencode');
      const said = (): string => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
      await waitFor(() => said().includes(line), { what: `"${line}" in the sleep log`, timeoutMs: 20_000 });
    };
    run('init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings');
    fs.writeFileSync(path.join(cwd, '.hippo', 'config.json'), '{"autoSleep":{"threshold":1}}');
    await reply('reply close: skip sleep, 0 new memories, threshold 1');
    run('remember', 'Deploys go out on Tuesdays only');
    await reply('reply close: ran sleep at 1 new memories (threshold 1)');
  });
});
