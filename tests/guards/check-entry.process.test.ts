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
import { runCliAs } from '../_helpers/run-cli-as.js';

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
  'hippo now checks rule 1 at the end of each reply: "Never push straight to main". Stop it: hippo guard off 1';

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

  it('is not announced again by the drop of another line', async () => {
    await install();
    await build();
    expect(await ok('rules', 'drop', '2')).not.toContain('hippo now checks');
    expect(hasCheck()).toBe(true);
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

describe('the line about a new check at a chat start', () => {
  /** What the user sees when a chat starts in `cwd`. The rules for the agent come every time. */
  async function start(cwd = h.project): Promise<string | undefined> {
    const input = JSON.stringify({ session_id: 's9', hook_event_name: 'SessionStart' });
    const r = await runCliAs(['session-rules'], { cwd, input });
    expect([r.status, r.stderr]).toEqual([0, '']);
    const out: { systemMessage?: string; hookSpecificOutput: { additionalContext: string } } = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.additionalContext).toContain('Be careful before saying work is done.');
    return out.systemMessage;
  }

  it('names the rule and the command that stops it, once', async () => {
    await install();
    await build();
    expect(await start()).toBe(LINE);
    expect(await start()).toBeUndefined();
  });

  it('names only the check that a later build added', async () => {
    await install();
    await build();
    await start();
    h.typed('s2', ['run the tests before a push'], '2026-12-03');
    h.answers(claudeSays([pushCheck(1)]));
    await build();
    expect(await start()).toBe(
      'hippo now checks rule 3 at the end of each reply: "Rule: run the tests before a push". ' +
        'Stop it: hippo guard off 3',
    );
    expect(await start()).toBeUndefined();
  });

  it('names three of five new checks in one line', async () => {
    h.typed('s2', ['first more rule', 'second more rule', 'third more rule'], '2026-12-03');
    h.answers(claudeSays([1, 2, 3, 4, 5].map((n) => pushCheck(n))));
    await install();
    await build();
    expect(await start()).toBe(
      'hippo now checks 5 of your rules at the end of each reply: 1 "Never push straight to main", ' +
        '2 "Be careful before saying work is done", 3 "Rule: first more rule" and 2 more (hippo guard list). ' +
        'Stop one: hippo guard off <its number>',
    );
    expect(await start()).toBeUndefined();
  });

  it('waits until the check runs', async () => {
    await build();
    expect(await start()).toBeUndefined();
    await install();
    expect(await start()).toBe(LINE);
  });

  it('waits for a chat that a person reads', async () => {
    await install();
    await build();
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'sdk-cli');
    expect(await start()).toBeUndefined();
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    expect(await start()).toBe(LINE);
  });

  it('waits for a chat of the project that the rule belongs to', async () => {
    h.answers(claudeSays([pushCheck(1), noCheck(2)]), {
      join: claudeSays([
        { rule: 'Never push straight to main.', from: [1], project: 'alder' },
        { rule: 'Be careful before saying work is done.', from: [2], project: null },
      ]),
    });
    await install();
    await build();
    const birch = path.join(h.dir, 'birch');
    fs.mkdirSync(path.join(birch, '.git'), { recursive: true });
    fs.writeFileSync(path.join(birch, '.hippo-project.json'), JSON.stringify({ id: 'birch' }));
    expect(await start(birch)).toBeUndefined();
    expect(await start()).toBe(LINE);
  });

  it('is left out when the guard log cannot be written, and the rules still come', async () => {
    await install();
    await build();
    fs.mkdirSync(path.join(h.global, 'guards', 'log.jsonl'), { recursive: true });
    expect(await start()).toBeUndefined();
  });
});

describe('hippo guard off with the number of a rule', () => {
  const list = () => ok('guard', 'list');

  beforeEach(async () => {
    h.answers(claudeSays([pushCheck(1), pushCheck(2)]));
    await install();
    await build();
  });

  it('stops that check, also after the next build, and the last one takes the entry along', async () => {
    expect(await ok('guard', 'off', '1')).toBe('hippo no longer checks rule 1: Never push straight to main.\n');
    const states = 'off  rule 1: Never push straight to main.\n  does not ask: you stopped it';
    expect(await list()).toContain(states);
    expect(await list()).toContain('live  rule 2: ');
    expect(hasCheck()).toBe(true);
    h.typed('s2', ['first more rule'], '2026-12-03');
    h.answers(claudeSays([noCheck(1)]));
    await build();
    expect(await list()).toContain(states);
    await ok('guard', 'off', '2');
    expect(hasCheck()).toBe(false);
  });

  it('changes nothing for a number with no check', async () => {
    const before = await list();
    const r = await h.hippo('guard', 'off', '7');
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('rule 7 has no check')]);
    expect([await list(), hasCheck()]).toEqual([before, true]);
  });
});
