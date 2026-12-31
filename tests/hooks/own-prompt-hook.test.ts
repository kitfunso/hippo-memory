// An install sees a prompt hook that the user wrote as command plus args, and adds no second one.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import {
  installJsonHooks,
  resolveJsonHookPaths,
  uninstallJsonHooks,
} from '../../src/surface/hooks-install/json-hooks.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

interface Settings {
  hooks: Record<string, JsonValue[]>;
}

const homes: FakeHomeHandle[] = [];

/** A home with no settings file and no record of an earlier install. */
function freshHome(): void {
  const home = withFakeHome('hippo-own-prompt-');
  homes.push(home);
  vi.stubEnv('HIPPO_HOME', path.join(home.home, '.hippo-global'));
}

beforeEach(freshHome);

afterEach(() => {
  for (const home of homes.splice(0)) home.cleanup();
});

/** The hooks as text with the current home folded out, so two homes compare. */
const foldHome = (hooks: Settings['hooks']): string =>
  JSON.stringify(hooks)
    .split(JSON.stringify(homes.at(-1)?.home).slice(1, -1))
    .join('~');

const settingsFile = (): string => resolveJsonHookPaths('claude-code').settings;
const readText = (): string => fs.readFileSync(settingsFile(), 'utf8');
// SAFETY: the installer or this test wrote the file, always with a hooks object.
const readHooks = (): Settings['hooks'] => (JSON.parse(readText()) as Settings).hooks;

function writeUserHook(handler: JsonObject): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  const settings = { hooks: { UserPromptSubmit: [{ hooks: [handler] }] } };
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2) + '\n');
}

const hook = (command: string, ...args: JsonValue[]): JsonObject => ({
  type: 'command',
  command,
  args,
  timeout: 3,
});

const OWN_PROMPT_HOOKS: readonly JsonObject[] = [
  hook('python', '/home/me/hooks/hippo_context_cached.py'),
  hook('node', '/opt/hippo/bin/hippo.js', 'context', '--pinned-only'),
  hook('hippo', 'context', '--pinned-only'),
  hook('cmd', '/c', 'hippo.cmd', 'context'),
  hook('npx', '-y', 'hippo-memory@latest', 'context', '--pinned-only'),
  hook('bash', '/home/me/hooks/hippo-context.sh'),
  hook('python', 'C:\\Users\\me\\hooks\\Hippo_Context.py'),
  hook('/home/me/hooks/hippo_context.py'),
];

const OTHER_HOOKS: readonly JsonObject[] = [
  hook('python', '/home/me/hooks/hippo_session_card.py'),
  hook('python', '/home/hippo/context.py'),
  hook('python', '/home/hippo/my_context.py'),
  hook('python', 'C:\\hippo\\my-context.py'),
  hook('python', '/home/me/hooks/hippo_contextual.py'),
  hook('python', '/home/me/hooks/shippo_context.py'),
  hook('python', '/home/me/hooks/context.py'),
  hook('python', '/home/me/hippo-context/log_prompts.py'),
  hook('python', '/home/me/log.py', '--root', '/home/me/hippo-context'),
  hook('python', 'C:\\my hippo context files\\log.py'),
  hook('python', '/home/me/hippo-stats.py', 'context'),
  hook('hippo-context.sh', 7, null),
  { type: 'command', command: 'hippo', args: 'context' },
  { type: 'command', command: 'hippo-context.sh' },
];

describe('a prompt hook of the user written as command plus args', () => {
  it('an install adds no second prompt hook beside the one of the user', () => {
    installJsonHooks('claude-code');
    const { UserPromptSubmit: _ours, ...fresh } = readHooks();
    const addedToday = foldHome(fresh);

    for (const own of OWN_PROMPT_HOOKS) {
      freshHome();
      writeUserHook(own);
      expect(installJsonHooks('claude-code').installedUserPromptSubmit).toBe(false);
      const { UserPromptSubmit, ...others } = readHooks();
      expect(JSON.stringify(UserPromptSubmit), JSON.stringify(own)).toBe(JSON.stringify([{ hooks: [own] }]));
      expect(foldHome(others)).toBe(addedToday);

      const written = readText();
      installJsonHooks('claude-code');
      expect(readText()).toBe(written);
    }
  });

  it.each(OTHER_HOOKS)('adds its prompt hook beside another hook: %j', (other) => {
    writeUserHook(other);
    expect(installJsonHooks('claude-code').installedUserPromptSubmit).toBe(true);
    expect(readHooks().UserPromptSubmit).toEqual([
      { hooks: [other] },
      { hooks: [expect.objectContaining({ command: expect.stringMatching(/^hippo context /) })] },
    ]);
  });

  it('an install after the user took out their own hook adds the one of hippo', () => {
    writeUserHook(OWN_PROMPT_HOOKS[0]);
    installJsonHooks('claude-code');
    fs.writeFileSync(settingsFile(), JSON.stringify({ hooks: {} }));
    expect(installJsonHooks('claude-code').installedUserPromptSubmit).toBe(true);
  });

  it.each(OWN_PROMPT_HOOKS)('uninstall keeps the hook of the user: %j', (own) => {
    writeUserHook(own);
    installJsonHooks('claude-code');
    expect(uninstallJsonHooks('claude-code')).toBe(true);
    expect(readHooks()).toEqual({ UserPromptSubmit: [{ hooks: [own] }] });
  });
});
