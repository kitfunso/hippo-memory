import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCodexWrapperInstalled,
  installCodexWrapper,
  installedRealCodexPath,
  repairCodexWrapperIfInstalled,
  resolveCodexWrapperPaths,
  uninstallCodexWrapper,
} from '../../src/surface/hooks-install/codex-wrapper.js';
import { codexLauncherWrapperText } from '../../src/surface/hooks-install/rules/codex-wrapper.js';
import { HIPPO_CODEX_WRAPPER_MARKER } from '../../src/surface/hooks-install/rules/shared.js';

const HIPPO_JS = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');
const childPath = process.env.PATH ?? '';
const win = process.platform === 'win32';
// cmd and PowerShell shims exist only on Windows; the sh form runs on both (Git's sh on Windows).
const FORMS = win ? ['codex.cmd', 'codex.ps1', 'codex'] : ['codex'];

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-codex-upgrade-test-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('PATH', '');
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

// A real launcher that prints its first argument and exits 7.
function fakeCodex(name: string, folder = 'real bin'): string {
  const file = path.join(home, folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = name.endsWith('.cmd')
    ? '@echo off\r\necho real codex %1\r\nexit /b 7\r\n'
    : name.endsWith('.ps1')
      ? 'Write-Output "real codex $($args[0])"\nexit 7\n'
      : '#!/bin/sh\necho "real codex $1"\nexit 7\n';
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// An installed hippo of one version, as a version manager lays it out.
function hippoInstall(version: string): string {
  const root = path.join(home, 'installs', version, 'node_modules', 'hippo-memory');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'hippo-memory', version }));
  fs.writeFileSync(path.join(root, 'bin', 'hippo.js'), '');
  return path.join(root, 'bin', 'hippo.js');
}

// Makes the wrapper text name `cli` where it named `from`.
function repoint(launcher: string, cli: string, from = HIPPO_JS): void {
  const escaped = (value: string): string => value.replaceAll('\\', '\\\\');
  const text = fs.readFileSync(launcher, 'utf8');
  fs.writeFileSync(launcher, text.replaceAll(escaped(from), escaped(cli)).replaceAll(from, cli));
}

// Leaves the wrapper and its record as the install at `cli` would have written them.
function pin(launcher: string, cli: string): void {
  repoint(launcher, cli);
  const { metadataPath } = resolveCodexWrapperPaths();
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  fs.writeFileSync(metadataPath, JSON.stringify({ ...metadata, hippoCliPath: cli, installedAt: 'before' }));
}

function installedPinnedTo(cli: string, name = 'codex', folder?: string): string {
  const launcher = fakeCodex(name, folder);
  installCodexWrapper(launcher);
  pin(launcher, cli);
  return launcher;
}

function expectRepointed(launcher: string): void {
  const text = fs.readFileSync(launcher, 'utf8').replaceAll('\\\\', '\\');
  expect(text).toContain(HIPPO_JS);
  const metadata = JSON.parse(fs.readFileSync(resolveCodexWrapperPaths().metadataPath, 'utf8'));
  expect(metadata.hippoCliPath).toBe(HIPPO_JS);
  expect(metadata.installedAt).not.toBe('before');
}

function run(launcher: string): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PATH: childPath };
  // Closed stdin and a limit: a misread batch file can start a bare node that waits for input.
  const options = { env, encoding: 'utf8', input: '', timeout: 60_000 } as const;
  if (launcher.endsWith('.cmd')) {
    return spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" hi"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  if (launcher.endsWith('.ps1')) {
    return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, 'hi'], options);
  }
  return spawnSync('sh', [launcher, 'hi'], options);
}

