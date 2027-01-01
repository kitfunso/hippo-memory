// Pins the whole settings.json the Claude Code installer leaves behind, from a legacy file and from nothing, so splitting installJsonHooks cannot reorder or drop an entry.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { JsonValue } from '../../src/base/util/json.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { undeclaredFlags, type VerbFlags } from '../../src/surface/cli/flags.js';
import { HOOKS } from '../../src/surface/hooks-install/rules/hook-blocks.js';
import { installJsonHooks } from '../../src/surface/hooks-install/json-hooks.js';
import { resolveJsonHookPaths } from '../../src/surface/hooks-install/json-hooks.js';
import { installOpencodePlugin } from '../../src/surface/hooks-install/opencode.js';
import { resolveOpencodePluginPath } from '../../src/surface/hooks-install/opencode.js';
import { jsonHookPathsOn } from '../../src/surface/hooks-install/rules/json-hooks.js';
import { hippoCommand } from '../../src/surface/hooks-install/rules/mcp-config.js';
import { planCodexHooks } from '../../src/surface/hooks-install/rules/codex-hooks.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { noClaudeOnPath } from '../_helpers/fake-claude.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

let env: FakeHomeHandle;

beforeEach(() => {
  env = withFakeHome('hippo-hooks-shape-');
  // The installer asks the claude on PATH for its version; a developer's own must not answer.
  noClaudeOnPath();
});

afterEach(() => {
  env.cleanup();
});

/** Settings with the fake home folded to `~` and separators unified, so the shape reads the same on every OS. */
function settingsAsWritten(file: string): string {
  const raw = fs.readFileSync(file, 'utf8');
  return raw.split(JSON.stringify(env.home).slice(1, -1)).join('~').replace(/\\\\/g, '/');
}

/** Every JSON string in a hooks file that runs hippo, whatever key holds it, so a new hook form is covered unnamed. */
function hippoCommandsIn(file: string): string[] {
  const strings = [...fs.readFileSync(file, 'utf8').matchAll(/"(?:[^"\\]|\\.)*"/g)].map((m) =>
    String(JSON.parse(m[0])),
  );
  return strings.filter((text) => /^hippo(\.cmd)? /.test(text));
}

/** The hippo lines the plugin's exec-form hooks run: scripts/hook.mjs starts `hippo` with the args after the script. */
function pluginHippoLines(file: string): string[] {
  // SAFETY: the plugin's hooks.json is a checked-in file; claude-code-plugin-hooks.test.ts fails if its shape differs.
  const { hooks } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    hooks: Record<string, { hooks: { args?: string[] }[] }[]>;
  };
  return Object.values(hooks).flatMap((groups) =>
    groups.flatMap((g) => g.hooks.map((h) => ['hippo', ...(h.args ?? []).slice(1)].join(' '))),
  );
}

