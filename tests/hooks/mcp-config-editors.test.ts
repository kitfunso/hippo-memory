import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import type { Homes } from '../../src/base/util/agent-homes.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { mcpInstallLines } from '../../src/surface/cli/mcp-config-report.js';
import { insertServer, parseJsonc, removeServer } from '../../src/surface/hooks-install/rules/jsonc.js';
import { warpDirs, zedConfigDir } from '../../src/surface/hooks-install/rules/mcp-config.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import {
  BOM,
  CMD,
  fileOf,
  home,
  homes,
  install,
  read,
  readJson,
  rowNamed,
  uninstall,
  useMcpHome,
  write,
} from '../_helpers/mcp-config-world.js';

useMcpHome();

const SERVER = { command: CMD, args: ['mcp'] };

describe('where Cline keeps its MCP file', () => {
  const file = 'cline_mcp_settings.json';
  const at = (...parts: string[]): string => path.join(home, ...parts);

  it.each<[string, () => Homes['env'], () => string, () => string]>([
    ['nothing set', () => ({}), () => at('.cline', 'data', 'settings', file), () => at('.cline', 'data')],
    [
      'CLINE_DIR',
      () => ({ CLINE_DIR: ` ${at('c')} ` }),
      () => at('c', 'data', 'settings', file),
      () => at('c', 'data'),
    ],
    [
      'CLINE_DATA_DIR over CLINE_DIR',
      () => ({ CLINE_DATA_DIR: ` ${at('d')} `, CLINE_DIR: at('c') }),
      () => at('d', 'settings', file),
      () => at('d'),
    ],
    [
      'CLINE_MCP_SETTINGS_PATH over both',
      () => ({ CLINE_MCP_SETTINGS_PATH: ` ${at('p', 's.json')} `, CLINE_DATA_DIR: at('d'), CLINE_DIR: at('c') }),
      () => at('p', 's.json'),
      () => at('d'),
    ],
    [
      'blank values',
      () => ({ CLINE_MCP_SETTINGS_PATH: ' ', CLINE_DATA_DIR: '', CLINE_DIR: '  ' }),
      () => at('.cline', 'data', 'settings', file),
      () => at('.cline', 'data'),
    ],
  ])('%s', (_label, env, expected, data) => {
    const with_: Homes = { home, env: env() };
    expect(rowNamed('cline').file(with_)).toBe(expected());
    expect(rowNamed('cline').dirs(with_)).toEqual([data(), path.dirname(expected())]);
  });
});

describe('the Warp key guard', () => {
  it.each(['mcp', 'servers', 'mcp_servers'])('never adds to a file with "%s", and still takes hippo out', (key) => {
    const text = JSON.stringify({ [key]: {} });
    write(fileOf('warp'), text);
    const result = install('warp');
    expect([result.status, read(fileOf('warp'))]).toEqual(['invalid', text]);
    for (const paste of ['snippet', 'hint'] as const) {
      const [move, add] = mcpInstallLines(result.file, result.status, rowNamed('warp'), paste);
      expect(move).toContain('it has an "mcp", "servers" or "mcp_servers" key');
      expect(move).toContain('Then run `hippo hook install warp`');
      const entry = `"hippo": ${JSON.stringify(SERVER)}`;
      expect(add).toBe(`Or, after you moved them, add this under "mcpServers" by hand: ${entry}`);
    }
    write(fileOf('warp'), JSON.stringify({ [key]: {}, mcpServers: { hippo: SERVER } }));
    expect(uninstall('warp').status).toBe('removed');
    expect(readJson(fileOf('warp'))).toEqual({ [key]: {} });
  });
});

