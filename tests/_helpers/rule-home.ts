// A throwaway home, project and global store for tests of the rule page's checks, with the fake
// `claude` on PATH. Call inside a test or beforeEach, and vi.unstubAllEnvs() after each.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { readRulePage } from '../../src/infra/rule-page-file.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from './fake-claude.js';
import { makeRoot } from './make-root.js';
import { runCliAs } from './run-cli-as.js';

export const PUSH_QUOTE = 'never push straight to main';
export const DONE_QUOTE = 'be careful before you say done';
export const PUSH_RULE = 'Never push straight to main.';
export const DONE_RULE = 'Be careful before saying work is done.';

const PUSH_COMMAND = 'git\\s+push\\b[^\\n]*\\bmain\\b';

/** The answer the writer call gives for a rule that a check can hold. */
export const pushCheck = (n: number, over: Record<string, JsonValue> = {}) => ({
  n,
  check: { in: 'commands', find: PUSH_COMMAND },
  breaks: { commands: ['git push origin main'] },
  keeps: { commands: ['git push origin fix/alder'] },
  ...over,
});

export const noCheck = (n: number) => ({ n, check: null });

export const claudeSays = (result: JsonValue): FakeAnswer => ({
  stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(result) }),
});

export interface RuleHome {
  readonly dir: string;
  readonly home: string;
  readonly global: string;
  /** A project with a name and no store of its own. */
  readonly project: string;
  /** What the fake `claude` answers from now on: one rule line for each typed quote. */
  readonly answers: (checks: FakeAnswer | undefined, extra?: FakeAnswer) => void;
  /** A Claude Code session of the project in which the user typed `texts`. */
  readonly typed: (name: string, texts: readonly string[], day?: string) => void;
  /** The stdin of each call to the fake, in order. */
  readonly calls: () => string[];
  /** `hippo rules <args>` from the project. */
  readonly rules: (...args: string[]) => ReturnType<typeof runCliAs>;
  readonly page: () => RulePage;
  /** `hippo <args>` from the project. */
  readonly hippo: (...args: string[]) => ReturnType<typeof runCliAs>;
  /** The Stop commands in Claude Code's settings. */
  readonly stopCommands: () => string[];
}

interface Settings {
  readonly hooks?: { readonly Stop?: readonly { readonly hooks: readonly { command: string }[] }[] };
}

const RULES = new Map([
  [PUSH_QUOTE, PUSH_RULE],
  [DONE_QUOTE, DONE_RULE],
]);

export function ruleHome(): RuleHome {
  const dir = fs.realpathSync(makeRoot('rule-checks', { init: false }));
  const home = path.join(dir, 'home');
  const global = makeRoot('rule-checks-global');
  const project = path.join(dir, 'alder');
  for (const folder of [home, path.join(project, '.git')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(project, '.hippo-project.json'), JSON.stringify({ id: 'alder' }));
  const record = fakeClaudeOnPath(dir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  vi.stubEnv('HIPPO_HOME', global);
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
  const typedQuotes: string[] = [];
  let next: [FakeAnswer | undefined, FakeAnswer] = [undefined, {}];
  const write = (): void => {
    const [checks, extra] = next;
    const notes = typedQuotes.map((quote) => ({
      rule: RULES.get(quote) ?? `Rule: ${quote}`,
      applies: 'always',
      date: '2026-12-01',
      quote,
    }));
    const lines = typedQuotes.map((quote, i) => ({
      rule: RULES.get(quote) ?? `Rule: ${quote}`,
      from: [i + 1],
      project: null,
    }));
    fakeClaudeAnswers(dir, {
      ...claudeSays(notes),
      join: claudeSays(lines),
      // Each note stays under its own line.
      noteCheck: claudeSays(typedQuotes.map((_, i) => ({ notes: [i + 1], line: i + 1 }))),
      ...(checks && { checks }),
      ...extra,
    });
  };
  return {
    dir,
    home,
    global,
    project,
    answers: (checks, extra = {}) => {
      next = [checks, extra];
      write();
    },
    typed: (name, texts, day = '2026-12-01') => {
      for (const text of texts) if (!typedQuotes.includes(text)) typedQuotes.push(text);
      const folder = path.join(home, '.claude', 'projects', 'p');
      fs.mkdirSync(folder, { recursive: true });
      const lines = texts.map((content, i) =>
        JSON.stringify({
          type: 'user',
          timestamp: `${day}T10:${String(i).padStart(2, '0')}:00.000Z`,
          sessionId: name,
          cwd: project,
          message: { role: 'user', content },
        }),
      );
      fs.writeFileSync(path.join(folder, `${name}.jsonl`), `${lines.join('\n')}\n`);
      write();
    },
    calls: () =>
      fs.existsSync(record)
        ? fs
            .readFileSync(record, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((one) => JSON.parse(one).stdin)
        : [],
    rules: (...args) => runCliAs(['rules', ...args], { cwd: project }),
    hippo: (...args) => runCliAs(args, { cwd: project }),
    stopCommands: () => {
      const file = path.join(home, '.claude', 'settings.json');
      if (!fs.existsSync(file)) return [];
      const settings: Settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      return (settings.hooks?.Stop ?? []).flatMap((group) => group.hooks.map((h) => h.command));
    },
    page: () => {
      const file = readRulePage(global);
      if (file.kind !== 'page') throw new Error(`no page on file: ${file.kind}`);
      return file.page;
    },
  };
}
