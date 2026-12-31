// The wrapper metadata is a file any process of the user can rewrite, so repair and uninstall must never move a file
// it names unless the installer could have written that name.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureCodexWrapperInstalled,
  isCodexWrapperInstalled,
  uninstallCodexWrapper,
} from '../../src/surface/hooks-install/codex-wrapper.js';
import { resolveCodexWrapperPaths } from '../../src/surface/hooks-install/codex-wrapper.js';
import { printMovedCodexExe } from '../../src/surface/cli/install-steps.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

const LAUNCHER = process.platform === 'win32' ? 'codex.cmd' : 'codex';
const BACKUP = process.platform === 'win32' ? 'codex.hippo-real.cmd' : 'codex.hippo-real';

let env: FakeHomeHandle;
let bin: string;

beforeEach(() => {
  env = withFakeHome('hippo-codex-metadata-');
  bin = path.join(env.home, 'real-bin');
  fs.mkdirSync(bin, { recursive: true });
  vi.stubEnv('PATH', bin);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  env.cleanup();
});

function writeMetadata(fields: Record<string, string>): string {
  const { metadataPath } = resolveCodexWrapperPaths();
  fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
  fs.writeFileSync(
    metadataPath,
    JSON.stringify({ installMode: 'same-path', logFile: 'x', installedAt: 'x', ...fields }),
  );
  return metadataPath;
}

/** Metadata that would have the old uninstall rename `victim` onto `target`. */
function hostileMetadata() {
  const victim = path.join(env.home, 'notes.txt');
  const target = path.join(env.home, 'elsewhere', 'moved.txt');
  fs.writeFileSync(victim, 'keep me here');
  fs.writeFileSync(path.join(bin, LAUNCHER), 'real codex\n');
  const metadataPath = writeMetadata({
    originalCodexPath: target,
    realCodexPath: victim,
    commandPath: path.join(env.home, 'nothing-here'),
    backupPath: victim,
  });
  return { victim, target, metadataPath };
}

describe('codex wrapper metadata hippo never wrote', () => {
  it('makes the repair a logged no-op that moves no file and keeps the record', () => {
    const { victim, target, metadataPath } = hostileMetadata();

    expect(ensureCodexWrapperInstalled().status).toBe('foreign-metadata');
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me here');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(path.join(bin, LAUNCHER), 'utf8')).toBe('real codex\n');
    expect(fs.existsSync(metadataPath)).toBe(true);
  });

  it('lets uninstall drop the record without moving the files it names', () => {
    const { victim, target, metadataPath } = hostileMetadata();

    uninstallCodexWrapper();

    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me here');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(metadataPath)).toBe(false);
  });

  it('refuses a launcher name the installer never records, even in the plan shape', () => {
    const original = path.join(bin, 'notes.txt');
    const backup = path.join(bin, 'notes.hippo-real.txt');
    fs.writeFileSync(backup, 'some other file');
    writeMetadata({ originalCodexPath: original, realCodexPath: backup, commandPath: original, backupPath: backup });

    expect(ensureCodexWrapperInstalled().status).toBe('foreign-metadata');
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('some other file');
  });
});

describe('a Codex update that put its launcher back over the wrapper', () => {
  function optInThenUpdate(): string {
    const launcher = path.join(bin, LAUNCHER);
    fs.writeFileSync(launcher, 'old codex\n');
    expect(ensureCodexWrapperInstalled().status).toBe('installed');
    fs.writeFileSync(launcher, 'updated codex\n');
    return launcher;
  }

  it('repairs around the updated launcher, never the stale backup', () => {
    const launcher = optInThenUpdate();

    expect(ensureCodexWrapperInstalled().status).toBe('installed');
    expect(fs.readFileSync(launcher, 'utf8')).toContain('codex-run');
    expect(fs.readFileSync(path.join(bin, BACKUP), 'utf8')).toBe('updated codex\n');
  });

  it('uninstall leaves the updated launcher in place', () => {
    const launcher = optInThenUpdate();

    uninstallCodexWrapper();

    expect(fs.readFileSync(launcher, 'utf8')).toBe('updated codex\n');
  });
});

describe('codex wrapper metadata of the wrong shape', () => {
  it('reads as no metadata, so it neither opts the user in nor reaches the repair', () => {
    const { metadataPath } = resolveCodexWrapperPaths();
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
    fs.writeFileSync(
      metadataPath,
      JSON.stringify({ originalCodexPath: 5, realCodexPath: ['x'], installMode: 'other' }),
    );

    expect(isCodexWrapperInstalled()).toBe(false);
  });

  it('reads a shared-launcher field that is not true as the wrong shape', () => {
    const paths = { originalCodexPath: 'x', realCodexPath: 'x', commandPath: 'x', backupPath: 'x' };
    writeMetadata({ ...paths, sharedLauncher: 'yes' });

    expect(isCodexWrapperInstalled()).toBe(false);
  });
});