describe('Zed and Warp folders by platform', () => {
  const h = path.join('h');
  const env = { APPDATA: 'roaming', LOCALAPPDATA: 'local', XDG_CONFIG_HOME: 'xdg' };

  it.each<[NodeJS.Platform, Homes['env'], string, string[]]>([
    ['win32', env, path.join('roaming', 'Zed'), [path.join(h, '.warp'), path.join('local', 'warp', 'Warp')]],
    [
      'win32',
      {},
      path.join(h, 'AppData', 'Roaming', 'Zed'),
      [path.join(h, '.warp'), path.join(h, 'AppData', 'Local', 'warp', 'Warp')],
    ],
    ['darwin', env, path.join(h, '.config', 'zed'), [path.join(h, '.warp')]],
    ['linux', env, path.join('xdg', 'zed'), [path.join(h, '.warp'), path.join('xdg', 'warp-terminal')]],
    ['linux', {}, path.join(h, '.config', 'zed'), [path.join(h, '.warp'), path.join(h, '.config', 'warp-terminal')]],
  ])('%s with %j', (platform, vars, zed, warp) => {
    expect(zedConfigDir({ home: h, env: vars }, platform)).toBe(zed);
    expect(warpDirs({ home: h, env: vars }, platform)).toEqual(warp);
  });
});

// The settings file Zed writes on first start: comments and trailing commas.
const ZED_FIRST = [
  '// Zed settings',
  '//',
  '// For information on how to configure Zed, see the Zed',
  '// documentation: https://zed.dev/docs/configuring-zed',
  '//',
  "// To see all of Zed's default settings without changing your",
  '// custom settings, run `zed: open default settings` from the',
  '// command palette (cmd-shift-p / ctrl-shift-p)',
  '{',
  '  "ui_font_size": 16,',
  '  "buffer_font_size": 15,',
  '  "theme": {',
  '    "mode": "system",',
  '    "light": "One Light",',
  '    "dark": "One Dark",',
  '  },',
  '}',
  '',
].join('\n');

