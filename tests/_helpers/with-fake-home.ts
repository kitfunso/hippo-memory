import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { vscodeDataFolders } from '../../src/base/util/agent-homes.js';

/**
 * Each test gets its own fake $HOME so we never touch the real
 * ~/.claude/settings.json, ~/.config/opencode/opencode.json, or
 * ~/.config/opencode/plugins/ on the machine running the tests.
 *
 * Sets HOME on POSIX and USERPROFILE on Windows; the caller's afterEach vi.unstubAllEnvs restores both.
 * Extracted from tests/hooks/hooks.test.ts 2026-05-23 so the new opencode plugin
 * install tests use the same isolation pattern.
 */
export interface FakeHomeHandle {
  cleanup: () => void;
  home: string;
}

/** VS Code's app-data folder under `home`, the platform default with every override unset. */
export function fakeVscodeAppData(home: string): string {
  return path.dirname(vscodeDataFolders({ env: {}, home, platform: process.platform })[0]!);
}

export function withFakeHome(prefix = 'hippo-test-'): FakeHomeHandle {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  vi.stubEnv('HOME', fake);
  vi.stubEnv('USERPROFILE', fake);
  // init writes Copilot files, so both folders it may pick must sit in the fake home.
  vi.stubEnv('VSCODE_APPDATA', fakeVscodeAppData(fake));
  vi.stubEnv('COPILOT_HOME', path.join(fake, '.copilot'));
  return {
    home: fake,
    cleanup: () => {
      fs.rmSync(fake, { recursive: true, force: true });
    },
  };
}

/** A child's env with VS Code's and Copilot's folders under its own home, unless the test named them. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return {
    ...env,
    VSCODE_APPDATA: env.VSCODE_APPDATA || fakeVscodeAppData(home),
    COPILOT_HOME: env.COPILOT_HOME || path.join(home, '.copilot'),
  };
}
