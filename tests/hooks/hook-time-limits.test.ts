// Every hook hippo writes gets enough time on a busy computer, and only hippo's own old limits are ever raised.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { installJsonHooks, resolveJsonHookPaths } from '../../src/surface/hooks-install/json-hooks.js';
import { planJsonHooks, settingsText } from '../../src/surface/hooks-install/rules/json-hooks.js';
import { planCodexHooks } from '../../src/surface/hooks-install/rules/codex-hooks.js';
import { runDoctor } from '../../src/surface/cli/doctor.js';
import { diagnosticsBodies } from '../_helpers/cli-stores.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';
import { noClaudeOnPath } from '../_helpers/fake-claude.js';

interface Handler {
  type?: string;
  command?: string;
  bash?: string;
  timeout?: number;
  timeoutSec?: number;
}
/** A group of handlers, or in Cursor's and Copilot's files the handler itself. */
interface Group extends Handler {
  matcher?: string;
  hooks?: Handler[];
}
interface Settings {
  hooks: Record<string, Group[]>;
}

let env: FakeHomeHandle;

beforeEach(() => {
  env = withFakeHome('hippo-hook-limits-');
  noClaudeOnPath();
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) vi.stubEnv(name, '');
  vi.stubEnv('HIPPO_HOME', path.join(env.home, '.hippo-global'));
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
});

afterEach(() => {
  env.cleanup();
});

const claudeFile = (): string => resolveJsonHookPaths('claude-code').settings;
const readSettings = (file: string): Settings => JSON.parse(fs.readFileSync(file, 'utf8'));

function writeSettings(file: string, settings: JsonValue | Settings): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

