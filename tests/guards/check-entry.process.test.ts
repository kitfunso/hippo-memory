// When Claude Code holds the Stop check for the rule page's checks, and the one line that says so.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject } from '../../src/base/util/json.js';
import {
  claudeSays,
  DONE_QUOTE,
  noCheck,
  PUSH_QUOTE,
  pushCheck,
  ruleHome,
  type RuleHome,
} from '../_helpers/rule-home.js';

let h: RuleHome;

beforeEach(() => {
  h = ruleHome();
  h.typed('s1', [PUSH_QUOTE, DONE_QUOTE]);
  h.answers(claudeSays([pushCheck(1), noCheck(2)]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const LINE =
  'hippo now checks 1 of your rules at the end of each reply, such as "Never push straight to main". ' +
  'Stop it: hippo guard off';

const hasCheck = (): boolean => h.stopCommands().some((c) => c.includes('hippo guard-check'));

async function ok(...args: string[]): Promise<string> {
  const r = await h.hippo(...args);
  expect([args, r.status]).toEqual([args, 0]);
  return r.stdout;
}

const install = () => ok('hook', 'install', 'claude-code');
const build = () => ok('rules', 'build');

const config = (root: string, value: JsonObject): void =>
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(value));

const settingsFile = (): string => path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');

describe('the Stop entry of the checks', () => {
  it('is not there after init, hook install and guard on, with no check and no guard', async () => {
    await ok('init', '--no-learn');
    await install();
    await ok('guard', 'on');
    expect(hasCheck()).toBe(false);
  });

  it('is not there after a build whose rules all have no check', async () => {
    h.answers(claudeSays([noCheck(1), noCheck(2)]));
    await install();
    const out = await build();
    expect([hasCheck(), out.includes('hippo now checks')]).toEqual([false, false]);
  });

  it('comes with the first build that has a check, and the line is said once', async () => {
    await install();
    expect(await build()).toContain(LINE);
    expect(hasCheck()).toBe(true);
    expect(await build()).not.toContain('hippo now checks');
  });

  it('comes with a hook install that follows the build', async () => {
    const out = await build();
    expect([hasCheck(), out.includes('hippo now checks')]).toEqual([false, false]);
    expect(await install()).toContain(LINE);
    expect(hasCheck()).toBe(true);
    expect(await install()).not.toContain('hippo now checks');
  });

  it('is never added when Claude Code has no hippo hook', async () => {
    const out = await build();
    await ok('guard', 'on');
    expect([hasCheck(), fs.existsSync(settingsFile()), out]).toEqual([
      false,
      false,
      expect.not.stringContaining('hippo now checks'),
    ]);
  });

  it.each<[string, string[]]>([
    ['the drop of the last line with a check', ['rules', 'drop', '1']],
    ['rules forget', ['rules', 'forget']],
    ['guard off', ['guard', 'off']],
    ['hook uninstall', ['hook', 'uninstall', 'claude-code']],
  ])('goes with %s', async (_, command) => {
    await install();
    await build();
    expect(hasCheck()).toBe(true);
    await ok(...command);
    expect(hasCheck()).toBe(false);
  });

  it('stays off through later builds after guard off, and comes back with guard on', async () => {
    await install();
    await build();
    expect(hasCheck()).toBe(true);
    await ok('guard', 'off');
    h.typed('s2', [PUSH_QUOTE], '2026-12-03');
    expect(await build()).not.toContain('hippo now checks');
    expect(hasCheck()).toBe(false);
    expect(await ok('guard', 'on')).toContain(LINE);
    expect(hasCheck()).toBe(true);
  });

  it('is not added by a build when guard off came first', async () => {
    await install();
    await ok('guard', 'off');
    await build();
    expect(hasCheck()).toBe(false);
  });

  it.each<[string, JsonObject]>([
    ['a shared global store', { sharedStore: true }],
    ['rules switched off for all folders', { pinnedInject: { enabled: false } }],
  ])('goes at the next sync with %s', async (_, settings) => {
    await install();
    await build();
    expect(hasCheck()).toBe(true);
    config(h.global, settings);
    await ok('guard', 'on');
    expect(hasCheck()).toBe(false);
  });

  it('stays when one project switches its rules off', async () => {
    await install();
    await build();
    fs.mkdirSync(path.join(h.project, '.hippo'));
    config(path.join(h.project, '.hippo'), { pinnedInject: { enabled: false } });
    await ok('guard', 'on');
    expect(hasCheck()).toBe(true);
  });

  it('says one line when the settings file cannot take it, and the build still ends well', async () => {
    await install();
    const settings: { hooks: JsonObject } = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    settings.hooks.Stop = 'not a list';
    fs.writeFileSync(settingsFile(), JSON.stringify(settings));
    const out = await build();
    expect(out).toContain('The check at the end of each reply was not updated');
  });
});
