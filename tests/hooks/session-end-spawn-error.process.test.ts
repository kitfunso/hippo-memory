// The session-end worker can fail to start after spawn returns; that failure must be logged, never crash the hook.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeRoot } from '../_helpers/make-root.js';
import { installCodexWrapper } from '../../src/surface/hooks-install/codex-wrapper.js';
import { writeNpmPs1Shim } from '../_helpers/npm-ps1-shim.js';

const HIPPO_JS = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');

let dir: string;

beforeEach(() => {
  dir = makeRoot('spawn-error', { init: false });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** Runs hippo with a Node binary gone from disk (upgraded mid-session): every worker spawn fails with ENOENT, reported as an 'error' event. */
function runWithMissingNode(args: readonly string[], logLevel: string, input?: string): SpawnSyncReturns<string> {
  // The Windows Codex shim is started with Node too, so that one start (a script named codex.js) keeps the real Node.
  const lines = [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const real = process.execPath;',
    `process.execPath = ${JSON.stringify(path.join(dir, 'no-such-node'))};`,
    'const spawn = cp.spawn;',
    "cp.spawn = (cmd, args, ...rest) => spawn(Array.isArray(args) && String(args[0]).endsWith('codex.js') ? real : cmd, args, ...rest);",
    'syncBuiltinESMExports();',
  ];
  return runPreloaded(lines, args, logLevel, input);
}

function runPreloaded(
  lines: readonly string[],
  args: readonly string[],
  logLevel: string,
  input?: string,
): SpawnSyncReturns<string> {
  const preload = path.join(dir, 'broken-spawn.mjs');
  fs.writeFileSync(preload, `${lines.join('\n')}\n`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HIPPO_HOME: path.join(dir, 'global'),
    HOME: dir,
    USERPROFILE: dir,
    CODEX_HOME: path.join(dir, '.codex'),
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    HIPPO_LOG: logLevel,
  };
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, HIPPO_JS, ...args], {
    cwd: dir,
    env,
    input,
    encoding: 'utf8',
  });
}

describe('hippo session-end worker spawn', () => {
  it('logs a worker that fails to start and still exits 0', () => {
    const run = runWithMissingNode(['session-end'], 'warn', JSON.stringify({ session_id: 's1' }));
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain('the worker did not start');
    expect(run.stderr).toContain('ENOENT');
    expect(run.stderr).toContain('errorClass=Error');
    expect(run.stderr).toContain('stack=');
  });

  it('writes the session log line for a reply worker that fails to start after the call returned', () => {
    const transcript = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(transcript, '');
    const log = path.join(dir, 'reply.log');
    const reply = { session_id: 's1', transcript_path: transcript, cwd: dir, hook_event_name: 'Stop' };
    const args = ['session-end', '--turn', '--runtime', 'claude-code', '--log-file', log];
    const run = runWithMissingNode(args, 'warn', JSON.stringify(reply));
    expect(run.status, run.stderr).toBe(0);
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    expect(lines).toEqual([expect.stringMatching(/session-end: capture failed: .*ENOENT/)]);
  });

  it("never saves a reply in the hook's own process, and leaves one line in the log", () => {
    const transcript = path.join(dir, 'chat.jsonl');
    const turn = { type: 'user', message: { role: 'user', content: 'We decided to keep the Alder table' } };
    fs.writeFileSync(transcript, `${JSON.stringify(turn)}\n`);
    const log = path.join(dir, 'reply.log');
    const refused = [
      "import cp from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "cp.spawn = () => { throw new Error('spawn refused'); };",
      'syncBuiltinESMExports();',
    ];
    const reply = { session_id: 's1', transcript_path: transcript, cwd: dir, hook_event_name: 'Stop' };
    const args = ['session-end', '--turn', '--runtime', 'claude-code', '--log-file', log];
    const run = runPreloaded(refused, args, 'debug', JSON.stringify(reply));
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain('running inline');
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([expect.stringContaining('spawn refused')]);
    expect(fs.existsSync(path.join(dir, '.hippo', 'sessions'))).toBe(false);
  });
});

/** Installs the wrapper under `dir` over a launcher that runs the real Node, since codex-run starts only what the
 * installer recorded. */
function installNodeAsCodex(bin: string): void {
  fs.mkdirSync(bin, { recursive: true });
  let launcher: string;
  if (process.platform === 'win32') {
    // codex-run starts an npm .ps1 shim's script with Node, so the script relays its arguments to the real Node.
    const relay = [
      "const { spawnSync } = require('node:child_process');",
      "process.exit(spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);",
      '',
    ].join('\n');
    launcher = writeNpmPs1Shim(bin, 'codex', relay);
  } else {
    launcher = path.join(bin, 'codex');
    fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    fs.chmodSync(launcher, 0o755);
  }
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  try {
    installCodexWrapper(launcher);
  } finally {
    vi.unstubAllEnvs();
  }
}

describe('hippo codex-run worker spawn', () => {
  it('runs the session-end work inline when the worker fails to start, and exits like Codex did', () => {
    const logFile = path.join(dir, '.hippo', 'logs', 'codex-sleep.log');
    const fakeCodex = path.join(dir, 'fake-codex.mjs');
    fs.writeFileSync(fakeCodex, 'process.exit(7);\n');
    // The real Node stands in for Codex, so only the worker spawn (through process.execPath) fails.
    installNodeAsCodex(path.join(dir, 'real-bin'));

    const run = runWithMissingNode(['codex-run', '--', fakeCodex], 'debug');

    expect(run.stderr).not.toContain("Unhandled 'error' event");
    expect(run.status, run.stderr).toBe(7);
    expect(run.stderr).toContain('the session-end worker did not spawn, running inline');
    expect(run.stderr).toContain('ENOENT');
    // No Node exists for a detached worker here, so this line can only come from the inline run.
    expect(fs.readFileSync(logFile, 'utf8')).toContain('skip: no hippo store');
  });
});