describe('Codex wrapper after a hippo upgrade', () => {
  it.each(FORMS)('%s still starts the real codex and says how to repair', (name) => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'), name);

    const result = run(launcher);

    expect(result.stdout.trim()).toBe('real codex hi');
    expect(result.status).toBe(7);
    expect(result.stderr.trim().split(/\r?\n/)).toEqual([expect.stringContaining('hippo hook install codex')]);
    expect(result.stderr).toContain('If you removed hippo, delete this wrapper');
  });

  it('hook install rewrites a wrapper whose target is gone', () => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'));

    installCodexWrapper();

    expectRepointed(launcher);
  });

  it('hook install rewrites a wrapper that runs another version', () => {
    const launcher = installedPinnedTo(hippoInstall('999.0.0'));

    installCodexWrapper();

    expectRepointed(launcher);
  });

  it('repair rewrites a wrapper whose target is gone', () => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'));

    expect(repairCodexWrapperIfInstalled(hippoInstall('3.0.0')).status).toBe('already-installed');

    expectRepointed(launcher);
  });

  it('setup rewrites a wrapper whose target is gone', () => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'), FORMS[0]);
    fs.mkdirSync(path.join(home, '.codex'));
    for (const name of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'HERMES_HOME']) vi.stubEnv(name, undefined);
    vi.stubEnv('HIPPO_HOME', path.join(home, '.hippo'));
    // A checkout is never a repair target, so setup runs through a link that looks like an installed copy.
    const installed = path.join(home, 'npm', 'node_modules', 'hippo-memory');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.symlinkSync(path.dirname(path.dirname(HIPPO_JS)), installed, 'junction');
    const cli = path.join(installed, 'bin', 'hippo.js');

    const args = ['--preserve-symlinks', '--preserve-symlinks-main', cli, 'setup', '--no-schedule', '--no-learn'];
    const result = spawnSync(process.execPath, args, {
      cwd: home,
      env: process.env,
      encoding: 'utf8',
      timeout: 60_000,
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(launcher, 'utf8').replaceAll('\\\\', '\\')).toContain(cli);
  });

  it.each(['2.0.0', '999.0.0'])('repair and setup leave the wrapper of a present %s install alone', (version) => {
    const launcher = installedPinnedTo(hippoInstall(version));
    const before = fs.readFileSync(launcher, 'utf8');

    expect(repairCodexWrapperIfInstalled(hippoInstall('3.0.0')).status).toBe('other-install');
    expect(ensureCodexWrapperInstalled().status).toBe('already-installed');

    expect(fs.readFileSync(launcher, 'utf8')).toBe(before);
  });

  it('hook install records the target again when an earlier write of the record failed', () => {
    const launcher = fakeCodex('codex');
    installCodexWrapper(launcher);
    const { metadataPath } = resolveCodexWrapperPaths();
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    fs.writeFileSync(metadataPath, JSON.stringify({ ...metadata, hippoCliPath: 'old', installedAt: 'before' }));

    installCodexWrapper();

    expectRepointed(launcher);
  });
});

