// The hook that saves what the person typed when a reply ends, in each agent's hook file.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installJsonHooks,
  readJsonFile,
  resolveJsonHookPaths,
  uninstallJsonHooks,
  writeSettingsFile,
} from '../../src/entry/json-hooks.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { withFakeHome } from '../_helpers/with-fake-home.js';

interface HookFile {
  hooks: Record<string, { hooks: JsonObject[] }[]>;
}

let home: ReturnType<typeof withFakeHome>;

beforeEach(() => {
  home = withFakeHome('hippo-reply-hook-');
  vi.stubEnv('CODEX_HOME', '');
  vi.stubEnv('COPILOT_HOME', '');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  home.cleanup();
});

// SAFETY: the installer or the test wrote the file; another shape fails the assertions below.
const hooksOf = (file: string): HookFile['hooks'] => (JSON.parse(fs.readFileSync(file, 'utf8')) as HookFile).hooks;

describe.each(['claude-code', 'codex'] as const)('the reply hook of %s', (target) => {
  const mine = { hooks: [{ type: 'command', command: 'node ~/hooks/done.js', timeout: 3 }] };
  const line = (): string =>
    target === 'codex'
      ? 'hippo session-end --turn --runtime codex'
      : `hippo session-end --turn --runtime claude-code --log-file "${resolveJsonHookPaths(target).logFile}"`;

  it('comes with an install over the hooks of 3.43.0, behind the Stop hook of the user', () => {
    const { settings } = resolveJsonHookPaths(target);
    installJsonHooks(target);
    const older = hooksOf(settings);
    delete older.Stop;
    const record = path.join(home.home, '.hippo', 'installed-hooks.json');
    // SAFETY: the install above wrote this record.
    const markers = readJsonFile(record) as Record<string, string[]>;
    markers[settings] = markers[settings]!.filter((marker) => marker !== 'hippo session-end --turn');
    writeSettingsFile(record, markers);
    writeSettingsFile(settings, { hooks: { ...older, Stop: [mine] } });

    expect(installJsonHooks(target)).toMatchObject({ installedReplySave: true, installedSessionEnd: false });
    const now = hooksOf(settings);
    expect(now).toMatchObject(older);
    expect(now.Stop).toHaveLength(2);
    expect(now.Stop![0]).toEqual(mine);
    expect(now.Stop![1]!.hooks).toEqual([
      expect.objectContaining({ type: 'command', command: line(), timeout: 30, async: true }),
    ]);
    if (target === 'codex') expect(Object.keys(now).at(-1)).toBe('Stop');

    const written = fs.readFileSync(settings, 'utf8');
    expect(installJsonHooks(target).installedReplySave).toBe(false);
    expect(fs.readFileSync(settings, 'utf8')).toBe(written);

    uninstallJsonHooks(target);
    expect(readJsonFile(settings)).toEqual({ hooks: { Stop: [mine] } });
  });

  it('leaves a file whose Stop is not a list as it is, and says so', () => {
    const { settings } = resolveJsonHookPaths(target);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    writeSettingsFile(settings, { hooks: { Stop: 'mine' } });
    expect(installJsonHooks(target)).toMatchObject({ invalidJson: true, installedReplySave: false });
    expect(readJsonFile(settings)).toEqual({ hooks: { Stop: 'mine' } });
  });
});
