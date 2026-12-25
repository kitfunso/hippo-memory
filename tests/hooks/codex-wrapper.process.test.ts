import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// withFakeHome empties PATH; a child process still needs node and cmd.exe.
const prevPathForChild = process.env.PATH ?? '';

import {
  detectRealCodexPath,
  ensureCodexWrapperInstalled,
  installCodexWrapper,
  isCodexWrapperInstalled,
  repairCodexWrapperIfInstalled,
  uninstallCodexWrapper,
  resolveCodexWrapperPaths,
} from '../../src/surface/hooks-install/codex-wrapper.js';
import { HIPPO_CODEX_WRAPPER_MARKER } from '../../src/surface/hooks-install/rules/shared.js';
import { log } from '../../src/base/util/log.js';
import { resolveCodexSessionTranscript } from '../../src/surface/capture/codex-session.js';
import { waitFor } from '../_helpers/wait-for.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { writeNpmPs1Shim } from '../_helpers/npm-ps1-shim.js';

const HIPPO_JS = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');

function setCodexHome(value: string | undefined): void {
  if (value === undefined) vi.stubEnv('CODEX_HOME', undefined);
  else vi.stubEnv('CODEX_HOME', value);
}

// The file's afterEach vi.unstubAllEnvs puts HOME, USERPROFILE and PATH back.
function withFakeHome() {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-codex-wrapper-test-'));
  vi.stubEnv('HOME', fake);
  vi.stubEnv('USERPROFILE', fake);
  vi.stubEnv('PATH', '');
  return {
    home: fake,
    // A detached session-end worker keeps the folder as its cwd until it exits, after its last log line.
    cleanup: () =>
      waitFor(
        () => {
          fs.rmSync(fake, { recursive: true, force: true });
          return true;
        },
        { what: 'the fake home to come free of the exited worker', timeoutMs: 15_000, retryOnThrow: true },
      ),
  };
}

