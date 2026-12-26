import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readJsonFile,
  resolveJsonHookPaths,
  uninstallJsonHooks,
  writeSettingsFile,
} from '../../src/entry/json-hooks.js';
import { isJsonObjectLiteral, type JsonObject } from '../../src/base/util/json.js';
import { arr, forAll, int } from '../_helpers/property.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { withFakeHome } from '../_helpers/with-fake-home.js';

afterEach(() => vi.restoreAllMocks());

const EVENTS = ['SessionEnd', 'UserPromptSubmit', 'PreCompact', 'Stop'] as const;
type HookEvent = (typeof EVENTS)[number];
const HIPPO = {
  SessionEnd: 'hippo sleep --log ~/.hippo/sleep.log',
  UserPromptSubmit: 'hippo context --pinned-only --include-recent 5 --format additional-context',
  PreCompact: 'hippo pre-compact',
  Stop: 'hippo sleep',
} satisfies Record<HookEvent, string>;
const USER = [
  'node ~/hooks/redact.js',
  'echo bye; hippo sleep-report-of-mine',
  'say hippo sleep',
  './backup.sh && hippo sleep',
];

const handler = (command: string): JsonObject => ({ type: 'command', command });
const commandOf = (event: HookEvent, pick: number): string => (pick === 0 ? HIPPO[event] : USER[pick - 1]!);
const group = (commands: readonly string[]): JsonObject => ({ hooks: commands.map(handler) });

describe('uninstall through the json-hooks entry', () => {
  it("removes hippo's handlers and keeps every user handler in its own group, however the two share groups", async () => {
    const groups = arr(arr(arr(int(0, USER.length), 1, 3), 0, 2), EVENTS.length, EVENTS.length);
    await forAll(204, 8, groups, (perEvent) => {
      const home = withFakeHome('hippo-uninstall-');
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const drawn = perEvent.map((picks, i) => (i === 0 ? [[0, 1], ...picks] : picks));
        const before: JsonObject = {};
        const after: JsonObject = {};
        EVENTS.forEach((event, i) => {
          const commands = drawn[i]!.map((picks) => picks.map((p) => commandOf(event, p)));
          if (commands.length === 0) return;
          before[event] = commands.map(group);
          const kept = commands.map((c) => c.filter((command) => command !== HIPPO[event])).filter((c) => c.length > 0);
          if (kept.length > 0) after[event] = kept.map(group);
        });
        const { settings } = resolveJsonHookPaths('claude-code');
        writeSettingsFile(settings, { theme: 'dark', hooks: before });
        uninstallJsonHooks('claude-code');
        const read = readJsonFile(settings);
        const hooks = isJsonObjectLiteral(read) ? read['hooks'] : undefined;
        const same = JSON.stringify(hooks ?? {}) === JSON.stringify(after);
        expect(same ? 'kept every user handler' : 'took a user handler').toBe('kept every user handler');
      } finally {
        vi.unstubAllEnvs();
        home.cleanup();
      }
    });
  });
});

describe('hippo hook install and uninstall in an AGENTS.md', () => {
  const rules = '\n# Rules\n\n\nTwo blank lines above.\n';

  it.each([
    ['LF', rules],
    ['CRLF', rules.replaceAll('\n', '\r\n')],
  ])('keep the text and the %s line ends of the user', async (_ends, text) => {
    const home = withFakeHome('hippo-agents-md-');
    try {
      const file = path.join(home.home, 'AGENTS.md');
      const hook = async (verb: string): Promise<string> => {
        const r = await runCliAs(['hook', verb, 'cursor'], { cwd: home.home, env: process.env });
        expect(r.status, r.stderr).toBe(0);
        return fs.readFileSync(file, 'utf8');
      };
      fs.writeFileSync(file, text);
      for (const installed of [await hook('install'), await hook('install')]) {
        expect(installed.startsWith(text)).toBe(true);
        expect(new Set(installed.match(/\r?\n/g))).toEqual(new Set(text.match(/\r?\n/g)));
      }
      expect(await hook('uninstall')).toBe(text);
    } finally {
      vi.unstubAllEnvs();
      home.cleanup();
    }
  });
});