describe('Zed settings with comments', () => {
  const file = (): string => fileOf('zed');
  const entry = (indent: string, eol: string): string =>
    `"hippo": ${JSON.stringify(SERVER, null, indent).replace(/\n/g, eol + indent.repeat(2))}`;
  const withServer = (text: string): JsonObject => {
    // SAFETY: every text this is called on is a settings object.
    const settings = parseJsonc(text) as JsonObject;
    // SAFETY: and its server table, when there, is an object.
    const table = (settings.context_servers ?? {}) as JsonObject;
    return { ...settings, context_servers: { ...table, hippo: SERVER } };
  };

  function roundTrip(text: string): string {
    write(file(), text);
    expect(install('zed').status).toBe('added');
    const installed = read(file());
    expect(parseJsonc(installed)).toEqual(withServer(text));
    expect([install('zed').status, read(file())]).toEqual(['present', installed]);
    expect(uninstall('zed').status).toBe('removed');
    expect(read(file())).toBe(text);
    return installed;
  }

  it('adds one table to the first settings text and takes it out byte for byte', () => {
    const table = `\n  "context_servers": {\n    ${entry('  ', '\n')}\n  },`;
    expect(roundTrip(ZED_FIRST)).toBe(ZED_FIRST.replace('\n{', `\n{${table}`));
  });

  it.each([
    ['CRLF', ZED_FIRST.replace(/\n/g, '\r\n')],
    ['a BOM', BOM + ZED_FIRST],
    ['tabs', ZED_FIRST.replace(/  /g, '\t')],
    ['comment marks and a URL inside strings', '{\n  "a": "//", "b": "/* x */", "u": "https://e.com/x",\n}\n'],
    ['braces and commas inside strings', '// c\n{ "a": "a{2,}", "b": "[\\",]\\"]" }\n'],
    ['numbers and one-line lists, no comments', '{\n  "n": 1.0,\n  "l": [1, 2, 3]\n}\n'],
    ['comments with a brace and "hippo"', '{\n  // { "hippo": 1\n  /* "context_servers": { */\n  "a": 1\n}\n'],
    ['a nested context_servers', '{\n  "a": { "context_servers": { "x": {} } }\n}\n'],
    ['an escaped key', '{\n  "context\\u005fservers": {\n    "x": { "url": "u" }\n  }\n}\n'],
    ['other servers', '{\n  "context_servers": { // mine\n    "x": { "url": "u" },\n  },\n}\n'],
    ['a table that holds only a comment', '{\n  "context_servers": {\n    // none yet\n  }\n}\n'],
    ['a root that holds only a comment', '{\n  // nothing yet\n}\n'],
    ['a one-line table with only a comment', '{ "context_servers": {/* c */} }'],
  ])('installs and uninstalls without changing another byte: %s', (_label, text) => {
    const installed = roundTrip(text);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    // SAFETY: every row is a settings object.
    const had = 'context_servers' in (parseJsonc(text) as JsonObject);
    const one = '"hippo": \\{[^}]*\\}';
    const whole = `"context_servers": \\{\\s*${one}\\s*\\}`;
    const added = new RegExp(`${eol}[ \\t]*${had ? one : whole},?`);
    expect(installed.replace(added, '')).toBe(text);
  });

  it('takes the comma before an entry that was moved to the end', () => {
    const moved = `// c\n{\n  "context_servers": {\n    "x": {},\n    "hippo": ${JSON.stringify(SERVER)}\n  }\n}\n`;
    write(file(), moved);
    expect(uninstall('zed').status).toBe('removed');
    expect(read(file())).toBe('// c\n{\n  "context_servers": {\n    "x": {}\n  }\n}\n');
  });

  it('writes nothing when the edit would pull another member into a comment', () => {
    const line = `"hippo": ${JSON.stringify(SERVER)}, "x": {}`;
    const text = `{\n  "context_servers": {\n    // note\n    ${line}\n  }\n}\n`;
    write(file(), text);
    expect([uninstall('zed').status, read(file())]).toEqual(['unreadable', text]);
  });

  it.each([
    ['user-owned', { command: 'x', args: [] }, 'user-owned'],
    ['kept', { command: 'hippo', args: ['mcp'], env: {} }, 'kept'],
    ['npx', { command: 'npx', args: ['hippo-memory', 'mcp'] }, { maybeHippo: 'hippo', tableKey: 'context_servers' }],
  ])('leaves a %s entry in a file with comments', (_label, server, status) => {
    const text = `// c\n{ "context_servers": { "hippo": ${JSON.stringify(server)}, }, }\n`;
    write(file(), text);
    expect([install('zed').status, uninstall('zed').status, read(file())]).toEqual([status, status, text]);
  });

  it.each([
    ['a table that is a list', '// c\n{ "context_servers": [] }\n'],
    ['broken text', '// c\n{ "a": \n'],
    ['an open block comment', '{} /* c\n'],
    ['only a comment', '// c\n'],
  ])('never writes %s', (_label, text) => {
    write(file(), text);
    const added = install('zed');
    expect([added.status, uninstall('zed').status, read(file())]).toEqual(['unreadable', 'unreadable', text]);
    expect(mcpInstallLines(added.file, added.status, rowNamed('zed'), 'hint')[0]).toContain(
      `${added.file} is not a JSON object hippo can change, so it was left unchanged`,
    );
  });

  it('gives any commented settings back after install and uninstall', async () => {
    const member = pick(['"theme": "One // Dark"', '"n": 1.0', '"l": [1, "}", {}]', '"o": { "context_servers": 2 }']);
    const table = pick([
      '',
      '"context_servers": { "x": { "url": "a{2,}" } }',
      '"context_servers": {\n// c\n}',
      '"context_servers": {}',
      '"context_servers": {\n  }',
    ]);
    const note = pick(['// { "hippo"', '/* } , */', '//', '/* two\nlines */']);
    const gen = both(both(arr(member, 0, 3), table), both(arr(both(int(0, 12), note), 0, 5), pick([',', ''])));
    await forAll(7, 200, gen, ([[members, servers], [notes, trailing]]) => {
      const all = [...new Set(members), ...(servers === '' ? [] : [servers])];
      const lines = `{\n  ${all.join(',\n  ')}${all.length > 0 ? trailing : ''}\n}`.split('\n');
      for (const [where, text] of notes) lines.splice(where % (lines.length + 1), 0, text);
      const text = `${lines.join('\n')}\n`;
      const installed = insertServer(text, 'context_servers', 'hippo', SERVER);
      expect(parseJsonc(installed)).toEqual(withServer(text));
      expect(removeServer(installed, 'context_servers', 'hippo')).toBe(text);
    });
  });

  it('writes a new file as plain JSON', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    expect(install('zed').status).toBe('added');
    expect(readJson(file())).toEqual({ context_servers: { hippo: SERVER } });
    expect(file().startsWith(homes.home)).toBe(true);
  });
});

