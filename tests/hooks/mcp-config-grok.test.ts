import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { grokStatus, planGrokInstall } from '../../src/surface/hooks-install/rules/grok-build.js';
import { mcpInstallLines } from '../../src/surface/cli/mcp-config-report.js';
import {
  BOM,
  CMD,
  expectMaybeHippo,
  fileOf,
  install,
  MAYBE_HIPPO_NPX,
  read,
  rowNamed,
  TABLE,
  tableWith,
  uninstall,
  useMcpHome,
  write,
} from '../_helpers/mcp-config-world.js';

useMcpHome();

describe('grok-build TOML', () => {
  const file = (): string => fileOf('grok-build');
  const seeded = (text: string): void => write(file(), text);

  it.each([
    ['missing', null, TABLE],
    ['empty', '', TABLE],
    ['no trailing newline', 'model = "x"', `model = "x"\n\n${TABLE}`],
    ['CRLF', 'model = "x"\r\n', `model = "x"\r\n\r\n${tableWith('\r\n')}`],
    ['BOM', `${BOM}model = "x"\n`, `${BOM}model = "x"\n\n${TABLE}`],
    ['BOM-only', BOM, `${BOM}${TABLE}`],
  ])('appends cleanly to a %s file', (_label, initial, expected) => {
    if (initial !== null) seeded(initial);
    expect(install('grok-build')).toEqual({ name: 'grok-build', file: file(), status: 'added' });
    expect([read(file()), install('grok-build').status]).toEqual([expected, 'present']);
    if (initial?.startsWith(BOM)) {
      expect(fs.readFileSync(file()).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    }
  });

  it.each([
    ['LF', '\n', ''],
    ['CRLF', '\r\n', ''],
    ['BOM', '\n', BOM],
  ])('install then uninstall gives the original bytes: %s', (_label, eol, bom) => {
    const original = `${bom}model = "x"${eol}${eol}[other]${eol}a = 1${eol}`;
    seeded(original);
    expect(install('grok-build').status).toBe('added');
    expect(read(file())).toBe(`${original}${eol}${tableWith(eol)}`);
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe(original);
  });

  it('install then uninstall gives the original plus one newline when it had no final newline', () => {
    seeded('model = "x"');
    install('grok-build');
    uninstall('grok-build');
    expect(read(file())).toBe('model = "x"\n');
  });

  it('install then uninstall gives back an empty file and a BOM-only file', () => {
    for (const original of ['', BOM]) {
      seeded(original);
      install('grok-build');
      uninstall('grok-build');
      expect(read(file())).toBe(original);
    }
  });

  it('removes the table from the middle of a file and keeps the blank line after it', () => {
    seeded(`a = 1\n\n${TABLE}\n[other]\nb = 2\n`);
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe('a = 1\n\n[other]\nb = 2\n');
  });

  it('present: keeps a comment that sits inside a CRLF table when it removes it', () => {
    const text = '[mcp_servers.hippo]\r\n# mine\r\ncommand = "hippo"\r\nargs = ["mcp"]\r\n';
    expect(grokStatus(text)).toBe('present');
    seeded(text);
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe('# mine\r\n');
  });

  it('reports absent on uninstall for a missing file and a file with no table', () => {
    expect(uninstall('grok-build').status).toBe('absent');
    expect(fs.existsSync(file())).toBe(false);
    seeded('a = 1\n');
    expect(uninstall('grok-build').status).toBe('absent');
    expect(read(file())).toBe('a = 1\n');
  });

  const PRESENT: [string, string][] = [
    ['the plain table', TABLE],
    ['hippo.cmd', '[mcp_servers.hippo]\ncommand = "hippo.cmd"\nargs = ["mcp"]\n'],
    ['indented key lines and trailing spaces', '[mcp_servers.hippo]  \n\tcommand = "hippo"\n  args = ["mcp"]  \n'],
    ['a BOM first line', `${BOM}${TABLE}`],
    ['comments and blank lines in the body', '[mcp_servers.hippo]\n# note\ncommand = "hippo"\n\nargs = ["mcp"]\n'],
    ['CRLF line endings', tableWith('\r\n')],
    ['no final newline', TABLE.trimEnd()],
    ['another table after it', `${TABLE}\n[other]\na = 1\n`],
    ['other servers around it', `[mcp_servers.a]\ncommand = "x"\n\n${TABLE}\n[mcp_servers.b]\ncommand = "y"\n`],
  ];

  it.each(PRESENT)('present: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('present');
    seeded(text);
    expect(install('grok-build').status).toBe('present');
    expect(read(file())).toBe(text);
    expect(uninstall('grok-build').status).toBe('removed');
    expect(grokStatus(read(file()))).toBe('absent');
  });

  const STRING_HOLDS_TABLE: [string, string][] = [
    ['a multiline basic string', '"""'],
    ['a multiline literal string', "'''"],
  ];

  it.each(STRING_HOLDS_TABLE)('absent: %s holds a hippo table and ends on a [x] line', (_label, quote) => {
    const text = `note = ${quote}\n${TABLE}[x]${quote}\nmodel = "x"\n`;
    expect(grokStatus(text)).toBe('absent');
    seeded(text);
    expect(uninstall('grok-build').status).toBe('absent');
    expect(read(file())).toBe(text);
    expect(install('grok-build').status).toBe('added');
    expect(read(file())).toBe(`${text}\n${TABLE}`);
    expect(grokStatus(read(file()))).toBe('present');
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe(text);
  });

  it.each(STRING_HOLDS_TABLE)('kept, not present: a hippo table whose body holds %s', (_label, quote) => {
    const text = `${TABLE}note = ${quote}\nmore\n${quote}\n`;
    expect(grokStatus(text)).toBe('kept');
    seeded(text);
    expect(uninstall('grok-build').status).toBe('kept');
    expect(read(file())).toBe(text);
  });

  const UNREADABLE: [string, string][] = [
    ['a """ string open at the end of the file', `model = "x"\nnote = """\n${TABLE}`],
    ['a "\\q" key', '"\\q" = 1\n'],
    ['an inline mcp_servers table, which a [mcp_servers.hippo] header cannot extend', 'mcp_servers = { a = {} }\n'],
    ['an mcp_servers array of tables', '[[mcp_servers]]\nname = "x"\n'],
    ['a root inline mcp_servers table with another server', 'mcp_servers = { other = { command = "x" } }\n'],
  ];

  it.each(UNREADABLE)('unreadable: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('unreadable');
    expect(planGrokInstall(text, CMD)).toBe(text);
    seeded(text);
    const result = install('grok-build');
    expect(result.status).toBe('unreadable');
    const lines = mcpInstallLines(result.file, result.status, rowNamed('grok-build'), 'snippet');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('if it has no hippo server, add a "hippo" server under mcp_servers by hand');
    expect(lines[0]).not.toContain('[mcp_servers.hippo]');
    expect(uninstall('grok-build').status).toBe('unreadable');
    expect(read(file())).toBe(text);
  });

  const USER_OWNED: [string, string][] = [
    ['keys inside a multiline string', '[mcp_servers.hippo]\nnote = """\ncommand = "hippo"\nargs = ["mcp"]\n"""\n'],
    ['another command', '[mcp_servers.hippo]\ncommand = "npx"\nargs = ["mcp"]\n'],
    ['other args', '[mcp_servers.hippo]\ncommand = "hippo"\nargs = ["mcp", "--x"]\n'],
    ['a missing args line', '[mcp_servers.hippo]\ncommand = "hippo"\n'],
    [
      'another command and a sub-table',
      '[mcp_servers.hippo]\ncommand = "other"\nargs = ["mcp"]\n\n[mcp_servers.hippo.env]\nA = "b"\n',
    ],
    ['an escaped hippo key with another command', '[mcp_servers."\\u0068ippo"]\ncommand = "other"\nargs = ["mcp"]\n'],
    ['an escaped dotted key', 'mcp_servers."\\u0068ippo".command = "x"\n'],
    ['a sub-table alone', '[mcp_servers.hippo.env]\nA = "b"\n'],
    ['an array of tables', '[[mcp_servers.hippo]]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['two tables', `${TABLE}\n${TABLE}`],
    ['a root dotted key', 'mcp_servers.hippo.command = "hippo"\n'],
    ['a root dotted key with another command', 'mcp_servers.hippo.command = "other"\n'],
    ['a root dotted key before a table', 'mcp_servers.hippo = { command = "x" }\n\n[other]\na = 1\n'],
    ['a quoted root dotted key', '"mcp_servers"."hippo".command = "x"\n'],
    ['a root dotted key beside our table', `mcp_servers.hippo.command = "x"\n\n${TABLE}`],
    ['a dotted hippo key under [mcp_servers]', '[mcp_servers]\nhippo.command = "x"\n'],
    ['a quoted hippo key under [mcp_servers]', '[mcp_servers]\n"hippo" = { command = "x" }\n'],
    ['hippo under an indented [mcp_servers]', '  [mcp_servers]\n  hippo = { command = "x" }\n'],
  ];

  it.each(USER_OWNED)('user-owned: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('user-owned');
    seeded(text);
    expect(install('grok-build').status).toBe('user-owned');
    expect(uninstall('grok-build').status).toBe('user-owned');
    expect(read(file())).toBe(text);
  });

  const KEPT: [string, string][] = [
    ['hippo-memory with hippo and mcp', '[mcp_servers.hippo-memory]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['a quoted server name', '[mcp_servers."my memory"]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    [
      'a Windows path to hippo.cmd',
      '[mcp_servers.memory]\ncommand = "C:\\\\Users\\\\me\\\\hippo.cmd"\nargs = ["mcp"]\n',
    ],
    [
      'comments on the header and the key lines',
      '[mcp_servers.memory] # mine\ncommand = "hippo" # mine\nargs = ["mcp"] # mine\n',
    ],
    [
      'other servers around it',
      '[mcp_servers.a]\ncommand = "x"\n\n[mcp_servers.memory]\ncommand = "hippo"\nargs = ["mcp"]\n\n[mcp_servers.b]\ncommand = "y"\n',
    ],
    ['an added startup_timeout_sec', `${TABLE}startup_timeout_sec = 60\n`],
    ['an added env', `${TABLE}env = { A = "b" }\n`],
    ['a trailing comment on a key line', `[mcp_servers.hippo]\ncommand = "hippo" # mine\nargs = ["mcp"]\n`],
    ['a trailing comment on the header', `[mcp_servers.hippo] # mine\ncommand = "hippo"\nargs = ["mcp"]\n`],
    ['an indented header', '  [mcp_servers.hippo]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['a quoted table key', '["mcp_servers".hippo]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['a single-quoted dotted header', '[\'mcp_servers\'.\'hippo\']\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['spaces around the dot', '[ mcp_servers . hippo ]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['an escaped hippo key', '[mcp_servers."\\u0068ippo"]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['an escaped parent key', '["mcp_\\u0073ervers".hippo]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ["hippo's own lines and a sub-table", `${TABLE}\n[mcp_servers.hippo.env]\nA = "b"\n`],
    ['hippo under [mcp_servers]', '[mcp_servers]\nhippo = { command = "hippo", args = ["mcp"] }\n'],
    ['hippo in a root inline table', 'mcp_servers = { hippo = { command = "hippo", args = ["mcp"] } }\n'],
    ['another server in an inline table', '[mcp_servers]\nmem = { command = "hippo", args = ["mcp"] }\n'],
    ['single-quoted args', `[mcp_servers.memory]\ncommand = "hippo"\nargs = ['mcp']\n`],
  ];

  it.each(KEPT)('kept: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('kept');
    seeded(text);
    expect(install('grok-build').status).toBe('kept');
    expect(uninstall('grok-build').status).toBe('kept');
    expect(read(file())).toBe(text);
  });

  const MAYBE_HIPPO: [string, string, string][] = [
    ...MAYBE_HIPPO_NPX.map(([label, server]): [string, string, string] => [
      label,
      'memory',
      `[mcp_servers.memory]\ncommand = "npx"\nargs = ${JSON.stringify(server.args)}\n`,
    ]),
    [
      'the hippo table with npx',
      'hippo',
      '[mcp_servers.hippo]\ncommand = "npx"\nargs = ["-y", "hippo-memory", "mcp"]\n',
    ],
    [
      'a multi-line npx args array',
      'mem',
      '[mcp_servers.mem]\ncommand = "npx"\nargs = [\n  "-y",\n  "hippo-memory",\n  "mcp",\n]\n',
    ],
  ];

  it.each(MAYBE_HIPPO)('maybeHippo: %s', (_label, key, text) => {
    expect(grokStatus(text)).toEqual({ maybeHippo: key });
    expect(planGrokInstall(text, CMD)).toBe(text);
    expectMaybeHippo('grok-build', key, text);
  });

  it('prefers kept over maybeHippo when both exist', () => {
    const text =
      '[mcp_servers.a]\ncommand = "npx"\nargs = ["-y", "hippo-memory", "mcp"]\n\n[mcp_servers.b]\ncommand = "hippo"\nargs = ["mcp"]\n';
    expect(grokStatus(text)).toBe('kept');
    seeded(text);
    expect([install('grok-build').status, uninstall('grok-build').status, read(file())]).toEqual([
      'kept',
      'kept',
      text,
    ]);
  });

  const NOT_KEPT: [string, string][] = [
    ['hippo serve', '[mcp_servers.memory]\ncommand = "hippo"\nargs = ["serve"]\n'],
    ['hippo with mcp and more', '[mcp_servers.memory]\ncommand = "hippo"\nargs = ["mcp", "--x"]\n'],
    ['npx with another package', '[mcp_servers.memory]\ncommand = "npx"\nargs = ["-y", "other-memory", "mcp"]\n'],
    ['npx with playwright', '[mcp_servers.memory]\ncommand = "npx"\nargs = ["@playwright/mcp@latest"]\n'],
    ['a non-string args array', '[mcp_servers.memory]\ncommand = "hippo"\nargs = [1]\n'],
    ['no args line', '[mcp_servers.memory]\ncommand = "hippo"\n'],
    ['an array of server tables', '[[mcp_servers.memory]]\ncommand = "hippo"\nargs = ["mcp"]\n'],
    ['two command lines', '[mcp_servers.memory]\ncommand = "hippo"\ncommand = "hippo"\nargs = ["mcp"]\n'],
    [
      'the keys in another table',
      '[mcp_servers.memory]\ncommand = "x"\n\n[other]\ncommand = "hippo"\nargs = ["mcp"]\n',
    ],
  ];

  it.each(NOT_KEPT)('not kept: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('absent');
    seeded(text);
    expect(uninstall('grok-build').status).toBe('absent');
    expect(read(file())).toBe(text);
    expect(install('grok-build').status).toBe('added');
    expect(grokStatus(read(file()))).toBe('present');
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe(text);
  });

  const ABSENT: [string, string][] = [
    ['an empty file', ''],
    ['unrelated keys', 'a = 1\n'],
    ['another server', '[mcp_servers.other]\ncommand = "x"\n'],
    ['a table named hippo2', '[mcp_servers.hippo2]\ncommand = "x"\n'],
    ['a commented-out table', '# [mcp_servers.hippo]\n'],
    ['hippo keys in another table', '[other]\nhippo = 1\nmcp_servers.hippo.command = "x"\n'],
    ['a hippo table under another parent', '[profiles.mcp_servers.hippo]\ncommand = "x"\n'],
    ['an [mcp_servers] table without hippo', '[mcp_servers]\nother = { command = "x" }\n'],
    ['dotted keys for another server', 'mcp_servers.other.command = "x"\n'],
    ['a backslash in a comment', 'a = 1\n# C:\\x = y\n'],
    ['escapes in a multiline string', 'a = """\n[b\\u0068]\nc\\\\d = 1\n"""\n'],
    ['a backslash in a multiline literal string', "a = '''\n[b\\u0068]\nc\\d = 1\n'''\n"],
    ['a header with a Windows path in its comment', '[projects] # C:\\Users\ntheme = "dark"\n'],
    ['a literal key with a backslash', "[projects.'C:\\repo']\ntrusted = true\n"],
    [
      'Windows paths in values',
      "[mcp_servers.fs]\ncommand = \"C:\\\\tools\\\\fs.exe\"\nargs = [\n  'C:\\a', 'b=c',\n]\n",
    ],
    ['a nested array with [1, 2], lines', 'matrix = [\n  [1, 2],\n  [3, 4],\n]\n'],
    [
      'a multi-line string holding a hippo table and ending on a [x] line',
      'note = """\n[mcp_servers.hippo]\ncommand = "hippo"\n[x]"""\n',
    ],
  ];

  it.each(ABSENT)('absent: %s', (_label, text) => {
    expect(grokStatus(text)).toBe('absent');
    seeded(text);
    expect(uninstall('grok-build').status).toBe('absent');
    expect(read(file())).toBe(text);
    expect(install('grok-build').status).toBe('added');
    expect(grokStatus(read(file()))).toBe('present');
    expect(uninstall('grok-build').status).toBe('removed');
    expect(read(file())).toBe(text);
  });
});