// An open command prompt: a wrapper that ends the caller's batch context closes it, and the second line never runs.
describe.skipIf(!win)('codex.cmd typed at a command prompt', () => {
  function typed(launcher: string): string {
    const input = `"${launcher}" hi\r\necho after=%errorlevel%\r\nexit 0\r\n`;
    const env = { ...process.env, PATH: childPath };
    return spawnSync('cmd.exe', ['/d', '/q'], { env, encoding: 'utf8', input, timeout: 60_000 }).stdout;
  }

  // A wrapper for a stand-in hippo CLI, written beside no real launcher.
  function wrapperFor(script: string): string {
    const launcher = path.join(home, 'codex.cmd');
    const cli = path.join(home, 'cli.js');
    fs.writeFileSync(cli, script);
    const backupPath = path.join(home, 'codex.hippo-real.cmd');
    fs.writeFileSync(
      launcher,
      codexLauncherWrapperText({ commandPath: launcher, backupPath, nodePath: process.execPath, hippoCliPath: cli }),
    );
    return launcher;
  }

  it('reports the exit code of Codex when hippo is present', () => {
    expect(typed(wrapperFor('process.exit(7);'))).toContain('after=7');
  });

  it.each(['real bin', '100% bin'])('stays open when hippo is gone, with Codex in %s', (folder) => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'), 'codex.cmd', folder);

    const out = typed(launcher);

    expect(out).toContain('real codex hi');
    expect(out).toContain('after=7');
  });

  it('starts Codex for a quoted bare name when hippo is gone', () => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'), 'codex.cmd');

    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', '""codex" hi"'], {
      cwd: home,
      env: { ...process.env, PATH: `${path.dirname(launcher)};${childPath}` },
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 60_000,
    });

    expect(result.stdout.trim()).toBe('real codex hi');
    expect(result.status).toBe(7);
  });

  it('starts an exe Codex once when hippo is gone', () => {
    const real = path.join(home, 'real bin', 'codex.exe');
    const fake = path.join(home, 'fake.js');
    const starts = path.join(home, 'starts.log');
    fs.mkdirSync(path.dirname(real));
    fs.copyFileSync(process.execPath, real);
    // A copy of node stands in for codex.exe; a third start kills its cmd.exe, so a loop cannot run away.
    fs.writeFileSync(
      fake,
      [
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(starts)}, 'start\\n');`,
        `if (fs.readFileSync(${JSON.stringify(starts)}, 'utf8').length > 12) process.kill(process.ppid);`,
        'process.exit(7);',
      ].join('\n'),
    );
    const { commandPath } = installCodexWrapper(real);
    pin(commandPath, path.join(home, 'gone', 'bin', 'hippo.js'));

    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${commandPath}" hi"`], {
      env: { ...process.env, PATH: childPath, NODE_OPTIONS: `--require "${fake.replaceAll('\\', '/')}"` },
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 30_000,
    });

    expect(fs.readFileSync(starts, 'utf8')).toBe('start\n');
    expect(result.status).toBe(7);
  });

  it('passes an argument with an odd quote and adds no words', () => {
    const launcher = wrapperFor('console.log(JSON.stringify(process.argv.slice(2)));');

    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" "a 19\\" screen""`], {
      env: { ...process.env, PATH: childPath },
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 60_000,
    });

    expect(JSON.parse(result.stdout)).toEqual(['codex-run', '--', 'a 19" screen']);
  });
});