/** A hook line as argv: cut at the first shell operator, then split on spaces outside quotes. */
function hookArgv(line: string): string[] {
  const command = line.split(/\s(?:2>|\|\||&&|<<<)/)[0];
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

describe('first-party hook command lines', () => {
  it('pass only flags their verb declares, so no hook hippo installs prints the ignored-flag warning', () => {
    for (const name of ['CODEX_HOME', 'COPILOT_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(name, '');
    const lines: string[] = [];
    for (const target of ['claude-code', 'codex', 'copilot', 'cursor'] as const) {
      const { settings } = resolveJsonHookPaths(target);
      expect(settings.startsWith(env.home)).toBe(true);
      installJsonHooks(target);
      lines.push(...hippoCommandsIn(settings));
    }
    lines.push(
      ...pluginHippoLines(
        path.resolve(__dirname, '..', '..', 'extensions', 'claude-code-plugin', 'hooks', 'hooks.json'),
      ),
    );
    installOpencodePlugin();
    const opencodePlugin = fs.readFileSync(resolveOpencodePluginPath(), 'utf8');
    for (const text of [...Object.values(HOOKS).map((hook) => hook.content), opencodePlugin]) {
      lines.push(...[...text.matchAll(/(?:^|\$`|\| )(hippo [^\n`]+)/gm)].map((m) => m[1]));
    }

    const rows: Record<string, { readonly flags: VerbFlags }> = COMMANDS;
    const verbs = new Set<string>();
    const ignored = lines.flatMap((line) => {
      const { command, flags } = parseArgs(['node', 'hippo', ...hookArgv(line).slice(1)]);
      verbs.add(command);
      const row = rows[command];
      return row
        ? undeclaredFlags(row.flags, Object.keys(flags)).map((flag) => `${line}: --${flag}`)
        : [`${line}: no such verb`];
    });

    expect(ignored).toEqual([]);
    expect([...verbs].sort()).toEqual([
      'capture',
      'capture-error',
      'compact-resume',
      'context',
      'last-sleep',
      'note-written',
      'post-compact',
      'pre-compact',
      'recall',
      'remember',
      'session-end',
      'session-rules',
      'stop-failure',
    ]);
  });
});

describe('installJsonHooks(claude-code) settings shape', () => {
  it('migrates a legacy file in one write and keeps the user hooks in place', () => {
    const { settings } = resolveJsonHookPaths('claude-code');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(
      settings,
      JSON.stringify({
        theme: 'dark',
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: 'hippo sleep' }] },
            { hooks: [{ type: 'command', command: 'echo user-stop' }] },
          ],
          SessionEnd: [
            { hooks: [{ type: 'command', command: 'hippo sleep --log-file "x.log"' }] },
            { hooks: [{ type: 'command', command: 'hippo capture --last-session --log-file "x.log"' }] },
          ],
          UserPromptSubmit: [
            {
              hooks: [
                { type: 'command', command: 'hippo context --pinned-only --format additional-context', timeout: 5 },
              ],
            },
          ],
        },
      }),
      'utf8',
    );

    const first = installJsonHooks('claude-code');
    expect({ ...first, settingsPath: path.relative(env.home, first.settingsPath).replace(/\\/g, '/') })
      .toMatchInlineSnapshot(`
        {
          "claudeTooOld": null,
          "installedCaptureError": true,
          "installedCompactResume": true,
          "installedNoteWritten": true,
          "installedPostCompact": true,
          "installedPreCompact": true,
          "installedReplySave": true,
          "installedSessionEnd": true,
          "installedSessionRules": true,
          "installedSessionStart": true,
          "installedStopFailure": true,
          "installedUserPromptSubmit": false,
          "invalidJson": false,
          "leftOut": [],
          "migratedFromStop": true,
          "migratedLegacySessionEnd": true,
          "migratedPinnedInjectRecent": true,
          "migratedSplitSessionEnd": true,
          "raisedLimits": true,
          "settingsPath": ".claude/settings.json",
          "target": "claude-code",
        }
      `);
    expect(settingsAsWritten(settings)).toMatchInlineSnapshot(`
      "{
        "theme": "dark",
        "hooks": {
          "Stop": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "echo user-stop"
                }
              ]
            },
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-end --turn --runtime claude-code --log-file \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30,
                  "async": true
                }
              ]
            }
          ],
          "UserPromptSubmit": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo context --pinned-only --include-recent 5 --format additional-context",
                  "timeout": 15
                }
              ]
            }
          ],
          "SessionEnd": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-end --log-file \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "SessionStart": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo last-sleep --path \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30
                }
              ]
            },
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-rules",
                  "timeout": 30
                }
              ]
            },
            {
              "matcher": "compact",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo compact-resume",
                  "timeout": 30
                }
              ]
            }
          ],
          "PreCompact": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo pre-compact --log-file \\"~/.hippo/logs/pre-compact.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostCompact": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo post-compact --log-file \\"~/.hippo/logs/pre-compact.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostToolUseFailure": [
            {
              "matcher": ".*",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo capture-error",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostToolUse": [
            {
              "matcher": "Edit|Write|MultiEdit",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo note-written --log-file \\"~/.hippo/logs/note-written.log\\"",
                  "timeout": 30,
                  "if": "Write(//**/projects/*/memory/*.md)"
                },
                {
                  "type": "command",
                  "command": "hippo note-written --log-file \\"~/.hippo/logs/note-written.log\\"",
                  "timeout": 30,
                  "if": "Edit(//**/projects/*/memory/*.md)"
                }
              ]
            }
          ],
          "StopFailure": [
            {
              "matcher": "rate_limit",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo stop-failure",
                  "timeout": 30
                }
              ]
            }
          ]
        }
      }
      "
    `);

    const before = fs.readFileSync(settings, 'utf8');
    const second = installJsonHooks('claude-code');
    expect(Object.entries(second).filter(([, v]) => v === true)).toEqual([]);
    expect(fs.readFileSync(settings, 'utf8')).toBe(before);
  });

  it('reports invalid JSON without writing, and builds a fresh file from nothing', () => {
    const { settings } = resolveJsonHookPaths('claude-code');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ not json', 'utf8');
    expect(installJsonHooks('claude-code').invalidJson).toBe(true);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{ not json');

    fs.rmSync(path.dirname(settings), { recursive: true, force: true });
    installJsonHooks('claude-code');
    expect(settingsAsWritten(settings)).toMatchInlineSnapshot(`
      "{
        "hooks": {
          "SessionEnd": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-end --log-file \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "SessionStart": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo last-sleep --path \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30
                }
              ]
            },
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-rules",
                  "timeout": 30
                }
              ]
            },
            {
              "matcher": "compact",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo compact-resume",
                  "timeout": 30
                }
              ]
            }
          ],
          "UserPromptSubmit": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo context --pinned-only --include-recent 5 --format additional-context",
                  "timeout": 15
                }
              ]
            }
          ],
          "Stop": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo session-end --turn --runtime claude-code --log-file \\"~/.hippo/logs/claude-code-sleep.log\\"",
                  "timeout": 30,
                  "async": true
                }
              ]
            }
          ],
          "PreCompact": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo pre-compact --log-file \\"~/.hippo/logs/pre-compact.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostCompact": [
            {
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo post-compact --log-file \\"~/.hippo/logs/pre-compact.log\\"",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostToolUseFailure": [
            {
              "matcher": ".*",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo capture-error",
                  "timeout": 30
                }
              ]
            }
          ],
          "PostToolUse": [
            {
              "matcher": "Edit|Write|MultiEdit",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo note-written --log-file \\"~/.hippo/logs/note-written.log\\"",
                  "timeout": 30,
                  "if": "Write(//**/projects/*/memory/*.md)"
                },
                {
                  "type": "command",
                  "command": "hippo note-written --log-file \\"~/.hippo/logs/note-written.log\\"",
                  "timeout": 30,
                  "if": "Edit(//**/projects/*/memory/*.md)"
                }
              ]
            }
          ],
          "StopFailure": [
            {
              "matcher": "rate_limit",
              "hooks": [
                {
                  "type": "command",
                  "command": "hippo stop-failure",
                  "timeout": 30
                }
              ]
            }
          ]
        }
      }
      "
    `);
  });
});

