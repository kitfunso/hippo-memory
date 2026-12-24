import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCodexWrapperInstalled,
  installCodexWrapper,
  repairCodexWrapperIfInstalled,
  resolveCodexWrapperPaths,
} from '../../src/surface/hooks-install/codex-wrapper.js';
import { codexLauncherWrapperText } from '../../src/surface/hooks-install/rules/codex-wrapper.js';
import { handleSetup } from '../../src/surface/cli/setup.js';
import type { CommandContext } from '../../src/surface/cli/flag-values.js';
import type * as PackageRoot from '../../src/host/package-root.js';

// A checkout is never a repair target, so the setup test names an installed copy as the running one.
const running = vi.hoisted((): { root?: string } => ({}));
vi.mock('../../src/host/package-root.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PackageRoot>();
  return { packageRoot: () => running.root ?? actual.packageRoot() };
});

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

afterEach(() => {
  running.root = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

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

// Leaves the wrapper and its record as the install at `cli` would have written them.
function pin(launcher: string, cli: string): void {
  const escaped = (value: string): string => value.replaceAll('\\', '\\\\');
  const text = fs.readFileSync(launcher, 'utf8');
  fs.writeFileSync(launcher, text.replaceAll(escaped(HIPPO_JS), escaped(cli)).replaceAll(HIPPO_JS, cli));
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

  it('setup rewrites a wrapper whose target is gone', async () => {
    const launcher = installedPinnedTo(path.join(home, 'gone', 'bin', 'hippo.js'), FORMS[0]);
    fs.mkdirSync(path.join(home, '.codex'));
    for (const name of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'HERMES_HOME']) vi.stubEnv(name, undefined);
    vi.stubEnv('HIPPO_HOME', path.join(home, '.hippo'));
    const cli = hippoInstall('3.0.0');
    running.root = path.dirname(path.dirname(cli));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleSetup({
      tenantId: 'default',
      flags: { 'no-schedule': true, 'no-learn': true },
    } as unknown as CommandContext);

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