// cmd.exe reads a batch file again at its old byte offset after each command, so a rewrite must not start Codex twice.
describe.skipIf(!win)('codex.cmd replaced while Codex runs', () => {
  it.each(['the wrapper of an earlier release', 'a wrapper with a longer target'])('%s starts Codex once', (from) => {
    const launcher = path.join(home, 'codex.cmd');
    const next = path.join(home, 'next.cmd');
    const starts = path.join(home, 'starts.log');
    // Stands in for codex-run: a hook of the session renames the new wrapper over the running one.
    const body = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(starts)}, 'start\\n');`,
      `if (fs.existsSync(${JSON.stringify(next)})) fs.renameSync(${JSON.stringify(next)}, ${JSON.stringify(launcher)});`,
      'process.exit(7);',
    ].join('\n');
    const [short, long] = ['a.js', 'a-much-longer-folder-name.js'].map((name) => path.join(home, name));
    fs.writeFileSync(short!, body);
    fs.writeFileSync(long!, body);
    const current = (hippoCliPath: string): string =>
      codexLauncherWrapperText({ commandPath: launcher, backupPath: short!, nodePath: process.execPath, hippoCliPath });
    const released = `@echo off\r\nREM hippo codex wrapper\r\n"${process.execPath}" "${long}" codex-run -- %*\r\n`;
    fs.writeFileSync(launcher, from.includes('release') ? released : current(long!));
    fs.writeFileSync(next, current(short!));

    const result = run(launcher);

    expect(fs.readFileSync(starts, 'utf8')).toBe('start\n');
    expect(result.status).toBe(7);
  });
});

// The launchers on PATH hold the wrapper of another hippo; this second home has no record of them.
describe('Codex wrapper of another hippo, seen from a second home', () => {
  let otherCli: string;
  let launchers: string[];
  let secondHome: string;
  let before: Record<string, Buffer>;

  const bytes = (): Record<string, Buffer> => {
    const folder = path.dirname(launchers[0]!);
    return Object.fromEntries(fs.readdirSync(folder).map((name) => [name, fs.readFileSync(path.join(folder, name))]));
  };
  const record = () => JSON.parse(fs.readFileSync(resolveCodexWrapperPaths().metadataPath, 'utf8'));

  beforeEach(() => {
    otherCli = hippoInstall('2.0.0');
    launchers = FORMS.map((name) => fakeCodex(name));
    vi.stubEnv('PATH', path.dirname(launchers[0]!));
    installCodexWrapper();
    for (const launcher of launchers) pin(launcher, otherCli);
    secondHome = path.join(home, 'second home');
    fs.mkdirSync(secondHome);
    vi.stubEnv('HOME', secondHome);
    vi.stubEnv('USERPROFILE', secondHome);
    before = bytes();
  });

  it('an install from a home with no record leaves every launcher of the other hippo byte for byte', () => {
    const result = installCodexWrapper();

    expect(bytes(), 'the launchers of the other hippo').toEqual(before);
    expect(result.sharedHippoCliPath).toBe(otherCli);
    expect(record()).toMatchObject({ hippoCliPath: otherCli, sharedLauncher: true, commandPath: launchers[0] });
    expect(installedRealCodexPath()).toBe(result.backupPath);
  });

  it('setup finds the launcher already wrapped by the other hippo and writes no launcher', () => {
    expect(ensureCodexWrapperInstalled()).toMatchObject({ status: 'already-installed', sharedHippoCliPath: otherCli });

    expect(bytes()).toEqual(before);
  });

  it('the same install a second time gives the same result and the same record', () => {
    installCodexWrapper();
    const first = record();

    expect(installCodexWrapper().sharedHippoCliPath).toBe(otherCli);
    expect(ensureCodexWrapperInstalled()).toMatchObject({ status: 'already-installed', sharedHippoCliPath: otherCli });

    expect(record()).toEqual(first);
    expect(bytes()).toEqual(before);
  });

  it('repair leaves the shared launcher, asked by another hippo or by the one that wrapped it', () => {
    installCodexWrapper();

    expect(repairCodexWrapperIfInstalled(hippoInstall('3.0.0')).status).toBe('other-install');
    expect(repairCodexWrapperIfInstalled(otherCli).status).toBe('already-installed');

    expect(record().sharedLauncher).toBe(true);
    expect(bytes()).toEqual(before);
  });

  it('the hippo that wrapped the launcher keeps the shared record when it runs in this home', () => {
    installCodexWrapper();
    for (const launcher of launchers) repoint(launcher, HIPPO_JS, otherCli);
    const named = bytes();

    installCodexWrapper();

    expect(record()).toMatchObject({ hippoCliPath: HIPPO_JS, sharedLauncher: true });
    expect(uninstallCodexWrapper()).toBe(true);
    expect(bytes()).toEqual(named);
  });

  it('takes the launcher over once the other hippo is gone from disk, and drops the field', () => {
    installCodexWrapper();
    fs.rmSync(path.join(home, 'installs', '2.0.0'), { recursive: true });

    expect(installCodexWrapper().sharedHippoCliPath).toBeUndefined();

    for (const launcher of launchers) expectRepointed(launcher);
    expect(record().sharedLauncher).toBeUndefined();
  });

  // The repair that a routine command runs, from a hippo of this home.
  it('repair takes the launcher over once the other hippo is gone from disk', () => {
    installCodexWrapper();
    fs.rmSync(path.join(home, 'installs', '2.0.0'), { recursive: true });

    repairCodexWrapperIfInstalled(hippoInstall('3.0.0'));

    for (const launcher of launchers) expectRepointed(launcher);
    expect(record().sharedLauncher).toBeUndefined();
  });

  it('repair follows the other hippo to its new folder and writes no launcher', () => {
    installCodexWrapper();
    const moved = hippoInstall('2.1.0');
    for (const launcher of launchers) repoint(launcher, moved, otherCli);
    const wrapped = bytes();
    fs.rmSync(path.join(home, 'installs', '2.0.0'), { recursive: true });

    repairCodexWrapperIfInstalled(hippoInstall('3.0.0'));

    expect(record()).toMatchObject({ hippoCliPath: moved, sharedLauncher: true });
    expect(bytes()).toEqual(wrapped);
  });

  it.each([
    ['still names the other hippo', () => otherCli],
    ['names a newer folder of that hippo', () => hippoInstall('2.1.0')],
    ['now names this same hippo, since its owner moved to it', () => HIPPO_JS],
  ])('uninstall drops this record and moves no launcher when the wrapper %s', (_, named) => {
    installCodexWrapper();
    const cli = named();
    for (const launcher of launchers) repoint(launcher, cli, otherCli);
    const wrapped = bytes();

    expect(uninstallCodexWrapper()).toBe(true);

    expect(bytes()).toEqual(wrapped);
    expect(fs.existsSync(resolveCodexWrapperPaths().metadataPath)).toBe(false);
  });

  it.each([
    ['names this same hippo', (launcher: string) => repoint(launcher, HIPPO_JS, otherCli)],
    ['names a hippo that is gone', (launcher: string) => repoint(launcher, path.join(home, 'gone.js'), otherCli)],
    ['names no hippo that can be read', (launcher: string) => fs.writeFileSync(launcher, HIPPO_CODEX_WRAPPER_MARKER)],
    [
      'carries no hippo marker',
      (launcher: string) => {
        const text = fs.readFileSync(launcher, 'utf8').replace(HIPPO_CODEX_WRAPPER_MARKER, 'my own script');
        fs.writeFileSync(launcher, text);
      },
    ],
  ])('an install with no record writes the launcher itself when the wrapper %s', (_, change) => {
    for (const launcher of launchers) change(launcher);

    expect(installCodexWrapper().sharedHippoCliPath).toBeUndefined();

    expect(record()).toMatchObject({ hippoCliPath: HIPPO_JS });
    expect(record().sharedLauncher).toBeUndefined();
    expect(fs.readFileSync(launchers[0]!, 'utf8').replaceAll('\\\\', '\\')).toContain(HIPPO_JS);
  });

  it('reports a missing Codex, not a shared launcher, when the real Codex of the other hippo is gone', () => {
    const backups = Object.keys(bytes()).filter((name) => name.includes('.hippo-real'));
    for (const name of backups) fs.rmSync(path.join(path.dirname(launchers[0]!), name));

    expect(() => installCodexWrapper()).toThrow('reinstall Codex');
  });

  // The real CLI in the second home, with no folder on PATH but the launchers'.
  function hippo(...args: string[]): { status: number | null; stdout: string } {
    for (const name of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, secondHome);
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'HERMES_HOME']) vi.stubEnv(name, undefined);
    vi.stubEnv('HIPPO_HOME', path.join(secondHome, '.hippo'));
    const options = { cwd: secondHome, env: process.env, encoding: 'utf8', timeout: 60_000 } as const;
    return spawnSync(process.execPath, [HIPPO_JS, ...args], options);
  }

  it('hook install codex says in one line that it left the launcher', () => {
    const result = hippo('hook', 'install', 'codex');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `Left the Codex launcher at ${launchers[0]} as it is: the hippo at ${otherCli} wrapped it. ` +
        'Codex starts through that one here too.\n',
    );
    expect(result.stdout).not.toContain('Wrapped detected Codex launcher');
    expect(bytes()).toEqual(before);
  });

  it('setup says that the launcher is already wrapped, and by which hippo', () => {
    fs.mkdirSync(path.join(secondHome, '.codex'));

    const result = hippo('setup', '--no-schedule', '--no-learn');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `already wrapped -> ${launchers[0]} (left as it is: the hippo at ${otherCli} wrapped it, ` +
        'and Codex starts through that one here too)',
    );
    expect(bytes()).toEqual(before);
  });
});
