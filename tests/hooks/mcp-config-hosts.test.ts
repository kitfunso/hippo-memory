import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import type { Homes } from '../../src/base/util/agent-homes.js';
import { log } from '../../src/base/util/log.js';
import { type JsonObject } from '../../src/base/util/json.js';
import {
  installMcpConfigHost,
  isMcpConfigHostPresent,
  uninstallMcpConfigHost,
} from '../../src/surface/hooks-install/mcp-config.js';
import {
  isMcpFailure,
  isMcpMaybeHippo,
  MCP_CONFIG_HOSTS,
  npxMentionsHippo,
  runsHippoMcp,
} from '../../src/surface/hooks-install/rules/mcp-config.js';
import { mcpInstallLines, mcpRemoveLines } from '../../src/surface/cli/mcp-config-report.js';
import {
  BOM,
  CMD,
  expectMaybeHippo,
  fileOf,
  home,
  homes,
  install,
  MAYBE_HIPPO_NPX,
  MAYBE_HIPPO_NPX_ARGS,
  read,
  readJson,
  rowNamed,
  TABLE,
  uninstall,
  useMcpHome,
  write,
} from '../_helpers/mcp-config-world.js';

useMcpHome();

const JSON_HOSTS = ['junie', 'antigravity', 'muse-code', 'zed', 'cline', 'warp'] as const;
const KEY = {
  junie: 'mcpServers',
  antigravity: 'mcpServers',
  'muse-code': 'mcp_servers',
  zed: 'context_servers',
  cline: 'mcpServers',
  warp: 'mcpServers',
} as const satisfies Record<string, string>;
const SERVER = {
  junie: { command: CMD, args: ['mcp'] },
  antigravity: { command: CMD, args: ['mcp'] },
  'muse-code': { transport: 'stdio', command: CMD, args: ['mcp'], mode: 'optional' },
  zed: { command: CMD, args: ['mcp'] },
  cline: { command: CMD, args: ['mcp'] },
  warp: { command: CMD, args: ['mcp'] },
} satisfies Record<string, JsonObject>;
const BASE = {
  junie: {},
  antigravity: {},
  'muse-code': { schema_version: 1 },
  zed: {},
  cline: {},
  warp: {},
} as const satisfies Record<string, JsonObject>;
const USER_SERVER = { command: 'npx', args: ['their-server'] };
const HAND_WRITTEN: [string, JsonObject][] = [
  ['hippo with mcp', { command: 'hippo', args: ['mcp'] }],
  ['a Windows path to hippo.cmd', { command: 'C:\\Users\\me\\AppData\\Roaming\\npm\\hippo.cmd', args: ['mcp'] }],
];
const NOT_HIPPO_MCP: [string, JsonObject][] = [
  ['hippo serve', { command: 'hippo', args: ['serve'] }],
  ['hippo recall', { command: 'hippo', args: ['recall'] }],
  ['npx with another package', { command: 'npx', args: ['-y', 'other-memory', 'mcp'] }],
  ['npx with a hyphenated sibling name', { command: 'npx', args: ['-y', 'my-hippo-memory-helper', 'mcp'] }],
];
const FILE_STYLES: [string, string, string, string, string][] = [
  ['a BOM, CRLF and four spaces', BOM, '\r\n', '    ', '\r\n'],
  ['tabs', '', '\n', '\t', '\n'],
  ['no final line break', '', '\n', '  ', ''],
];

function failStat(failure: Error, target: string): void {
  const real = fs.statSync;
  // SAFETY: the stand-in forwards every call it does not fail to the real statSync with the caller's own arguments.
  const stand = ((p: fs.PathLike, ...rest: [fs.StatSyncOptions?]) => {
    if (String(p) === target) throw failure;
    return real(p, ...rest);
  }) as typeof fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(stand);
  syncBuiltinESMExports();
}