// The wrapper installer's behaviour is Windows-specific (it produces a
// `codex.cmd` shim that re-launches `codex.exe` so hippo can intercept the
// session transcript). Linux/macOS do not need a shim for the same flow,
// so the assertions diverge by platform. Skip on non-Windows in CI.
describe.skipIf(process.platform !== 'win32')('Codex wrapper install', () => {
  let env: { cleanup: () => Promise<void>; home: string };

  beforeEach(() => {
    env = withFakeHome();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  function recordOptedInCli(cliPath: string): void {
    const metadataPath = resolveCodexWrapperPaths().metadataPath;
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    metadata.hippoCliPath = cliPath;
    fs.writeFileSync(metadataPath, JSON.stringify(metadata), 'utf8');
  }

  // Opts in, then lets a Codex update overwrite the wrapper, as the repair tests need.
  function clobberedLauncher(): string {
    const realBin = path.join(env.home, 'real-bin');
    const realCodex = path.join(realBin, 'codex.cmd');
    fs.mkdirSync(realBin, { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');
    vi.stubEnv('PATH', realBin);
    expect(ensureCodexWrapperInstalled().status).toBe('installed');
    fs.writeFileSync(realCodex, '@echo off\r\necho updated real codex\r\n', 'utf8');
    return realCodex;
  }

  it('wraps a cmd launcher in place and records backup metadata', () => {
    const realCodex = path.join(env.home, 'real-bin', 'codex.cmd');
    fs.mkdirSync(path.dirname(realCodex), { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');

    const result = installCodexWrapper(realCodex);
    const paths = resolveCodexWrapperPaths();

    expect(result.installed).toBe(true);
    expect(result.metadataPath).toBe(paths.metadataPath);
    expect(result.commandPath).toBe(realCodex);
    expect(result.backupPath).toBe(path.join(env.home, 'real-bin', 'codex.hippo-real.cmd'));
    expect(fs.existsSync(result.backupPath)).toBe(true);
    expect(fs.readFileSync(result.backupPath, 'utf8')).toContain('real codex');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('codex-run');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain(HIPPO_JS);

    const metadata = JSON.parse(fs.readFileSync(paths.metadataPath, 'utf8'));
    expect(metadata.originalCodexPath).toBe(realCodex);
    expect(metadata.realCodexPath).toBe(result.backupPath);
    expect(metadata.commandPath).toBe(realCodex);
    expect(metadata.installMode).toBe('same-path');
    expect(metadata.hippoCliPath).toBe(HIPPO_JS);
  });

  it('uses a codex.cmd shim when the detected launcher is an exe', () => {
    const realCodex = path.join(env.home, 'real-bin', 'codex.exe');
    fs.mkdirSync(path.dirname(realCodex), { recursive: true });
    fs.writeFileSync(realCodex, 'binary', 'utf8');

    const result = installCodexWrapper(realCodex);

    expect(result.commandPath).toBe(path.join(env.home, 'real-bin', 'codex.cmd'));
    expect(result.backupPath).toBe(path.join(env.home, 'real-bin', 'codex.hippo-real.exe'));
    expect(fs.existsSync(result.backupPath)).toBe(true);
    expect(fs.existsSync(result.commandPath)).toBe(true);
    expect(fs.existsSync(realCodex)).toBe(false);
    expect(fs.readFileSync(result.commandPath, 'utf8')).toContain('codex-run');
    expect(fs.readFileSync(result.commandPath, 'utf8')).toContain(HIPPO_JS);
  });

  it('restores the original launcher on uninstall', () => {
    const realCodex = path.join(env.home, 'real-bin', 'codex.cmd');
    fs.mkdirSync(path.dirname(realCodex), { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');

    installCodexWrapper(realCodex);
    const backupPath = path.join(env.home, 'real-bin', 'codex.hippo-real.cmd');
    const paths = resolveCodexWrapperPaths();

    expect(uninstallCodexWrapper()).toBe(true);
    expect(fs.existsSync(paths.metadataPath)).toBe(false);
    expect(fs.existsSync(backupPath)).toBe(false);
    expect(fs.existsSync(realCodex)).toBe(true);
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('real codex');
  });

  it('auto-installs the Codex wrapper from PATH discovery', () => {
    const realBin = path.join(env.home, 'real-bin');
    const realCodex = path.join(realBin, 'codex.cmd');
    fs.mkdirSync(realBin, { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');
    vi.stubEnv('PATH', realBin);

    const result = ensureCodexWrapperInstalled();
    const metadata = JSON.parse(fs.readFileSync(resolveCodexWrapperPaths().metadataPath, 'utf8'));

    expect(result.status).toBe('installed');
    expect(metadata.commandPath).toBe(realCodex);
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('codex-run');
  });

  it('repair-only ensure never first-installs, even with codex on PATH', () => {
    const realBin = path.join(env.home, 'real-bin');
    const realCodex = path.join(realBin, 'codex.cmd');
    fs.mkdirSync(realBin, { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');
    vi.stubEnv('PATH', realBin);

    const result = repairCodexWrapperIfInstalled();

    expect(result.status).toBe('not-found');
    expect(isCodexWrapperInstalled()).toBe(false);
    // The user's real launcher is untouched: no wrapper content, no backup.
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('real codex');
    expect(fs.existsSync(path.join(realBin, 'codex.hippo-real.cmd'))).toBe(false);
  });

  it('repair-only ensure restores a clobbered wrapper for an opted-in user', () => {
    const realBin = path.join(env.home, 'real-bin');
    const realCodex = path.join(realBin, 'codex.cmd');
    fs.mkdirSync(realBin, { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');
    vi.stubEnv('PATH', realBin);

    // Explicit opt-in first (what `hippo hook install codex` runs).
    expect(ensureCodexWrapperInstalled().status).toBe('installed');
    // Simulate a Codex update clobbering the shim with a fresh real launcher.
    fs.writeFileSync(realCodex, '@echo off\r\necho updated real codex\r\n', 'utf8');

    const installedCli = path.join(env.home, 'npm', 'node_modules', 'hippo-memory', 'bin', 'hippo.js');
    recordOptedInCli(installedCli);
    const result = repairCodexWrapperIfInstalled(installedCli);

    expect(result.status).toBe('installed');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('codex-run');
  });

  it('repair-only ensure leaves the launcher alone when another install of hippo runs it', () => {
    const realCodex = clobberedLauncher();
    const otherCli = path.join(env.home, 'proj', 'node_modules', 'hippo-memory', 'bin', 'hippo.js');

    expect(repairCodexWrapperIfInstalled(otherCli).status).toBe('other-install');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('updated real codex');
  });

  it('repair-only ensure still repairs metadata written before the CLI path was recorded', () => {
    const realCodex = clobberedLauncher();
    const metadataPath = resolveCodexWrapperPaths().metadataPath;
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    delete metadata.hippoCliPath;
    fs.writeFileSync(metadataPath, JSON.stringify(metadata), 'utf8');
    const otherCli = path.join(env.home, 'npm', 'node_modules', 'hippo-memory', 'bin', 'hippo.js');

    expect(repairCodexWrapperIfInstalled(otherCli).status).toBe('installed');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('codex-run');
  });

  it('repair-only ensure never points the launcher at a source checkout', () => {
    const realBin = path.join(env.home, 'real-bin');
    const realCodex = path.join(realBin, 'codex.cmd');
    fs.mkdirSync(realBin, { recursive: true });
    fs.writeFileSync(realCodex, '@echo off\r\necho real codex\r\n', 'utf8');
    vi.stubEnv('PATH', realBin);

    expect(ensureCodexWrapperInstalled().status).toBe('installed');
    fs.writeFileSync(realCodex, '@echo off\r\necho updated real codex\r\n', 'utf8');

    // No argument: the running copy is this checkout, as in a checkout's own npm install.
    const result = repairCodexWrapperIfInstalled();

    expect(result.status).toBe('source-checkout');
    expect(fs.readFileSync(realCodex, 'utf8')).toContain('updated real codex');
    expect(isCodexWrapperInstalled()).toBe(true);
  });

  it('codex-run launches a cmd launcher and passes every argument through intact', async () => {
    const realCodex = path.join(env.home, 'real bin', 'codex.cmd');
    fs.mkdirSync(path.dirname(realCodex), { recursive: true });
    fs.writeFileSync(
      realCodex,
      '@echo off\r\nnode -e "require(\'fs\').writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(1)))" -- %*\r\n',
      'utf8',
    );
    await expectArgumentsIntact(realCodex, ['exec', 'fix the bug & ship', 'a "quoted" word', '']);
  });

  it.each([
    ['of two lines', 'fix the bug\nthen ship it'],
    ['longer than a cmd.exe line', 'x'.repeat(9000)],
  ])('codex-run hands the Codex that npm installed a prompt %s', async (_what, prompt) => {
    const realBin = path.join(env.home, 'real bin');
    const writeArgv = "require('fs').writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)))";
    writeNpmPs1Shim(realBin, 'codex', writeArgv);
    const realCodex = path.join(realBin, 'codex.cmd');
    // The line npm writes: %dp0% holds the launcher's own folder.
    const script = '"%dp0%\\node_modules\\codex\\bin\\codex.js"';
    fs.writeFileSync(realCodex, `@ECHO off\r\nSET dp0=%~dp0\r\nnode ${script} %*\r\n`, 'utf8');
    await expectArgumentsIntact(realCodex, ['exec', prompt]);
  });

  async function expectArgumentsIntact(realCodex: string, forwarded: readonly string[]): Promise<void> {
    const argvOut = path.join(env.home, 'argv.json');
    installCodexWrapper(realCodex);

    execFileSync('node', [path.join(process.cwd(), 'bin', 'hippo.js'), 'codex-run', '--', ...forwarded], {
      cwd: env.home,
      env: {
        ...process.env,
        PATH: prevPathForChild,
        HOME: env.home,
        USERPROFILE: env.home,
        HIPPO_HOME: path.join(env.home, '.hippo-global'),
        HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
        ARGV_OUT: argvOut,
      },
      stdio: 'pipe',
    });

    expect(JSON.parse(fs.readFileSync(argvOut, 'utf8'))).toEqual(forwarded);

    // codex-run leaves a detached session-end worker; let it finish before cleanup removes its folder.
    const workerLog = resolveCodexWrapperPaths().logFile;
    await waitFor(() => fs.existsSync(workerLog) && fs.readFileSync(workerLog, 'utf8').includes('skip:'), {
      what: 'the session-end worker to log its skip',
      timeoutMs: 15_000,
    });
    expect(fs.readFileSync(workerLog, 'utf8')).toContain('skip: no hippo store');
  }
});

describe('resolveCodexSessionTranscript', () => {
  let env: { cleanup: () => Promise<void>; home: string };

  beforeEach(() => {
    env = withFakeHome();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('prefers the transcript whose filename matches the new Codex session id in history.jsonl', () => {
    const codexHome = path.join(env.home, '.codex');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '04', '15');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const historyPath = path.join(codexHome, 'history.jsonl');
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    const before = JSON.stringify({ session_id: 'old-session', ts: 1, text: 'before' }) + '\n';
    fs.writeFileSync(historyPath, before, 'utf8');
    const startOffset = Buffer.byteLength(before);
    fs.appendFileSync(historyPath, JSON.stringify({ session_id: 'new-session', ts: 2, text: 'after' }) + '\n', 'utf8');

    const wanted = path.join(sessionsDir, 'rollout-2026-04-15T21-18-20-new-session.jsonl');
    const other = path.join(sessionsDir, 'rollout-2026-04-15T20-00-00-old-session.jsonl');
    const meta = { type: 'session_meta', payload: { cwd: env.home } };
    fs.writeFileSync(wanted, JSON.stringify(meta) + '\n', 'utf8');
    fs.writeFileSync(other, '{}\n', 'utf8');

    expect(
      resolveCodexSessionTranscript({
        codexHome,
        historyPath,
        startOffsetBytes: startOffset,
        startedAtMs: Date.now() - 1_000,
        cwd: env.home,
      }),
    ).toBe(wanted);
  });
});

describe('resolveCodexWrapperPaths and CODEX_HOME', () => {
  let env: { cleanup: () => Promise<void>; home: string };

  beforeEach(() => {
    env = withFakeHome();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('puts the history and sessions paths under $CODEX_HOME and keeps hippo-owned paths under HOME', () => {
    const codexHome = path.join(env.home, 'elsewhere', 'codex-home');
    setCodexHome(codexHome);

    const paths = resolveCodexWrapperPaths();

    expect(paths.codexHome).toBe(codexHome);
    expect(paths.historyPath).toBe(path.join(codexHome, 'history.jsonl'));
    expect(paths.metadataPath).toBe(path.join(env.home, '.hippo', 'integrations', 'codex.json'));
    expect(paths.logFile).toBe(path.join(env.home, '.hippo', 'logs', 'codex-sleep.log'));
    expect(paths.runsDir).toBe(path.join(env.home, '.hippo', 'runs', 'codex'));
  });

  it('falls back to ~/.codex when CODEX_HOME is unset or empty', () => {
    for (const value of [undefined, '']) {
      setCodexHome(value);
      const paths = resolveCodexWrapperPaths();
      expect(paths.codexHome).toBe(path.join(env.home, '.codex'));
      expect(paths.historyPath).toBe(path.join(env.home, '.codex', 'history.jsonl'));
    }
  });
});

describe('codex-run captures from the CODEX_HOME it launches under', () => {
  const SENTINEL = 'zeta-7731';
  const DECOY = 'decoy-4410';
  let root: string;
  let env: { cleanup: () => Promise<void>; home: string };

  beforeEach(() => {
    env = withFakeHome();
    root = env.home;
  });

  afterEach(async () => {
    await env.cleanup();
  });

  const rollout = (text: string): string =>
    [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n';

  const ruleText = (name: string): string =>
    `We decided how to ship the ${name} service. Never deploy the ${name} service on Fridays; the runbook is runbook-${name}.md.`;

  // Writes only under the CODEX_HOME it launches with, so a captured sentinel proves the launch-time home won.
  function writeStandInCodex(dir: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const script = path.join(dir, 'fake-codex.js');
    fs.writeFileSync(
      script,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const home = process.env.CODEX_HOME;',
        "const sessions = path.join(home, 'sessions', '2026', '10', '03');",
        'fs.mkdirSync(sessions, { recursive: true });',
        `fs.appendFileSync(path.join(home, 'history.jsonl'), JSON.stringify({ session_id: 'sess-b', ts: 2, text: 'hi' }) + '\\n');`,
        "const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: process.cwd() } }) + '\\n';",
        `fs.writeFileSync(path.join(sessions, 'rollout-2026-10-03T10-00-00-sess-b.jsonl'), meta + ${JSON.stringify(rollout(ruleText(SENTINEL)))});`,
        '',
      ].join('\n'),
      'utf8',
    );

    if (process.platform === 'win32') {
      // An npm .ps1 shim: codex-run starts the script it names with Node, never through PowerShell.
      return writeNpmPs1Shim(dir, 'codex', fs.readFileSync(script, 'utf8'));
    }
    const launcher = path.join(dir, 'codex');
    fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
    fs.chmodSync(launcher, 0o755);
    return launcher;
  }

  it('reads history and transcripts from the launch-time CODEX_HOME, not the install-time one', async () => {
    const homeA = path.join(root, 'codex-a');
    const homeB = path.join(root, 'codex-b');
    const sessionsA = path.join(homeA, 'sessions', '2026', '10', '03');
    fs.mkdirSync(sessionsA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });
    fs.writeFileSync(
      path.join(homeA, 'history.jsonl'),
      JSON.stringify({ session_id: 'sess-a', ts: 1, text: 'old' }) + '\n',
      'utf8',
    );
    const decoy = path.join(sessionsA, 'rollout-2026-10-03T09-00-00-sess-a.jsonl');
    fs.writeFileSync(decoy, rollout(ruleText(DECOY)), 'utf8');
    // A newer mtime lets a wrapper that still looks in A pick the decoy by recency.
    const future = new Date(Date.now() + 120_000);
    fs.utimesSync(decoy, future, future);

    const globalRoot = path.join(root, 'global');
    initTestStore(globalRoot);
    const work = path.join(root, 'work');
    fs.mkdirSync(work, { recursive: true });
    const standIn = writeStandInCodex(path.join(root, 'real-bin'));

    setCodexHome(homeA);
    installCodexWrapper(standIn);
    const { logFile } = resolveCodexWrapperPaths();

    // The launcher wrapper starts from sh on Unix and cmd.exe on Windows, so those folders must stay on PATH.
    const system32 = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32');
    const systemDirs = process.platform === 'win32' ? [system32] : ['/usr/bin', '/bin'];
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HIPPO_HOME: globalRoot,
      HOME: root,
      USERPROFILE: root,
      APPDATA: path.join(root, 'appdata'),
      CODEX_HOME: homeB,
      PATH: [path.join(root, 'real-bin'), path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    };
    delete childEnv.CLAUDE_CODE_SESSION_ID;
    delete childEnv.HIPPO_SESSION_ID;

    const run = spawnSync(process.execPath, [HIPPO_JS, 'codex-run', '--'], {
      cwd: work,
      env: childEnv,
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);

    const saved = (): string[] => loadAllEntries(globalRoot, 'default').map((e) => e.content);
    const readLog = (): string => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
    // The detached worker writes until its last log line; cleanup racing those writes fails with ENOTEMPTY.
    const workerDone = (log: string): boolean =>
      log.includes('skip capture') || /digest: (skip|wrote)|digest failed/.test(log);
    await waitFor(() => workerDone(readLog()), {
      timeoutMs: 30_000,
      intervalMs: 200,
      what: 'the codex worker log line',
    });

    expect(readLog()).not.toContain('skip capture');
    expect(saved().some((c) => c.includes(SENTINEL))).toBe(true);
    expect(saved().some((c) => c.includes(DECOY))).toBe(false);
  });
});

// The launcher slot, its backup and the metadata are built by hand into the states a stopped install
// or uninstall leaves; PATH holds only the temp launcher folder.
const LAUNCHER = process.platform === 'win32' ? 'codex.cmd' : 'codex';
const BACKUP = process.platform === 'win32' ? 'codex.hippo-real.cmd' : 'codex.hippo-real';
const ORIGINAL_BYTES = 'original codex launcher\n';
const UPDATED_BYTES = 'updated codex launcher\n';

describe('Codex wrapper recovery from a stopped install or uninstall', () => {
  let env: { cleanup: () => Promise<void>; home: string };
  let bin: string;
  let slot: string;
  let backup: string;

  beforeEach(() => {
    env = withFakeHome();
    vi.stubEnv('APPDATA', path.join(env.home, 'appdata'));
    setCodexHome(undefined);
    bin = path.join(env.home, 'launcher-bin');
    fs.mkdirSync(bin, { recursive: true });
    vi.stubEnv('PATH', bin);
    slot = path.join(bin, LAUNCHER);
    backup = path.join(bin, BACKUP);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await env.cleanup();
  });

  const read = (file: string): string => fs.readFileSync(file, 'utf8');
  const handWrapper = `# ${HIPPO_CODEX_WRAPPER_MARKER}\n`;

  // PATH becomes the first folder, then a second one, so a test can say which folder wins.
  function addLaterFolder(): string {
    const later = path.join(env.home, 'later-bin');
    fs.mkdirSync(later, { recursive: true });
    vi.stubEnv('PATH', [bin, later].join(path.delimiter));
    return later;
  }

  // A full install, then the state a stopped uninstall leaves: the wrapper removed by hand.
  function installThenDropWrapper(): void {
    fs.writeFileSync(slot, ORIGINAL_BYTES);
    installCodexWrapper();
    fs.rmSync(slot);
  }

  describe('install', () => {
    it('wraps the vacated slot when an earlier install stopped after moving the launcher aside', () => {
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      const result = installCodexWrapper();

      expect(result.commandPath).toBe(slot);
      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(ORIGINAL_BYTES);
      expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
    });

    it.skipIf(process.platform !== 'win32')(
      'wraps a vacated exe slot with a cmd shim when an earlier install stopped after the rename',
      () => {
        const exeBackup = path.join(bin, 'codex.hippo-real.exe');
        fs.writeFileSync(exeBackup, ORIGINAL_BYTES);

        const result = installCodexWrapper();

        expect(result.commandPath).toBe(path.join(bin, 'codex.cmd'));
        expect(read(path.join(bin, 'codex.cmd'))).toContain('codex-run');
        expect(fs.existsSync(path.join(bin, 'codex.exe'))).toBe(false);
        expect(read(exeBackup)).toBe(ORIGINAL_BYTES);
        expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
      },
    );

    it.skipIf(process.platform !== 'win32')(
      'finishes a cmd shim whose exe was moved aside and whose metadata was never written',
      () => {
        const exeBackup = path.join(bin, 'codex.hippo-real.exe');
        fs.writeFileSync(exeBackup, ORIGINAL_BYTES);
        fs.writeFileSync(path.join(bin, 'codex.cmd'), handWrapper);

        installCodexWrapper();

        expect(read(path.join(bin, 'codex.cmd'))).toContain('codex-run');
        expect(read(exeBackup)).toBe(ORIGINAL_BYTES);
        expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
      },
    );

    it.skipIf(process.platform !== 'win32')(
      'wraps a live cmd launcher, not a vacated exe slot whose cmd shim would overwrite it',
      () => {
        const exeBackup = path.join(bin, 'codex.hippo-real.exe');
        fs.writeFileSync(slot, UPDATED_BYTES);
        fs.writeFileSync(exeBackup, ORIGINAL_BYTES);

        expect(detectRealCodexPath()).toBe(slot);
        installCodexWrapper();

        expect(read(slot)).toContain('codex-run');
        expect(read(backup)).toBe(UPDATED_BYTES);
        expect(read(exeBackup)).toBe(ORIGINAL_BYTES);
        expect(fs.existsSync(path.join(bin, 'codex.exe'))).toBe(false);
      },
    );

    it('wraps again when an earlier uninstall stopped after removing the wrapper', () => {
      installThenDropWrapper();

      expect(detectRealCodexPath()).toBe(slot);
      installCodexWrapper();

      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(ORIGINAL_BYTES);
      expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
    });

    it('names the backup it recovered in the log when only the backup is left', () => {
      const info = vi.spyOn(log, 'info').mockImplementation(() => undefined);
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      installCodexWrapper();

      const recovered = info.mock.calls.filter(([message]) => message.includes(backup));
      expect(recovered).toHaveLength(1);
      expect(read(slot)).toContain('codex-run');
    });

    it('finishes an install that stopped after writing the wrapper', () => {
      fs.writeFileSync(slot, handWrapper);
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      installCodexWrapper();

      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(ORIGINAL_BYTES);
      expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
    });

    it('finishes an uninstall that stopped after restoring the launcher', () => {
      installThenDropWrapper();
      fs.renameSync(backup, slot);

      installCodexWrapper();

      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(ORIGINAL_BYTES);
      expect(ensureCodexWrapperInstalled().status).toBe('already-installed');
    });

    it('backs up the newer launcher a Codex update put over the wrapper', () => {
      fs.writeFileSync(slot, ORIGINAL_BYTES);
      installCodexWrapper();
      fs.writeFileSync(slot, UPDATED_BYTES);

      installCodexWrapper();

      expect(read(backup)).toBe(UPDATED_BYTES);
      expect(read(slot)).toContain('codex-run');
    });

    it('replaces a stale backup with the launcher in the slot when no metadata exists', () => {
      fs.writeFileSync(slot, UPDATED_BYTES);
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      installCodexWrapper();

      expect(read(backup)).toBe(UPDATED_BYTES);
      expect(read(slot)).toContain('codex-run');
    });

    it('wraps the launcher in an earlier PATH folder, not a vacated slot in a later one', () => {
      const later = addLaterFolder();
      fs.writeFileSync(slot, UPDATED_BYTES);
      fs.writeFileSync(path.join(later, BACKUP), ORIGINAL_BYTES);

      expect(detectRealCodexPath()).toBe(slot);
      installCodexWrapper();

      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(UPDATED_BYTES);
      expect(fs.existsSync(path.join(later, LAUNCHER))).toBe(false);
      expect(read(path.join(later, BACKUP))).toBe(ORIGINAL_BYTES);
    });

    it('recovers a vacated slot in an earlier PATH folder ahead of a real launcher in a later one', () => {
      const later = addLaterFolder();
      fs.writeFileSync(backup, ORIGINAL_BYTES);
      fs.writeFileSync(path.join(later, LAUNCHER), UPDATED_BYTES);

      expect(detectRealCodexPath()).toBe(slot);
      installCodexWrapper();

      expect(read(slot)).toContain('codex-run');
      expect(read(backup)).toBe(ORIGINAL_BYTES);
      expect(read(path.join(later, LAUNCHER))).toBe(UPDATED_BYTES);
      expect(fs.existsSync(path.join(later, BACKUP))).toBe(false);
    });
  });

  describe('uninstall without metadata', () => {
    it('restores the launcher when an install stopped after moving it aside', () => {
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      expect(uninstallCodexWrapper()).toBe(true);

      expect(read(slot)).toBe(ORIGINAL_BYTES);
      expect(fs.existsSync(backup)).toBe(false);
    });

    it('restores the launcher when an install stopped before writing its metadata', () => {
      fs.writeFileSync(slot, handWrapper);
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      expect(uninstallCodexWrapper()).toBe(true);

      expect(read(slot)).toBe(ORIGINAL_BYTES);
      expect(fs.existsSync(backup)).toBe(false);
    });

    it.skipIf(process.platform !== 'win32')(
      'restores the exe and removes the cmd shim of an install that stopped before its metadata',
      () => {
        const exeBackup = path.join(bin, 'codex.hippo-real.exe');
        fs.writeFileSync(exeBackup, ORIGINAL_BYTES);
        fs.writeFileSync(path.join(bin, 'codex.cmd'), handWrapper);

        expect(uninstallCodexWrapper()).toBe(true);

        expect(read(path.join(bin, 'codex.exe'))).toBe(ORIGINAL_BYTES);
        expect(fs.existsSync(path.join(bin, 'codex.cmd'))).toBe(false);
        expect(fs.existsSync(exeBackup)).toBe(false);
      },
    );

    it.skipIf(process.platform !== 'win32')('leaves a live cmd launcher and an exe backup beside it alone', () => {
      const exeBackup = path.join(bin, 'codex.hippo-real.exe');
      fs.writeFileSync(slot, UPDATED_BYTES);
      fs.writeFileSync(exeBackup, ORIGINAL_BYTES);

      expect(uninstallCodexWrapper()).toBe(false);

      expect(read(slot)).toBe(UPDATED_BYTES);
      expect(read(exeBackup)).toBe(ORIGINAL_BYTES);
      expect(fs.existsSync(path.join(bin, 'codex.exe'))).toBe(false);
    });

    it('leaves a real launcher and the backup beside it alone', () => {
      fs.writeFileSync(slot, UPDATED_BYTES);
      fs.writeFileSync(backup, ORIGINAL_BYTES);

      expect(uninstallCodexWrapper()).toBe(false);

      expect(read(slot)).toBe(UPDATED_BYTES);
      expect(read(backup)).toBe(ORIGINAL_BYTES);
    });

    // Every leftover backup beside an empty or hippo-wrapped slot is restored, in any PATH folder.
    it('restores a backup beside an empty slot in a later folder and leaves an earlier real launcher alone', () => {
      const later = addLaterFolder();
      fs.writeFileSync(slot, UPDATED_BYTES);
      fs.writeFileSync(backup, ORIGINAL_BYTES);
      fs.writeFileSync(path.join(later, BACKUP), ORIGINAL_BYTES);

      expect(uninstallCodexWrapper()).toBe(true);

      expect(read(path.join(later, LAUNCHER))).toBe(ORIGINAL_BYTES);
      expect(fs.existsSync(path.join(later, BACKUP))).toBe(false);
      expect(read(slot)).toBe(UPDATED_BYTES);
      expect(read(backup)).toBe(ORIGINAL_BYTES);
    });
  });
});