/** `event verb limit` for every handler in a hooks file, whichever of the four shapes it has. */
function limitsIn(file: string): string[] {
  return Object.entries(readSettings(file).hooks).flatMap(([event, entries]) =>
    entries.flatMap((entry) =>
      (entry.hooks ?? [entry]).map((h) => {
        const line = h.command ?? h.bash ?? '';
        const verb = /(context|[a-z]+-[a-z]+)/.exec(line.replace(/^.*?hippo(\.cmd)?"? /, ''))?.[1];
        return `${event} ${verb} ${h.timeout ?? h.timeoutSec}`;
      }),
    ),
  );
}

/** The limit an earlier hippo wrote for each Claude Code hook; pre-compact had 30 already. */
const LAST_RELEASE = new Map(
  Object.entries({
    context: 5,
    'last-sleep': 5,
    'session-rules': 5,
    'session-end': 5,
    'compact-resume': 10,
    'post-compact': 10,
    'capture-error': 10,
    'note-written': 10,
    'pre-compact': 30,
  }),
);

const verbOf = (command: string): string => /^hippo (\S+)/.exec(command)?.[1] ?? '';

function eachHandler(settings: Settings, visit: (handler: Handler, event: string) => void): void {
  for (const [event, groups] of Object.entries(settings.hooks)) {
    for (const group of groups) for (const handler of group.hooks ?? []) visit(handler, event);
  }
}

/** Claude Code settings as the last release left them. */
function lastReleaseInstall(): Settings {
  installJsonHooks('claude-code');
  const settings = readSettings(claudeFile());
  eachHandler(settings, (h, event) => {
    // The reply save is newer than these limits, so no install has an old one for it.
    if (event !== 'Stop') h.timeout = LAST_RELEASE.get(verbOf(h.command ?? '')) ?? h.timeout;
  });
  return settings;
}

describe('a fresh install', () => {
  it('gives Claude Code 15 s for the prompt hook and 30 s for every other hook', () => {
    installJsonHooks('claude-code');
    // A long list prints only as Array(n), so the defect replay looks for this label.
    expect(limitsIn(claudeFile()).sort(), 'the time limits of a fresh install').toEqual([
      'PostCompact post-compact 30',
      'PostToolUse note-written 30',
      'PostToolUse note-written 30',
      'PostToolUseFailure capture-error 30',
      'PreCompact pre-compact 30',
      'SessionEnd session-end 30',
      'SessionStart compact-resume 30',
      'SessionStart last-sleep 30',
      'SessionStart session-rules 30',
      'Stop session-end 30',
      'StopFailure stop-failure 30',
      'UserPromptSubmit context 15',
    ]);
  });

  it.each([
    [
      'codex',
      [
        'PostCompact post-compact 30',
        'PreCompact pre-compact 30',
        'SessionStart compact-resume 30',
        'Stop session-end 30',
        'UserPromptSubmit context 15',
      ],
    ],
    ['cursor', ['afterAgentResponse session-end 30', 'beforeSubmitPrompt session-end 15', 'preCompact pre-compact 30']],
    [
      'copilot',
      [
        'PreCompact pre-compact 30',
        'agentStop session-end 30',
        'postToolUseFailure capture-error 30',
        'preCompact pre-compact 30',
        'sessionEnd session-end 30',
        'sessionStart context 30',
      ],
    ],
  ] as const)('gives %s the same two numbers', (target, expected) => {
    installJsonHooks(target);
    expect(limitsIn(resolveJsonHookPaths(target).settings).sort()).toEqual(expected);
  });
});

describe('a Claude Code install with the old limits', () => {
  const mine = { type: 'command', command: './my-rules.sh', timeout: 5 };

  /** The same hooks of the person's own, before, inside and after hippo's. */
  function withOwnHooks(settings: Settings): Settings {
    for (const groups of Object.values(settings.hooks)) {
      groups.unshift({ hooks: [{ ...mine }] });
      groups.push({ matcher: 'startup', hooks: [{ ...mine }] });
    }
    settings.hooks.SessionStart[1].hooks?.push({ ...mine });
    return settings;
  }

  it('is raised to a fresh install, with the hooks of the person unchanged and in place', () => {
    installJsonHooks('claude-code');
    const fresh = withOwnHooks(readSettings(claudeFile()));
    fs.rmSync(claudeFile());
    writeSettings(claudeFile(), withOwnHooks(lastReleaseInstall()));

    expect(installJsonHooks('claude-code').raisedLimits).toBe(true);
    expect(fs.readFileSync(claudeFile(), 'utf8')).toBe(settingsText(JSON.parse(JSON.stringify(fresh))));
  });

  it('plans no write the second time', () => {
    writeSettings(claudeFile(), lastReleaseInstall());
    installJsonHooks('claude-code');
    const paths = { settings: claudeFile(), logFile: 'a.log', compactLog: 'b.log', noteLog: 'c.log' };
    const parsed: JsonValue = JSON.parse(fs.readFileSync(claudeFile(), 'utf8'));
    const plan = planJsonHooks('claude-code', paths, parsed, new Set());
    expect([plan.write, plan.result.raisedLimits]).toEqual([null, false]);
  });

  it.each([
    ['UserPromptSubmit', 'context', 10],
    ['UserPromptSubmit', 'context', 30],
    ['SessionStart', 'session-rules', 15],
    ['SessionStart', 'compact-resume', 60],
    ['SessionEnd', 'session-end', undefined],
  ])('keeps the limit a person chose on the %s %s hook: %s', (event, verb, chosen) => {
    const settings = lastReleaseInstall();
    eachHandler(settings, (h, at) => {
      if (at === event && verbOf(h.command ?? '') === verb) h.timeout = chosen;
    });
    writeSettings(claudeFile(), settings);
    installJsonHooks('claude-code');
    expect(limitsIn(claudeFile())).toContain(`${event} ${verb} ${chosen}`);
    expect(limitsIn(claudeFile())).toContain('SessionStart last-sleep 30');
  });

  it('leaves a hook that only looks like one of hippo as it is', () => {
    const settings = lastReleaseInstall();
    const lookAlikes: [string, string, number][] = [
      ['UserPromptSubmit', 'pnpm exec hippo context --pinned-only', 5],
      ['UserPromptSubmit', 'hippo compact-resume', 10],
      ['SessionStart', 'echo "hippo compact-resume"', 10],
      ['SessionStart', './my-rules.sh', 5],
    ];
    for (const [event, command, timeout] of lookAlikes) {
      settings.hooks[event].push({ hooks: [{ type: 'command', command, timeout }] });
    }
    writeSettings(claudeFile(), settings);
    installJsonHooks('claude-code');

    const after: [string, string, number][] = [];
    eachHandler(readSettings(claudeFile()), (h, event) => {
      const kept = lookAlikes.some(([at, command]) => at === event && command === h.command);
      if (kept) after.push([event, h.command ?? '', h.timeout ?? 0]);
    });
    expect(after.sort()).toEqual([...lookAlikes].sort());
  });
});

describe('a Codex install with old limits', () => {
  const hook = (command: string, timeout: number): Group => ({
    hooks: [{ type: 'command', command, timeout }],
  });
  const lastRelease = (): Settings['hooks'] => ({
    UserPromptSubmit: [hook('hippo context --pinned-only --include-recent 5 --format additional-context', 5)],
    SessionStart: [{ matcher: 'compact', ...hook('hippo compact-resume', 10) }],
  });

  it('keeps the two hooks of the last release as they are and adds the two new ones', () => {
    const file = resolveJsonHookPaths('codex').settings;
    writeSettings(file, { hooks: lastRelease() });
    installJsonHooks('codex');
    const { hooks } = readSettings(file);
    expect({ UserPromptSubmit: hooks.UserPromptSubmit, SessionStart: hooks.SessionStart }).toEqual(lastRelease());
    expect(limitsIn(file)).toEqual(
      expect.arrayContaining(['PreCompact pre-compact 30', 'PostCompact post-compact 30']),
    );
  });

  it('plans no write when all five hooks are there with old limits', () => {
    const hooks = {
      ...lastRelease(),
      PreCompact: [hook('hippo pre-compact --runtime codex', 30)],
      PostCompact: [hook('hippo post-compact --runtime codex', 10)],
      Stop: [hook('hippo session-end --turn --runtime codex', 30)],
    };
    expect(planCodexHooks('hooks.json', JSON.parse(JSON.stringify({ hooks }))).write).toBeNull();
  });
});

describe('hippo doctor on Claude Code time limits', () => {
  const check = async () => {
    const report = await runDoctor({
      diagnosticsBodies,
      tenantId: 'default',
      cwd: env.home,
      home: env.home,
      version: 'test',
    });
    return report.checks.find((c) => c.id === 'claude-code');
  };

  it('warns about old limits, names the command, and is content once it has run', async () => {
    writeSettings(claudeFile(), lastReleaseInstall());
    expect(await check()).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/busy computer.*without your rules/),
      fix: 'hippo hook install claude-code',
    });
    installJsonHooks('claude-code');
    expect((await check())?.status).toBe('pass');
  });

  it.each([
    ['a limit the person chose', 'hippo context --pinned-only --include-recent 5', 10],
    ['a hook that only looks like one of hippo', 'pnpm exec hippo context --pinned-only', 5],
  ])('says nothing about %s', async (_name, command, timeout) => {
    installJsonHooks('claude-code');
    const settings = readSettings(claudeFile());
    settings.hooks.UserPromptSubmit = [{ hooks: [{ type: 'command', command, timeout }] }];
    writeSettings(claudeFile(), settings);
    expect((await check())?.status).toBe('pass');
  });

  it('says nothing about old limits while the plugin is on', async () => {
    const enabledPlugins = { 'hippo-memory@hippo-memory': true };
    writeSettings(claudeFile(), { ...lastReleaseInstall(), enabledPlugins });
    expect((await check())?.status).toBe('pass');
  });

  it.each([...LAST_RELEASE.keys()].filter((v) => v !== 'pre-compact'))(
    'names only the old %s hook and what it can lose',
    async (verb) => {
      const settings = lastReleaseInstall();
      eachHandler(settings, (h) => {
        if (verbOf(h.command ?? '') !== verb) h.timeout = 30;
      });
      writeSettings(claudeFile(), settings);
      const detail = (await check())?.detail ?? '';
      expect(detail).toContain(verb);
      expect(detail).toMatch(/lose|lost/);
      expect(detail.includes('your rules')).toBe(['context', 'session-rules'].includes(verb));
    },
  );

  it('explains why install leaves a removed hook out when it raises limits', async () => {
    const settings = lastReleaseInstall();
    delete settings.hooks.PostToolUse;
    writeSettings(claudeFile(), settings);
    expect(await check()).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/hooks missing for .*busy computer/),
      fix: expect.stringMatching(/hippo hook install claude-code.*removed/),
    });
  });

  it('names Claude Code once for missing hooks and old limits', async () => {
    const settings = lastReleaseInstall();
    delete settings.hooks.PostToolUse;
    writeSettings(claudeFile(), settings);
    expect((await check())?.detail.match(/Claude Code:/g)).toHaveLength(1);
  });

  it('asks for settings repair before install when an event is not a list', async () => {
    const { hooks } = lastReleaseInstall();
    writeSettings(claudeFile(), { hooks: { ...hooks, PostToolUse: {} } });
    expect(await check()).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('not a JSON object hippo can merge into'),
      fix: expect.stringMatching(/fix .*then run .*hippo hook install claude-code/),
    });
  });

  it.each([
    ['hooks that are a text', { hooks: 'hippo context --pinned-only' }],
    ['a handler that is null', { hooks: { UserPromptSubmit: [null, { hooks: [null] }] } }],
  ])('reads a settings file with %s without an error', async (_name, settings) => {
    writeSettings(claudeFile(), settings);
    expect((await check())?.status).toBe('warn');
  });
});

describe('the commands that raise old limits', () => {
  it('keeps the setup sentence separate from added hooks', async () => {
    const hook = { type: 'command', command: 'hippo session-end', timeout: 5 };
    writeSettings(claudeFile(), { hooks: { SessionEnd: [{ hooks: [hook] }] } });
    const r = await runCliAs(['setup', '--no-schedule', '--no-learn'], { cwd: env.home, env: process.env });
    expect(r.stdout).toMatch(/StopFailure \(stop-failure\) -> .*\n\s*claude-code\s+Raised the time limits/);
  });

  it.each([
    [['hook', 'install', 'claude-code']],
    [['init', '--no-schedule', '--no-learn']],
    [['setup', '--no-schedule', '--no-learn']],
  ])('%j says so once', async (args) => {
    writeSettings(claudeFile(), lastReleaseInstall());
    const run = async (): Promise<string> => {
      const r = await runCliAs(args, { cwd: env.home, env: process.env });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const first = await run();
    expect(first).toContain('Raised the time limits');
    expect(first).not.toMatch(/claude-code +already configured/);
    expect(limitsIn(claudeFile())).toContain('UserPromptSubmit context 15');
    expect(await run()).not.toContain('Raised the time limits');
  });
});