const TABLE_KEYS = [
  ['zed', 'context_servers'],
  ['cline', 'mcpServers'],
  ['warp', 'mcpServers'],
] as const;

describe.each(TABLE_KEYS)('%s settings without comments', (tool, key) => {
  it.each([
    ['a one-line file', `{"${key}":{"x":{"command":"x"}},"n":1}`],
    ['one-line lists', `{\n  "${key}": {\n    "x": { "command": "x", "args": ["a", "b"] }\n  }\n}\n`],
    ['CRLF line ends', `{\r\n  "n": [1, 2],\r\n  "${key}": { "x": {} }\r\n}\r\n`],
    ['an empty server table', `{\n  "${key}": {}\n}\n`],
    ['a one-line empty table', `{"${key}":{}}`],
    ['an empty table over two lines', `{\n  "${key}": {\n  }\n}\n`],
    ['an empty object', '{}'],
    ['an empty object and a line end', '{}\n'],
    ['tabs, a BOM, no table and no last line end', `${BOM}{\n\t"n": 1.0\n}`],
  ])('come back byte for byte after install and uninstall: %s', (_label, text) => {
    write(fileOf(tool), text);
    expect(install(tool).status).toBe('added');
    const installed = read(fileOf(tool));
    expect(parseJsonc(installed)).toHaveProperty([key, 'hippo'], SERVER);
    expect([install(tool).status, read(fileOf(tool))]).toEqual(['present', installed]);
    expect(uninstall(tool).status).toBe('removed');
    expect(read(fileOf(tool))).toBe(text);
  });

  // An empty table stays only when hippo's own entry sits against its brace.
  it('drops a one-line table that held only the entry before hippo saw the file', () => {
    write(fileOf(tool), JSON.stringify({ n: 1, [key]: { hippo: SERVER } }));
    expect(uninstall(tool).status).toBe('removed');
    expect(readJson(fileOf(tool))).toEqual({ n: 1 });
  });

  it.each([
    ['broken JSON', `{"${key}": `, false],
    ['a server table that is a list', `{"${key}": []}`, false],
    ['a read-only file', `{"${key}": {}}\n`, true],
  ])('leaves %s as it is, names the file and prints the lines to paste', (_label, text, readOnly) => {
    write(fileOf(tool), text);
    if (readOnly) {
      // Windows asks only for a file with the read-only mark. Root may write one, so the refusal comes from the call.
      fs.chmodSync(fileOf(tool), 0o444);
      vi.spyOn(fs, 'accessSync').mockImplementation(() => {
        throw Object.assign(new Error('EACCES: read only'), { code: 'EACCES', errno: -13, syscall: 'access' });
      });
      syncBuiltinESMExports();
    }
    const added = install(tool);
    const said = mcpInstallLines(added.file, added.status, rowNamed(tool), 'hint').join('\n');
    expect(read(fileOf(tool))).toBe(text);
    expect(said).toContain(`${added.file} `);
    expect(said).toContain(`add this under "${key}" by hand: "hippo": ${JSON.stringify(SERVER)}`);
    expect(uninstall(tool).status).not.toBe('removed');
    expect(read(fileOf(tool))).toBe(text);
  });
});