// The launcher names are read once at import, so each case loads the module with the platform already Windows.
describe('the launchers npm writes for each Windows shell', () => {
  const NPM = {
    'codex.cmd': '@node "%~dp0codex.js" %*\r\n',
    'codex.ps1': '& node "$PSScriptRoot/codex.js" $args\n',
    codex: '#!/bin/sh\nexec node codex.js "$@"\n',
  };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  type Wrapper = typeof import('../../src/surface/hooks-install/codex-wrapper.js');
  let wrapper: Wrapper;

  const npmInstall = (version: string): void => {
    for (const [name, text] of Object.entries(NPM)) fs.writeFileSync(path.join(bin, name), text + version);
  };
  const inBin = (): Record<string, string> =>
    Object.fromEntries(fs.readdirSync(bin).map((name) => [name, fs.readFileSync(path.join(bin, name), 'utf8')]));

  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    vi.resetModules();
    wrapper = await import('../../src/surface/hooks-install/codex-wrapper.js');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
  });

  it('wraps all three, wraps them again after a Codex update, and uninstall puts all three back', () => {
    npmInstall('1');
    wrapper.installCodexWrapper();
    npmInstall('2');
    wrapper.ensureCodexWrapperInstalled();
    const wrapped = inBin();
    for (const name of Object.keys(NPM)) expect(wrapped[name], name).toContain('codex-run --');
    expect(wrapped['codex.ps1']).toContain('$input | & ');
    expect(wrapped['codex.hippo-real.ps1']).toBe(`${NPM['codex.ps1']}2`);
    expect(wrapper.uninstallCodexWrapper()).toBe(true);
    expect(inBin()).toEqual(Object.fromEntries(Object.entries(NPM).map(([name, text]) => [name, `${text}2`])));
  });

  it('reaches hippo under a folder with an accent through text each shell reads', async () => {
    const { codexLauncherWrapperText } = await import('../../src/surface/hooks-install/rules/codex-wrapper.js');
    const [npm, cli] = ['/Users/José/npm', ['node_modules', 'hippo-memory', 'bin', 'hippo.js'].join(path.sep)];
    const textFor = (ext: string): string =>
      codexLauncherWrapperText({
        commandPath: path.join(npm, `codex${ext}`),
        backupPath: path.join(npm, `codex.hippo-real${ext}`),
        nodePath: '/node/node.exe',
        hippoCliPath: path.join(npm, cli),
      });
    expect(textFor('.cmd')).not.toMatch(/[^\r\n\t -~]/);
    expect(textFor('.cmd')).toContain(`"/node/node.exe" "%~dp0${cli}" codex-run -- %*`);
    expect(textFor('.ps1').startsWith('\uFEFF# ')).toBe(true);
  });

  // A second home, on the same PATH folder as the home whose wrapper now names a made-up hippo.
  it.each([
    ['npm', () => npmInstall('1')],
    ['exe', () => fs.writeFileSync(path.join(bin, 'codex.exe'), 'MZ')],
  ])('leaves the %s launchers another hippo wrapped as they are from a second home', (_, layout) => {
    const mine = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');
    const other = path.join(env.home, 'other', 'node_modules', 'hippo-memory', 'bin', 'hippo.js');
    const escaped = (value: string): string => value.replaceAll('\\', '\\\\');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, '');
    layout();
    wrapper.installCodexWrapper();
    for (const [name, text] of Object.entries(inBin())) {
      const theirs = text.replaceAll(escaped(mine), escaped(other)).replaceAll(mine, other);
      fs.writeFileSync(path.join(bin, name), theirs);
    }
    const before = inBin();
    vi.stubEnv('HOME', path.join(env.home, 'second'));
    vi.stubEnv('USERPROFILE', path.join(env.home, 'second'));

    const result = wrapper.installCodexWrapper();

    expect(inBin()).toEqual(before);
    expect(result.sharedHippoCliPath).toBe(other);
    expect(wrapper.installedRealCodexPath()).toBe(result.backupPath);
  });

  it.each(['.cmd', '.ps1', ''])('reads back the hippo path it wrote into a codex%s wrapper', async (ext) => {
    const rules = await import('../../src/surface/hooks-install/rules/codex-wrapper.js');
    const npm = path.join(path.sep, 'Users', 'Jo', 'npm');
    const odd = path.join(`José's 100% "own" hippo`, 'bin', 'hippo.js');

    for (const cli of [path.join(npm, odd), path.join(path.sep, 'opt', odd)]) {
      const text = rules.codexLauncherWrapperText({
        commandPath: path.join(npm, `codex${ext}`),
        backupPath: path.join(npm, `codex.hippo-real${ext}`),
        nodePath: '/node/node.exe',
        hippoCliPath: cli,
      });
      expect(rules.wrapperHippoCliPath(text, npm)).toBe(cli);
    }
    expect(rules.wrapperHippoCliPath('# a wrapper with no codex-run line', npm)).toBeNull();
  });

  it.each([
    ['its record', () => {}],
    ['no record left', () => fs.unlinkSync(wrapper.resolveCodexWrapperPaths().metadataPath)],
  ])('gives Git Bash a launcher beside the cmd shim of a codex.exe, and uninstall with %s removes it', (_, before) => {
    fs.writeFileSync(path.join(bin, 'codex.exe'), 'MZ');
    wrapper.installCodexWrapper();
    expect(inBin()['codex']).toMatch(/^#!\/usr\/bin\/env sh\n[^]*codex-run --[^]*codex\.hippo-real\.exe" "\$@"\n$/);
    const said = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const moved of ['codex.hippo-real.cmd', 'codex.hippo-real.exe']) printMovedCodexExe(moved, '');
    expect(said.mock.calls).toEqual([[expect.stringContaining('codex.exe is now codex.hippo-real.exe')]]);
    before();
    wrapper.uninstallCodexWrapper();
    expect(inBin()).toEqual({ 'codex.exe': 'MZ' });
  });
});
