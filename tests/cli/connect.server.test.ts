// `hippo connect`, with stand-ins for tailscale and crontab and the real chat server in this process.
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatConnectionsPath, readChatConnections } from '../../src/host/chat-connections.js';
import { cliStdioHost } from '../../src/surface/cli/api-context.js';
import { handleConnect } from '../../src/surface/cli/connect.js';
import type { CliFlags } from '../../src/surface/cli/flag-values.js';
import { startAtSignIn, type RunProgram } from '../../src/surface/cli/install-steps.js';
import { closeFunnel, type Programs } from '../../src/surface/cli/way-in.js';
import { serveChat as serve, type ChatServer } from '../../src/surface/server/chat-server.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';

interface Tailscale {
  state: string;
  proxy?: string;
  funnel: boolean;
  broken: boolean;
  clicked?: () => void;
}

const OWN = { url: 'https://pc.example.test' };
let home: string;
let running: ChatServer[];
/** Every program call and printed line, in order. */
let events: string[];
let tailscale: Tailscale;
let crontab: string;

const programs: Programs = {
  platform: 'linux',
  tailscale: () => (tailscale.state === 'none' ? null : '/opt/tailscale'),
  run: (exe, args, opts) => {
    events.push([exe, ...args].join(' '));
    if (exe === 'crontab') return args[0] === '-l' ? crontab : (crontab = String(opts.input));
    if (args[0] === 'status') {
      return JSON.stringify({ BackendState: tailscale.state, Self: { DNSName: 'pc.ts.test.' } });
    }
    if (args[0] === 'funnel') {
      if (tailscale.broken) throw new Error('not allowed');
      tailscale.funnel = args[1] === '--bg';
      if (tailscale.funnel) tailscale.clicked?.();
      tailscale.proxy = tailscale.funnel ? `http://127.0.0.1:${args[3]}` : undefined;
    }
    if (tailscale.proxy === undefined) return '{}';
    const Web = { 'pc.ts.test:443': { Handlers: { '/': { Proxy: tailscale.proxy } } } };
    return JSON.stringify({ Web, AllowFunnel: { 'pc.ts.test:443': tailscale.funnel } });
  },
};
const startServer = (at: string): void => {
  const close = closeFunnel.bind(null, programs);
  void serve({ home: at, host: cliStdioHost(), closeFunnel: close }).then((server) => server && running.push(server));
};

/** What the command printed, whether it ended well or not. */
async function connect(name: string, flags: CliFlags = {}): Promise<string> {
  const from = events.length;
  const ctx = { hippoRoot: home, tenantId: 'default', args: [name], flags };
  await handleConnect(ctx, { programs, startServer }).catch((err: Error) => events.push(`${err.message}\n`));
  return events.slice(from).join('\n');
}
const file = () => readChatConnections(home);
const keyIn = (text: string): string | undefined => /hc_[\w-]{43}/.exec(text)?.[0];

beforeEach(() => {
  home = makeRoot('connect');
  vi.stubEnv('HIPPO_HOME', home);
  [running, events, crontab] = [[], [], ''];
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', undefined);
  tailscale = { state: 'Running', funnel: false, broken: false };
  for (const to of ['log', 'error'] as const) vi.spyOn(console, to).mockImplementation((text) => events.push(text));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.map((server) => server.stop()));
});