describe('the host rows', () => {
  it('name the seven hosts and the files hippo edits', () => {
    expect(MCP_CONFIG_HOSTS.map((row) => row.name)).toEqual([
      'junie',
      'antigravity',
      'grok-build',
      'muse-code',
      'zed',
      'cline',
      'warp',
    ]);
    expect(fileOf('junie')).toBe(path.join(home, '.junie', 'mcp', 'mcp.json'));
    expect(fileOf('antigravity')).toBe(path.join(home, '.gemini', 'config', 'mcp_config.json'));
    expect(fileOf('grok-build')).toBe(path.join(home, '.grok', 'config.toml'));
    expect(fileOf('muse-code')).toBe(path.join(home, '.config', 'muse', 'settings.json'));
    const zed = process.platform === 'win32' ? ['AppData', 'Roaming', 'Zed'] : ['.config', 'zed'];
    expect(fileOf('zed')).toBe(path.join(home, ...zed, 'settings.json'));
    expect(fileOf('cline')).toBe(path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'));
    expect(fileOf('warp')).toBe(path.join(home, '.warp', '.mcp.json'));
  });

  it('read HOME and XDG_CONFIG_HOME before default paths', () => {
    const elsewhere: Homes = { home: path.join(home, 'profile'), env: { HOME: home } };
    expect(rowNamed('junie').file(elsewhere)).toBe(fileOf('junie'));
    const xdg = path.join(home, 'xdg');
    const withXdg: Homes = { home, env: { XDG_CONFIG_HOME: xdg } };
    expect(rowNamed('muse-code').file(withXdg)).toBe(path.join(xdg, 'muse', 'settings.json'));
    expect(rowNamed('muse-code').dirs(withXdg)).toEqual([path.join(xdg, 'muse')]);
  });

  it('count a host as present only when one of its folders exists, not a file', () => {
    for (const row of MCP_CONFIG_HOSTS) expect(isMcpConfigHostPresent(row, homes)).toBe(false);
    write(path.join(home, '.junie'), 'not a folder');
    expect(isMcpConfigHostPresent(rowNamed('junie'), homes)).toBe(false);
    fs.rmSync(path.join(home, '.junie'));
    fs.mkdirSync(path.join(home, '.gemini'));
    expect(isMcpConfigHostPresent(rowNamed('antigravity'), homes)).toBe(false);
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'));
    expect(isMcpConfigHostPresent(rowNamed('antigravity'), homes)).toBe(true);
    fs.mkdirSync(path.join(home, '.junie'));
    fs.mkdirSync(path.join(home, '.grok'));
    fs.mkdirSync(path.join(home, '.config', 'muse'), { recursive: true });
    for (const name of ['junie', 'grok-build', 'muse-code']) {
      expect(isMcpConfigHostPresent(rowNamed(name), homes)).toBe(true);
    }
  });

  it('honor GROK_HOME when set and non-blank, checking and writing only there', () => {
    const grok = path.join(home, 'grok-elsewhere');
    const withGrok: Homes = { home, env: { GROK_HOME: grok } };
    expect(rowNamed('grok-build').file(withGrok)).toBe(path.join(grok, 'config.toml'));
    expect(rowNamed('grok-build').dirs(withGrok)).toEqual([grok]);
    for (const blank of ['', '  ']) {
      const blankHome: Homes = { home, env: { GROK_HOME: blank } };
      expect(rowNamed('grok-build').file(blankHome)).toBe(fileOf('grok-build'));
      expect(rowNamed('grok-build').dirs(blankHome)).toEqual([path.join(home, '.grok')]);
    }
    fs.mkdirSync(path.join(home, '.grok'));
    expect(isMcpConfigHostPresent(rowNamed('grok-build'), withGrok)).toBe(false);
    fs.mkdirSync(grok);
    expect(isMcpConfigHostPresent(rowNamed('grok-build'), withGrok)).toBe(true);
    expect(installMcpConfigHost(rowNamed('grok-build'), withGrok).status).toBe('added');
    expect([read(path.join(grok, 'config.toml')), fs.existsSync(fileOf('grok-build'))]).toEqual([TABLE, false]);
  });

  it('warn about a folder whose check fails, count it as absent and still check the other folders', () => {
    const [first, second] = rowNamed('antigravity').dirs(homes);
    fs.mkdirSync(second, { recursive: true });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const failure = Object.assign(new Error(`ENOTDIR: not a directory, stat '${first}'`), {
      code: 'ENOTDIR',
      syscall: 'stat',
    });
    failStat(failure, first);
    expect(isMcpConfigHostPresent(rowNamed('antigravity'), homes)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(first), expect.anything());
    fs.rmSync(second, { recursive: true });
    expect(isMcpConfigHostPresent(rowNamed('antigravity'), homes)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('throw a folder check failure that is not a filesystem error', () => {
    failStat(new TypeError('bad argument'), rowNamed('junie').dirs(homes)[0]);
    expect(() => isMcpConfigHostPresent(rowNamed('junie'), homes)).toThrow('bad argument');
  });
});

describe.each(JSON_HOSTS)('%s JSON host', (name) => {
  const entry = (): JsonObject => ({ [KEY[name]]: { hippo: SERVER[name] } });

  it('adds to a missing file, then reports present', () => {
    expect(install(name)).toEqual({ name, file: fileOf(name), status: 'added' });
    const written = readJson(fileOf(name));
    expect(written).toMatchObject(entry());
    expect(install(name).status).toBe('present');
    expect(readJson(fileOf(name))).toEqual(written);
  });

  it('keeps a user "hippo" entry: user-owned on add and on remove', () => {
    const text = JSON.stringify({ [KEY[name]]: { hippo: USER_SERVER } });
    write(fileOf(name), text);
    expect(install(name).status).toBe('user-owned');
    expect(uninstall(name).status).toBe('user-owned');
    expect(read(fileOf(name))).toBe(text);
  });

  it('keeps an entry with a key hippo did not write that still runs hippo mcp', () => {
    const text = JSON.stringify({ [KEY[name]]: { hippo: { ...SERVER[name], env: { A: 'b' } } } });
    write(fileOf(name), text);
    expect(install(name).status).toBe('kept');
    expect(uninstall(name).status).toBe('kept');
    expect(read(fileOf(name))).toBe(text);
  });

  it.each(HAND_WRITTEN)(
    'counts a "hippo-memory" entry with %s as hippo\'s: kept, no byte changed',
    (_label, server) => {
      const text = JSON.stringify({ [KEY[name]]: { 'hippo-memory': server } });
      write(fileOf(name), text);
      expect(install(name).status).toBe('kept');
      expect(uninstall(name).status).toBe('kept');
      expect(read(fileOf(name))).toBe(text);
    },
  );

  it.each(HAND_WRITTEN.slice(1))(
    'counts a "hippo" entry with %s as hippo\'s: kept, no byte changed',
    (_label, server) => {
      const text = JSON.stringify({ [KEY[name]]: { hippo: server } });
      write(fileOf(name), text);
      expect(install(name).status).toBe('kept');
      expect(uninstall(name).status).toBe('kept');
      expect(read(fileOf(name))).toBe(text);
    },
  );

  it.each(MAYBE_HIPPO_NPX)(
    'warns and leaves an npx entry (%s) unchanged on install and uninstall under hippo-memory and hippo',
    (_label, server) => {
      for (const key of ['hippo-memory', 'hippo']) {
        expectMaybeHippo(name, key, JSON.stringify({ [KEY[name]]: { [key]: server } }));
      }
    },
  );

  it('prefers kept over maybeHippo when both exist', () => {
    const text = JSON.stringify({
      [KEY[name]]: {
        npxOne: { command: 'npx', args: ['-y', 'hippo-memory', 'mcp'] },
        exactOne: { command: 'hippo', args: ['mcp'] },
      },
    });
    write(fileOf(name), text);
    expect([install(name).status, uninstall(name).status, read(fileOf(name))]).toEqual(['kept', 'kept', text]);
  });

  it.each(NOT_HIPPO_MCP)('does not count a "hippo-memory" entry running %s: install adds "hippo"', (_label, server) => {
    const before = { ...BASE[name], [KEY[name]]: { 'hippo-memory': server } };
    write(fileOf(name), JSON.stringify(before));
    expect(uninstall(name).status).toBe('absent');
    expect(install(name).status).toBe('added');
    expect(readJson(fileOf(name))).toMatchObject({ [KEY[name]]: { 'hippo-memory': server, hippo: SERVER[name] } });
    expect(uninstall(name).status).toBe('removed');
    expect(readJson(fileOf(name))).toEqual(before);
    expect(uninstall(name).status).toBe('absent');
  });

  it.each(FILE_STYLES)('keeps the file style on install and uninstall: %s', (_label, bom, eol, indent, end) => {
    const dress = (value: JsonObject): string => bom + JSON.stringify(value, null, indent).replace(/\n/g, eol) + end;
    const original = dress({ ...BASE[name], theme: 'dark', [KEY[name]]: { theirs: USER_SERVER } });
    write(fileOf(name), original);
    expect(install(name).status).toBe('added');
    // Zed's file is edited in place, so the entry goes first in its table.
    const both = { theirs: USER_SERVER, hippo: SERVER[name] };
    const servers = name === 'zed' ? { hippo: SERVER[name], theirs: USER_SERVER } : both;
    expect(read(fileOf(name))).toBe(dress({ ...BASE[name], theme: 'dark', [KEY[name]]: servers }));
    expect(install(name).status).toBe('present');
    expect(uninstall(name).status).toBe('removed');
    expect(read(fileOf(name))).toBe(original);
  });

  it.skipIf(name === 'zed')('reports unreadable for a file with comments', () => {
    const text = `// mine\n{ "${KEY[name]}": {} }\n`;
    write(fileOf(name), text);
    expect(install(name).status).toBe('unreadable');
    expect(uninstall(name).status).toBe('unreadable');
    expect(read(fileOf(name))).toBe(text);
  });

  it('reports unreadable when the server table is not an object', () => {
    const text = JSON.stringify({ [KEY[name]]: [] });
    write(fileOf(name), text);
    expect(install(name).status).toBe('unreadable');
    expect(read(fileOf(name))).toBe(text);
  });

  it('removes its own entry and drops an empty server table', () => {
    install(name);
    expect(uninstall(name).status).toBe('removed');
    expect(readJson(fileOf(name))).not.toHaveProperty(KEY[name]);
    expect(uninstall(name).status).toBe('absent');
  });

  it('reports absent for a missing file and writes nothing', () => {
    expect(uninstall(name).status).toBe('absent');
    expect(fs.existsSync(fileOf(name))).toBe(false);
  });

  it('keeps every other server and top-level key', () => {
    const before = { ...BASE[name], theme: 'dark', [KEY[name]]: { theirs: USER_SERVER } };
    write(fileOf(name), JSON.stringify(before));
    expect(install(name).status).toBe('added');
    expect(readJson(fileOf(name))).toMatchObject({ theme: 'dark', [KEY[name]]: { theirs: USER_SERVER } });
    expect(uninstall(name).status).toBe('removed');
    expect(readJson(fileOf(name))).toEqual(before);
  });
});

describe('muse-code schema_version', () => {
  const written = { schema_version: 1, mcp_servers: { hippo: SERVER['muse-code'] } };

  it('seeds schema_version 1 in a missing file', () => {
    install('muse-code');
    expect(readJson(fileOf('muse-code'))).toEqual(written);
  });

  it.each([[''], ['  \n'], [BOM]])('seeds schema_version 1 in a blank file %j', (text) => {
    write(fileOf('muse-code'), text);
    expect(install('muse-code').status).toBe('added');
    expect(readJson(fileOf('muse-code'))).toEqual(written);
  });

  it.each([['{}'], ['{"theme":"x"}'], ['{"mcp_servers":{"theirs":{"command":"x","args":[]}}}']])(
    'leaves an existing file with no schema_version unchanged: invalid for %s',
    (text) => {
      write(fileOf('muse-code'), text);
      expect(install('muse-code')).toEqual({ name: 'muse-code', file: fileOf('muse-code'), status: 'invalid' });
      expect(uninstall('muse-code').status).toBe('absent');
      expect(read(fileOf('muse-code'))).toBe(text);
    },
  );

  it.each([[true], [false]])(
    'keeps a hand-written entry with no mode, which Muse reads as required: kept, no byte changed (schema_version %s)',
    (withSchema) => {
      const entry = { transport: 'stdio', command: 'hippo', args: ['mcp'] };
      const servers = { hippo: entry };
      const text = JSON.stringify(withSchema ? { schema_version: 1, mcp_servers: servers } : { mcp_servers: servers });
      write(fileOf('muse-code'), text);
      expect(install('muse-code').status).toBe('kept');
      expect(uninstall('muse-code').status).toBe('kept');
      expect(read(fileOf('muse-code'))).toBe(text);
    },
  );

  it('keeps an existing schema_version value as it is', () => {
    write(fileOf('muse-code'), '{"schema_version":2}');
    install('muse-code');
    expect(readJson(fileOf('muse-code'))).toEqual({ schema_version: 2, mcp_servers: written.mcp_servers });
  });

  it('never removes schema_version on uninstall', () => {
    install('muse-code');
    uninstall('muse-code');
    expect(readJson(fileOf('muse-code'))).toEqual({ schema_version: 1 });
    write(fileOf('muse-code'), JSON.stringify({ mcp_servers: written.mcp_servers }));
    uninstall('muse-code');
    expect(readJson(fileOf('muse-code'))).toEqual({});
  });

  it('adds nothing when uninstall meets a blank file', () => {
    write(fileOf('muse-code'), '');
    expect([uninstall('muse-code').status, read(fileOf('muse-code'))]).toEqual(['absent', '']);
  });

  it('reuses legacy mcpServers and reports conflicting-keys when both spellings exist', () => {
    const legacy = { schema_version: 1, mcpServers: { theirs: USER_SERVER } };
    write(fileOf('muse-code'), JSON.stringify(legacy));
    expect(install('muse-code').status).toBe('added');
    expect(readJson(fileOf('muse-code'))).toEqual({
      schema_version: 1,
      mcpServers: { theirs: USER_SERVER, hippo: SERVER['muse-code'] },
    });
    expect([uninstall('muse-code').status, readJson(fileOf('muse-code'))]).toEqual(['removed', legacy]);
    expectMaybeHippo(
      'muse-code',
      'mem',
      JSON.stringify({
        schema_version: 1,
        mcpServers: { mem: { command: 'npx', args: ['-y', 'hippo-memory', 'mcp'] } },
      }),
      'mcpServers',
    );
    const both = JSON.stringify({ schema_version: 1, mcp_servers: {}, mcpServers: {} });
    write(fileOf('muse-code'), both);
    const row = rowNamed('muse-code');
    expect([install('muse-code').status, uninstall('muse-code').status, read(fileOf('muse-code'))]).toEqual([
      'conflicting-keys',
      'conflicting-keys',
      both,
    ]);
    expect(mcpInstallLines(fileOf('muse-code'), 'conflicting-keys', row, 'snippet')[0]).toContain(
      '"mcp_servers" and "mcpServers"',
    );
    expect(mcpRemoveLines(fileOf('muse-code'), 'conflicting-keys', row)[0]).toContain('"mcp_servers" and "mcpServers"');
  });
});

describe('runsHippoMcp and npxMentionsHippo', () => {
  const npxArgLists = [
    ...MAYBE_HIPPO_NPX_ARGS.map(([, args]) => args),
    ['hippo-memory', 'mcp'],
    ['--package=hippo-memory@3.16.0', 'hippo', 'mcp'],
  ];

  it('matches exact hippo mcp only and detects npx mentions without flag parsing', () => {
    const hippos = [
      'hippo',
      'hippo.cmd',
      'C:\\Users\\me\\AppData\\Roaming\\npm\\hippo.cmd',
      '/usr/local/bin/hippo',
      'HIPPO.EXE',
    ];
    for (const cmd of hippos) expect(runsHippoMcp(cmd, ['mcp'])).toBe(true);
    for (const args of [['serve'], ['mcp', '--x'], []]) expect(runsHippoMcp('hippo', args)).toBe(false);
    for (const cmd of ['npx', 'npx.cmd', '/usr/local/bin/npx']) {
      for (const args of npxArgLists) {
        expect([runsHippoMcp(cmd, args), npxMentionsHippo(cmd, args)]).toEqual([false, true]);
      }
    }
    for (const args of [['-y', 'other-memory', 'mcp'], ['-y', 'my-hippo-memory-helper', 'mcp'], []]) {
      expect(npxMentionsHippo('npx', args)).toBe(false);
    }
    for (const cmd of ['hippo', 'node']) expect(npxMentionsHippo(cmd, ['hippo-memory', 'mcp'])).toBe(false);
    const vals = [{ failed: 'EACCES' }, { maybeHippo: 'hippo' }, 'kept'] as const;
    expect(vals.map(isMcpFailure)).toEqual([true, false, false]);
    expect(vals.map(isMcpMaybeHippo)).toEqual([false, true, false]);
  });
});

describe('a filesystem error on one host file', () => {
  it.each(['junie', 'grok-build'])('on %s leaves other hosts installed and reports uninstall failure', (broken) => {
    fs.mkdirSync(fileOf(broken), { recursive: true });
    const added = MCP_CONFIG_HOSTS.map((row) => installMcpConfigHost(row, homes));
    expect(added.filter((r) => isMcpFailure(r.status)).map((r) => r.name)).toEqual([broken]);
    for (const r of added.filter((r) => r.name !== broken)) {
      expect([r.status, fs.statSync(r.file).isFile()]).toEqual(['added', true]);
    }
    const removed = MCP_CONFIG_HOSTS.map((row) => uninstallMcpConfigHost(row, homes));
    expect(removed.filter((r) => isMcpFailure(r.status)).map((r) => r.name)).toEqual([broken]);
    expect(fs.statSync(fileOf(broken)).isDirectory()).toBe(true);
  });
});