describe('installOpencodePlugin beside an opencode.json that is not strict JSON', () => {
  it('asks for a repair only when the file can hold the block an old hippo wrote', () => {
    const config = path.join(env.home, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '{\n  // OpenCode allows comments\n  "model": "a/b"\n}\n');
    expect(installOpencodePlugin().jsonRepairFailed).toBe(false);
    fs.writeFileSync(config, '{ // old\n "hooks": { "SessionEnd": [{ "command": "hippo sleep" }] } }\n');
    expect(installOpencodePlugin().jsonRepairFailed).toBe(true);
  });
});

it('gives agents only commands that every shell can read, sh and PowerShell too', () => {
  for (const [agent, hook] of Object.entries(HOOKS)) expect(hook.content, agent).not.toContain('<<<');
});

it('gives the two Codex compaction hooks 30 seconds, since Codex ties trust to the entry', () => {
  const write = JSON.stringify(planCodexHooks('hooks.json', {}).write);
  const { hooks } = JSON.parse(write);
  expect([hooks.PreCompact[0].hooks[0].timeout, hooks.PostCompact[0].hooks[0].timeout]).toEqual([30, 30]);
});

describe("Cursor's hooks.json", () => {
  const turn = (timeout: number) => ({ command: `${hippoCommand()} session-end --turn --runtime cursor`, timeout });
  const FILE = {
    version: 1,
    hooks: {
      beforeSubmitPrompt: [turn(15)],
      afterAgentResponse: [turn(30)],
      preCompact: [{ command: `${hippoCommand()} pre-compact --runtime cursor`, timeout: 30 }],
    },
  };
  const settings = (): string => path.join(env.home, '.cursor', 'hooks.json');
  const written = (): JsonValue => JSON.parse(fs.readFileSync(settings(), 'utf8'));
  const hippo = async (...args: string[]): Promise<string> => {
    const r = await runCliAs(args, { cwd: env.home, env: process.env });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

  it('is in the user profile, where Cursor looks, also when a shell sets another HOME', () => {
    const homes = { home: '/profile', env: { HOME: '/shell' } };
    expect(jsonHookPathsOn('cursor', homes).settings).toBe(path.join('/profile', '.cursor', 'hooks.json'));
  });

  it('gets the three hooks once, and a removed one back only with --force', async () => {
    await hippo('hook', 'install', 'cursor');
    expect(written()).toEqual(FILE);
    const first = fs.readFileSync(settings(), 'utf8');
    expect(await hippo('hook', 'install', 'cursor')).toContain("hippo's Cursor hooks already in");
    expect(fs.readFileSync(settings(), 'utf8')).toBe(first);

    const without = { ...FILE, hooks: { ...FILE.hooks, beforeSubmitPrompt: [] } };
    fs.writeFileSync(settings(), JSON.stringify(without));
    expect(await hippo('hook', 'install', 'cursor')).toContain('Left out the `beforeSubmitPrompt: ');
    expect(written()).toEqual(without);
    await hippo('hook', 'install', 'cursor', '--force');
    expect(written()).toEqual(FILE);
  });

  it.each([
    ['is not JSON', '{"version": 1,'],
    ['has another version', '{"version": 2, "hooks": {}}'],
    ['has hooks that are no object', '{"version": 1, "hooks": []}'],
    ['has an event that is no list', '{"version": 1, "hooks": {"preCompact": {}}}'],
  ])('is left as it is when it %s, and the person is told', async (_name, text) => {
    fs.mkdirSync(path.dirname(settings()), { recursive: true });
    fs.writeFileSync(settings(), text);
    expect(await hippo('hook', 'install', 'cursor')).toContain('is not a version 1 hooks file');
    expect(fs.readFileSync(settings(), 'utf8')).toBe(text);
  });

  it("is written by setup where Cursor is, also with hippo's plugin on in Claude Code, and not by a dry run", async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    fs.mkdirSync(path.join(env.home, '.cursor'));
    fs.mkdirSync(path.join(env.home, '.claude'));
    const plugin = JSON.stringify({ enabledPlugins: { 'hippo-memory@hippo-memory': true } });
    fs.writeFileSync(path.join(env.home, '.claude', 'settings.json'), plugin);
    expect(await hippo('setup', '--dry-run')).toContain(`[dry-run] would install hooks in ${settings()}`);
    expect(fs.existsSync(settings())).toBe(false);
    expect(await hippo('setup', '--no-schedule', '--no-learn')).toContain(
      'beforeSubmitPrompt, afterAgentResponse, preCompact',
    );
    expect(written()).toEqual(FILE);
  });
});