describe('hippo connect', () => {
  it.each<[string, string, CliFlags, () => void, RegExp]>([
    ['a name that does not fit', 'Alder!', {}, () => {}, /small letters, digits/],
    ['a project with no store', 'alder', { project: ['/'] }, () => {}, /no hippo store/],
    ['an address that is not https', 'alder', { url: 'http://a.test' }, () => {}, /https address/],
    ['no tailscale', 'alder', {}, () => (tailscale.state = 'none'), /Install Tailscale/],
    ['tailscale signed out', 'alder', {}, () => (tailscale.state = 'NeedsLogin'), /tailscale up/],
    ['port 443 in use', 'alder', {}, () => (tailscale.proxy = 'http://127.0.0.1:80'), /in use for something else/],
    [
      'a shared home store',
      'alder',
      OWN,
      () => writeFileSync(`${home}/config.json`, '{"sharedStore":true}'),
      /shared store/,
    ],
    ['a damaged file', 'alder', OWN, () => writeFileSync(chatConnectionsPath(home), '{'), /is damaged. Delete it/],
  ])('refuses %s in one sentence and writes nothing', async (_, name, flags, arrange, says) => {
    if (flags !== OWN) vi.stubEnv('HIPPO_HOME', (home = `${home}-none`));
    arrange();
    const before = [existsSync(home), tailscale.proxy];
    expect(await connect(name, flags)).toMatch(says);
    if (says.source.includes('damaged')) return;
    expect([existsSync(home), tailscale.proxy, existsSync(chatConnectionsPath(home))]).toEqual([...before, false]);
  });

  it('refuses a shared store and the home store as a project', async () => {
    const shared = makeStore('shop', { config: { sharedStore: true } });
    const own = makeStore('home');
    vi.stubEnv('HIPPO_HOME', (home = own.root));
    for (const folder of [shared.base, own.base]) {
      expect(await connect('alder', { ...OWN, project: [folder] })).toMatch(/not of one project/);
    }
    expect(file()).toBeUndefined();
  });

  it('says what it opens, opens it, and only then gives the one key', async () => {
    const { root, base } = makeStore('birch');
    const text = await connect('claude', { project: [base] });
    const at = (part: string): number => text.indexOf(part);
    expect(at('Only an app with the key gets an answer there.')).toBeGreaterThan(0);
    expect(at('funnel --bg --yes')).toBeGreaterThan(at('Only an app with the key'));
    expect(at('hc_')).toBeGreaterThan(at('funnel --bg --yes'));
    expect(text.split(keyIn(text)!)).toHaveLength(2);
    expect(text).toContain('https://pc.ts.test/mcp');
    expect(file()!.apps.claude).toMatchObject({ projects: [root] });
    expect(JSON.stringify(file())).not.toContain(keyIn(text));
    // The second time it changes the picks alone.
    const cedar = makeStore('cedar');
    expect(keyIn(await connect('claude', { project: [cedar.base] }))).toBeUndefined();
    expect(file()!.apps.claude).toMatchObject({ projects: [cedar.root], keys: [{}] });
  });

  it('takes another port for the first app when 6791 is taken, and keeps it after that', async () => {
    const other = createServer();
    // Taken by this test, or by another program already.
    await new Promise<void>((done) => other.once('error', () => done()).listen(6791, '127.0.0.1', done));
    try {
      expect(await connect('alder', OWN)).toContain(`http://127.0.0.1:${file()!.port}`);
      const { port } = file()!;
      expect(port).not.toBe(6791);
      await connect('birch', OWN);
      await connect('alder', { off: true });
      await connect('birch', { off: true });
      await connect('birch', OWN);
      expect(file()!.port).toBe(port);
    } finally {
      other.close();
    }
  });

  it('gives no key when Funnel fails, and goes on when it is run again', async () => {
    tailscale.broken = true;
    expect(await connect('alder')).toMatch(/run hippo connect alder again/);
    expect(file()!.apps.alder!.keys).toEqual([]);
    tailscale.broken = false;
    expect(keyIn(await connect('alder'))).toBeDefined();
  });

  it('puts everything back when --off comes while the person still clicks', async () => {
    tailscale.clicked = () =>
      writeFileSync(chatConnectionsPath(home), JSON.stringify({ port: file()!.port, apps: {} }));
    const text = await connect('alder');
    expect(text).toMatch(/alder was disconnected meanwhile/);
    expect([keyIn(text), tailscale.funnel, crontab]).toEqual([undefined, false, '']);
  });

  it('gives any other name the general steps, and Muse a prompt without the key', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(makeStore('shop').base);
    const text = await connect('constructor', OWN);
    expect(text).toContain(
      'hippo has no steps of its own for constructor. These fit any app that takes the address of a remote MCP server ' +
        'and a key. Typed the wrong name? hippo connect constructor --off',
    );
    expect(text).toContain(`http://127.0.0.1:${file()!.port}`);
    expect(text).toContain('this project too: hippo connect constructor --project .');
    const muse = await connect('muse');
    expect(muse.indexOf('hippo_recall')).toBeLessThan(muse.indexOf('type: hc_'));
    expect(events.filter((line) => line.startsWith('/opt/tailscale'))).toEqual([]);
  });

  it('closes its Funnel before it goes to the own address of the person', async () => {
    await connect('alder');
    tailscale.broken = true;
    expect(await connect('birch', OWN)).toMatch(/still leads to hippo/);
    expect(file()!.url).toBe('https://pc.ts.test');
    tailscale.broken = false;
    expect(await connect('birch', { url: 'https://pc.example.test/mcp/' })).toMatch(/connected before.*new address/s);
    expect([tailscale.funnel, file()!.url, file()!.funnel]).toEqual([false, OWN.url, undefined]);
  });

  it('ends one app at a time, and all it opened with the last', async () => {
    crontab = '0 1 * * * backup # mine';
    await connect('alder');
    await connect('birch');
    expect(crontab.split('\n')).toEqual([
      '0 1 * * * backup # mine',
      expect.stringMatching(/^@reboot cd ".*" && .* hippo connect --serve >> connect.log 2>&1 # hippo:hippo-connect$/),
      '',
    ]);
    await connect('alder', { off: true });
    expect([tailscale.funnel, Object.keys(file()!.apps)]).toEqual([true, ['birch']]);
    tailscale.broken = true;
    expect(await connect('birch', { off: true })).toMatch(/still leads to hippo.*hippo connect birch --off/s);
    await Promise.all(running.map((server) => server.ended));
    tailscale.broken = false;
    await connect('birch', { off: true });
    expect([tailscale.funnel, file()!.url, crontab]).toEqual([false, undefined, '0 1 * * * backup # mine\n']);
    expect(await connect('cedar', { off: true })).toContain('cedar is not connected');
  });

  it('sets a Run value on Windows, and says so when the connection cannot come back by itself', () => {
    const calls: string[][] = [];
    const run: RunProgram = (exe, args) => (calls.push([exe, ...args]), '');
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    expect(startAtSignIn('C:/hippo', true, run, 'win32')).toBe('');
    startAtSignIn('C:/hippo', false, run, 'win32');
    const value = ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'hippo-connect'];
    const command = expect.stringMatching(/^conhost.exe --headless cmd \/c cd \/d "C:\/hippo" .* >> connect.log 2>&1$/);
    expect(calls).toEqual([
      ['C:\\Windows\\System32\\reg.exe', 'add', ...value, '/t', 'REG_SZ', '/d', command, '/f'],
      ['C:\\Windows\\System32\\reg.exe', 'delete', ...value, '/f'],
    ]);
    const says = /does not come back by itself/;
    expect(startAtSignIn('C:/a"b', true, run, 'win32')).toMatch(says);
    expect(startAtSignIn(`C:/${'long/'.repeat(50)}`, true, run, 'win32')).toMatch(says);
    vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
    expect(startAtSignIn('/home/a', true, run, 'linux')).toMatch(says);
    expect(calls).toHaveLength(2);
  });
});
