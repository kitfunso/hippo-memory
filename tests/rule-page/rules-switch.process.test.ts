// The switch of automatic rule pages: `hippo rules on` and `off`, who pays, and the chat start that tells or asks.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import type { RuleBook } from '../../src/domain/rule-page/book.js';
import type { Line, RulePage } from '../../src/domain/rule-page/page.js';
import { cleanPersonFiles } from '../../src/infra/files/person-files.js';
import {
  oldPagePath,
  readRuleBook,
  rulePagesPath,
  takeRulePageLock,
  writeRuleBook,
} from '../../src/infra/rule-page-file.js';
import { personFileStore } from '../../src/surface/open-store.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, noClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot } from '../_helpers/make-root.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const BUILT = '2026-12-05T12:00:00.000Z';
const READ_TO = '2026-12-02T10:00:00.000Z';
const NOW = '2026-12-10T12:00:00.000Z';
const LATER = '2026-12-11T12:00:00.000Z';
// 20 days after the build.
const OLD_AGE = '2026-12-25T12:00:00.000Z';

const NO_HOOK = 'No session-start hook is set, so no session gets the page yet: run hippo hook install claude-code';
const NOT_A_PLAN =
  'Claude Code is not signed in with a Claude plan, so automatic stays off. hippo rules build works with your key.';
const TOLD =
  'hippo now builds your rule page by itself after a chat, from what you type. ' +
  'It uses a few small Sonnet calls on your Claude plan. Stop it: hippo rules off';
const FIRST_READ = 'The first time it reads your last 30 days and uses more.';
const TOLD_FIRST = `${TOLD} ${FIRST_READ}`;
const ASK =
  'Ask the user one time, before you start on their request: "Shall hippo build your rule page by itself after ' +
  'a chat? It uses your Claude plan." On yes run: hippo rules on. On no, or with no answer, run nothing.';
const STALE = 'hippo: your rule page is 20 days old. Refresh it: hippo rules build';
const OLD_NOTICE =
  'hippo: each project now has a rule page of its own, and your old page is not used any more. ' +
  'Make the new pages once: hippo rules build';

let dir: string;
let home: string;
let global: string;
let cwd: string;
let record: string;

const plan = (subscriptionType?: string): JsonObject => ({
  loggedIn: true,
  authMethod: 'claude.ai',
  email: 'someone@example.com',
  ...(subscriptionType !== undefined && { subscriptionType }),
});
const says = (status: JsonValue, exit = 0): FakeAnswer => ({ stdout: JSON.stringify(status), exit });
const login = (auth: FakeAnswer): void => fakeClaudeAnswers(dir, { auth });

beforeEach(() => {
  dir = fs.realpathSync.native(makeRoot('rules-switch', { init: false }));
  home = path.join(dir, 'home');
  global = fs.realpathSync.native(makeRoot('rules-switch-global'));
  cwd = path.join(dir, 'bare');
  for (const folder of [home, path.join(cwd, '.git')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.hippo-project.json'), JSON.stringify({ id: 'bare' }));
  record = fakeClaudeOnPath(dir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
  vi.stubEnv('HIPPO_HOME', global);
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_FAKE_NOW', NOW);
  login(says(plan('pro')));
});

/** The arguments of each start of the fake `claude`. */
const asked = (): string[][] =>
  fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .split('\n')
        .filter((row) => row !== '')
        .map((row): string[] => JSON.parse(row).argv)
    : [];

afterEach(() => {
  vi.unstubAllEnvs();
  // No command of this file makes a model call.
  expect(asked().filter((argv) => argv.includes('-p'))).toEqual([]);
});

const line = (n: number, text: string): Line => ({ n, text, project: null, from: [n] });
const TWO = [line(1, 'Give the answer first.'), line(2, 'Use short words.')];

const pageOf = (lines: readonly Line[] = TWO): RulePage => ({
  version: 1,
  readTo: READ_TO,
  nextId: 9,
  notes: [],
  page: { builtAt: BUILT, joinedTo: READ_TO, lines },
  dropped: [],
});

const NO_PLAN =
  'Automatic: off, because hippo found no login with a Claude plan. You can still build: hippo rules build';
const ON = 'Automatic: on. hippo changes the page after a chat.';
const STOPPED = `${ON} The last run stopped on 10 Dec: `;
const stoppedBy = (why: string) => ({ since: BUILT, stopped: { at: NOW, why } });

type Auto = RuleBook['auto'];

function seed(auto?: Auto, pages: RuleBook['pages'] = { bare: pageOf() }): void {
  const readTo = Object.keys(pages).length > 0 ? READ_TO : null;
  const builtAt = readTo === null ? null : BUILT;
  writeRuleBook(global, { version: 2, pages, nextLine: 100, readTo, builtAt, ...(auto !== undefined && { auto }) });
}

const writeOld = (): void => fs.writeFileSync(oldPagePath(global), JSON.stringify(pageOf()));
const bytesOf = (file: string): string | null => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const bytes = (): string | null => bytesOf(rulePagesPath(global));

function onDisk(): RuleBook {
  const file = readRuleBook(global);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

const rules = (...args: string[]) => hippoRun(['rules', ...args], { cwd, env: process.env });

function ok(...args: string[]): string {
  const r = rules(...args);
  expect([args, r.stderr, r.status]).toEqual([args, '', 0]);
  return r.stdout;
}

const config = (value: JsonObject): void => fs.writeFileSync(path.join(global, 'config.json'), JSON.stringify(value));
const noSaving = (): void => config({ capture: { userMessages: false } });
const rulesOff = (): void => config({ pinnedInject: { enabled: false } });
const shared = (): void => config({ sharedStore: true });
const tenant = (): void => void vi.stubEnv('HIPPO_TENANT', 'other');
const readOnly = (): void => void vi.stubEnv('HIPPO_READ_ONLY', '1');
const garbage = (): void => fs.writeFileSync(rulePagesPath(global), 'not json');

describe('hippo rules on', () => {
  const ON = { since: NOW };
  const ON_ANY = { since: NOW, anyLogin: true };

  it.each([
    ['pro', 'pro', ON],
    ['max', 'max', ON],
    ['team', 'team', ON],
    ['enterprise', 'enterprise', ON_ANY],
    ['no plan name', undefined, ON_ANY],
    ['an unknown plan name', 'ultra', ON_ANY],
  ])('turns on with a claude.ai login: %s', (_name, subscription, auto) => {
    login(says(plan(subscription)));
    const out = ok('on');
    expect(out).toBe(`Automatic is on, from your next message.\n${NO_HOOK}\n`);
    expect(onDisk().auto).toEqual(auto);
    expect(out + bytes()).not.toContain('example.com');
  });

  const answers = (answer: FakeAnswer) => (): void => login(answer);
  it.each([
    ['an API key', answers(says({ loggedIn: true, authMethod: 'api_key' })), NOT_A_PLAN],
    ['Bedrock or Vertex', answers(says({ loggedIn: true, authMethod: 'third_party' })), NOT_A_PLAN],
    ['an OAuth token', answers(says({ loggedIn: true, authMethod: 'oauth_token' })), NOT_A_PLAN],
    ['no login', answers(says({ loggedIn: false, authMethod: 'none' }, 1)), NOT_A_PLAN],
    ['a plan answer with exit 1', answers(says(plan('pro'), 1)), NOT_A_PLAN],
    [
      'an answer that is not JSON',
      answers({ stdout: '{"loggedIn": true, "email": "someone@example.com",' }),
      NOT_A_PLAN,
    ],
    ['no answer in 10 seconds', answers({ hang: true }), NOT_A_PLAN],
    ['a key beside a plan login', (): void => void vi.stubEnv('ANTHROPIC_API_KEY', 'test-key'), NOT_A_PLAN],
    ['no claude', noClaudeOnPath, 'claude was not found'],
  ])('refuses with %s and leaves the file', (_name, arrange, said) => {
    seed('off');
    const before = bytes();
    arrange();
    const r = rules('on');
    expect([r.status, r.stdout]).toEqual([1, '']);
    expect(r.stderr).toContain(said);
    expect(r.stderr).not.toContain('example.com');
    expect(bytes()).toBe(before);
  });

  it('asks who pays with exactly these arguments', () => {
    ok('on');
    expect(asked()).toEqual([
      ['--setting-sources', 'project', '--settings', '{"disableAllHooks":true}', 'auth', 'status', '--json'],
    ]);
  });

  it('keeps since when it is on already, and takes the login that pays now', () => {
    ok('on');
    fs.mkdirSync(path.join(home, '.claude'));
    const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'hippo session-rules' }] }] };
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks }));
    vi.stubEnv('HIPPO_FAKE_NOW', LATER);
    login(says(plan()));
    expect(ok('on')).toBe('Automatic is on already.\n');
    expect(onDisk().auto).toEqual({ since: NOW, anyLogin: true });
    login(says(plan('max')));
    ok('on');
    expect(onDisk().auto).toEqual({ since: NOW });
  });

  it('keeps what a run left, when it is on already', () => {
    const left = {
      read: [BUILT],
      calls: { day: '2026-12-09', n: 7 },
      stopped: { at: BUILT, why: 'no plan' },
    };
    seed({ since: BUILT, anyLogin: true, ...left });
    ok('on');
    expect(onDisk().auto).toEqual({ since: BUILT, ...left });
  });

  it.each([
    ['another tenant', tenant, 'default tenant'],
    ['a shared global store', shared, 'global store is shared'],
    ['saving off', noSaving, 'capture.userMessages is false'],
    ['rules off', rulesOff, 'pinnedInject.enabled is false'],
  ])('is refused as a build is, with %s', (_name, arrange, said) => {
    seed('off');
    arrange();
    const before = bytes();
    const r = rules('on');
    expect([r.status, bytes(), asked()]).toEqual([1, before, []]);
    expect(r.stderr).toContain(said);
  });

  it.each([
    ['a file that hippo cannot read', garbage, 'Delete it with: hippo rules forget'],
    ['read-only', readOnly, 'read-only'],
  ])('and off are refused with %s', (_name, arrange, said) => {
    seed('off');
    arrange();
    const before = bytes();
    for (const word of ['on', 'off']) {
      const r = rules(word);
      expect([word, r.status, bytes()]).toEqual([word, 1, before]);
      expect(r.stderr).toContain(said);
    }
  });
});

describe('hippo rules off', () => {
  const STAYS = 'Automatic is off. Your pages stay.\n';
  const GONE = 'Automatic is off.\n';

  it.each([
    ['no file', (): void => {}, GONE],
    ['told-next', (): void => seed('told-next'), STAYS],
    ['on', (): void => seed({ since: NOW }), STAYS],
    ['on, with no Claude Code', (): void => (seed({ since: NOW }), noClaudeOnPath()), STAYS],
    ['another tenant', (): void => (seed('ask-next'), tenant()), STAYS],
    ['a shared global store', (): void => (seed(), shared()), STAYS],
    ['saving off', (): void => (seed({ since: NOW }), noSaving()), STAYS],
    ['an old page and no new one', writeOld, GONE],
  ])('turns off from %s and keeps the pages', (_name, arrange, said) => {
    arrange();
    const before = readRuleBook(global);
    const old = bytesOf(oldPagePath(global));
    expect(ok('off')).toBe(said);
    const { pages, nextLine } = before.kind === 'book' ? before.book : { pages: {}, nextLine: 1 };
    expect(onDisk()).toMatchObject({ auto: 'off', pages, nextLine });
    expect(bytesOf(oldPagePath(global))).toBe(old);
    expect(asked()).toEqual([]);
  });
});

describe('the switch and the other writers of the pages', () => {
  const SINCE = { since: BUILT, anyLogin: true } as const;

  async function forgetTold(): Promise<void> {
    const store = await personFileStore(global, 'default');
    cleanPersonFiles({ folder: global, tenantId: 'default', names: ['Told'], store });
    expect(bytes()).not.toContain('Ask Told');
  }

  it.each([
    ['build', SINCE, (): void => void ok('build')],
    ['drop', SINCE, (): void => void ok('drop', '1')],
    ['hippo forget --person', SINCE, forgetTold],
    // The state holds the name of this person.
    ['hippo forget --person', 'told-next' as const, forgetTold],
  ])('%s keeps %j', async (_name, auto, run) => {
    seed(auto, { bare: pageOf([line(1, 'Ask Told first.')]) });
    const before = bytes();
    await run();
    expect(bytes()).not.toBe(before);
    expect(onDisk().auto).toEqual(auto);
  });

  it('T24 forget --person waits for the lock, then cleans the pages', async () => {
    seed(SINCE, { bare: pageOf([line(1, 'Ask Told first.')]) });
    const { take } = takeRulePageLock(global);
    if (take.kind !== 'taken') throw new Error(`no lock: ${take.kind}`);
    const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      take.lock.release();
      return 'timed-out';
    });
    await forgetTold();
    wait.mockRestore();
    take.lock.release();
  });

  it('T24 rules on asks who pays with the lock free, so a run can save meanwhile', async () => {
    const waitFile = path.join(dir, 'free');
    login({ ...says(plan('pro')), waitFile });
    const on = hippoRunAsync(['rules', 'on'], { cwd, env: process.env });
    await waitFor(() => asked().length > 0, { what: 'the question who pays', timeoutMs: 20_000 });
    const held = fs.existsSync(path.join(global, 'rule-pages.json.lock'));
    fs.writeFileSync(waitFile, '');
    await on;
    expect(held).toBe(false);
  });

  const emptied = (auto: NonNullable<Auto>): RuleBook => ({
    version: 2,
    pages: {},
    nextLine: 1,
    readTo: null,
    builtAt: null,
    auto,
  });

  it.each([
    ['on', SINCE, { since: NOW, anyLogin: true } as const],
    ['off', 'off' as const, 'off' as const],
    ['told-next', 'told-next' as const, 'told-next' as const],
    ['ask-next', 'ask-next' as const, 'ask-next' as const],
    ['no-plan', 'no-plan' as const, 'no-plan' as const],
  ])('forget keeps the switch that is %s, with no pages', (_name, auto, kept) => {
    seed(auto);
    writeOld();
    expect(ok('forget')).toBe(
      `Deleted your rule pages and their notes: ${rulePagesPath(global)}\nDeleted your old page: ${oldPagePath(global)}\n`,
    );
    expect(onDisk()).toEqual(emptied(kept));
    expect(fs.existsSync(oldPagePath(global))).toBe(false);
  });

  it('forget names no page when the file holds only the switch', () => {
    seed('off', {});
    expect(ok('forget')).toBe('No page yet, so nothing to delete.\n');
    expect(onDisk()).toEqual(emptied('off'));
  });

  it('forget turns a file that it cannot read into one that is off, and says so', () => {
    garbage();
    expect(ok('forget')).toBe(
      `Deleted your rule pages and their notes: ${rulePagesPath(global)}\nAutomatic is off. Start it: hippo rules on\n`,
    );
    expect(onDisk()).toEqual(emptied('off'));
  });

  it.each([
    ['on', SINCE, ON],
    ['off', 'off' as const, 'Automatic: off. Start it: hippo rules on'],
    ['ask-next', 'ask-next' as const, 'Automatic: off. Start it: hippo rules on'],
    ['told-next', 'told-next' as const, 'Automatic starts with your next chat.'],
    ['not looked yet', undefined, '  2  Use short words.'],
    ['no plan', 'no-plan' as const, NO_PLAN],
    ['a run at the daily limit', stoppedBy('300 calls today'), `${STOPPED}300 calls today`],
    ['a run with no plan', stoppedBy('no plan'), `${STOPPED}no plan`],
    ['a run with no login', stoppedBy('no login'), `${STOPPED}no login`],
  ])('ends hippo rules with the line for %s', (_name, auto, last) => {
    seed(auto);
    expect(ok().trimEnd().split('\n').at(-1)).toBe(last);
  });

  it.each([
    ['on', { since: NOW }],
    ['off', 'off'],
  ] as const)('%s changes no-plan as it changes each other state', (word, want) => {
    seed('no-plan');
    ok(word);
    expect(onDisk().auto).toEqual(want);
  });

  it('opens a page that only runs made, and says the day of the last change', () => {
    const page = { builtAt: NOW, joinedTo: null, lines: TWO };
    const ran: RulePage = { ...pageOf(), readTo: null, page };
    const auto = { since: BUILT, read: [BUILT] };
    writeRuleBook(global, { version: 2, pages: { bare: ran }, nextLine: 3, readTo: null, builtAt: null, auto });
    expect(ok()).toBe(
      `Your rules    2 lines, made 10 Dec\n  1  Give the answer first.\n  2  Use short words.\n${ON}\n`,
    );
  });

  it('keeps the first line of hippo rules with a switch and no page', () => {
    seed('off', {});
    expect(ok()).toBe('No page yet: hippo rules build\nAutomatic: off. Start it: hippo rules on\n');
  });
});

interface HookOutput {
  readonly systemMessage?: string;
  readonly hookSpecificOutput?: { readonly additionalContext: string };
}

const INPUT = JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' });

function hook(): HookOutput {
  const r = hippoRun(['session-rules'], { cwd, env: process.env, input: INPUT });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout === '' ? {} : JSON.parse(r.stdout);
}

// Runs in the hook's process: notes the state as the words leave, and can type `rules off` right there.
const AT_PRINT = `
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
  writeFileSync(process.env.SEEN, readFileSync(process.env.PAGES, 'utf8'));
  if (process.env.THEN_OFF) {
    execFileSync(process.execPath, [process.env.HIPPO, 'rules', 'off'], { env: { ...process.env, NODE_OPTIONS: '' } });
  }
  return write(...args);
};
`;

describe('the chat start', () => {
  it('tells a person one time, with no page and no rule yet, and turns automatic on', () => {
    seed('told-next', {});
    expect(hook()).toEqual({ systemMessage: TOLD });
    expect(onDisk().auto).toEqual({ since: NOW });
    expect(hook()).toEqual({});
  });

  it.each([
    ['an sdk-cli chat', (): void => void vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'sdk-cli')],
    ['the GitHub action', (): void => void vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'claude-code-github-action')],
    ['read-only', readOnly],
    ['saving off', noSaving],
    ['rules off', rulesOff],
    ['another tenant', tenant],
    ['a shared global store', shared],
  ])('neither tells nor asks, and keeps the state, in %s', (_name, arrange) => {
    arrange();
    for (const auto of ['told-next', 'ask-next'] as const) {
      seed(auto, {});
      const before = bytes();
      const out = hook();
      // Each chat start in a shared store has a line about privacy.
      const text = out.hookSpecificOutput?.additionalContext ?? '';
      expect([out.systemMessage, /rule page/.test(text), bytes()]).toEqual([undefined, false, before]);
    }
  });

  it.each(['claude-vscode', 'claude-desktop'])('tells through the agent in %s, which draws no hook line', (entry) => {
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', entry);
    seed('told-next', {});
    const first = hook();
    expect(first.systemMessage).toBeUndefined();
    expect(first.hookSpecificOutput?.additionalContext).toBe(
      `Tell the user this one time, as the first line of your reply, word for word: "${TOLD}"`,
    );
    expect(onDisk().auto).toEqual({ since: NOW });
    expect(hook()).toEqual({});
  });

  it('prints the line and keeps the state while the page lock is held', () => {
    seed('told-next');
    const { take } = takeRulePageLock(global);
    if (take.kind !== 'taken') throw new Error(`no lock: ${take.kind}`);
    try {
      expect(hook().systemMessage).toBe(TOLD);
    } finally {
      take.lock.release();
    }
    expect(onDisk().auto).toBe('told-next');
    expect(hook().systemMessage).toBe(TOLD);
  });

  it.each([
    ['moves it on', '', { since: NOW }],
    ['leaves the `rules off` that was typed meanwhile', '1', 'off'],
  ])('changes the state only after the print, and %s', (_name, thenOff, want) => {
    seed('told-next');
    const preload = path.join(dir, 'at-print.mjs');
    const seen = path.join(dir, 'seen.json');
    fs.writeFileSync(preload, AT_PRINT);
    vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
    vi.stubEnv('SEEN', seen);
    vi.stubEnv('PAGES', rulePagesPath(global));
    vi.stubEnv('HIPPO', HIPPO_BIN);
    vi.stubEnv('THEN_OFF', thenOff);
    expect(hook().systemMessage).toBe(TOLD);
    expect(JSON.parse(fs.readFileSync(seen, 'utf8')).auto).toBe('told-next');
    expect(onDisk().auto).toEqual(want);
  });

  it.each([
    ['only the question', {}],
    ['the question after the page', { bare: pageOf() }],
  ])('asks through the agent one time, then stays off until rules on: %s', (_name, pages) => {
    seed('ask-next', pages);
    const first = hook();
    expect(first.systemMessage).toBeUndefined();
    const text = first.hookSpecificOutput?.additionalContext ?? '';
    const before = text.slice(0, -ASK.length);
    expect(text.endsWith(ASK)).toBe(true);
    expect(before).toMatch(Object.keys(pages).length > 0 ? /^## The user's rule page\n[\s\S]+\n\n$/ : /^$/);
    expect(onDisk().auto).toBe('off');
    expect(JSON.stringify(hook())).not.toContain('Shall hippo build');
    login(says(plan()));
    ok('on');
    expect(onDisk().auto).toEqual({ since: NOW, anyLogin: true });
  });

  it('T21 says what the first run costs in the question and at rules on, with an old page', () => {
    writeOld();
    seed('ask-next', {});
    expect(hook().hookSpecificOutput?.additionalContext).toContain(`It uses your Claude plan. ${FIRST_READ}" On yes`);
    expect(ok('on')).toContain(`from your next message.\n${FIRST_READ}\n`);
  });

  it.each([
    ['what the first run costs, with an old page', (): void => (writeOld(), seed('told-next', {})), TOLD_FIRST],
    ['no 14-day line before it builds', (): void => seed('told-next'), TOLD],
    ['no 14-day line while on', (): void => seed({ since: BUILT }), undefined],
    ['the 14-day line while the last run stopped', (): void => seed(stoppedBy('no plan')), STALE],
    ['the 14-day line when off', (): void => seed('off'), STALE],
    ['the 14-day line with no plan', (): void => seed('no-plan'), STALE],
    ['no 14-day line before hippo looked', (): void => seed(), undefined],
    ['no old page sentence while on', (): void => (writeOld(), seed({ since: BUILT }, {})), undefined],
    ['no old page sentence before hippo looked', (): void => writeOld(), undefined],
    ['the old page sentence when off', (): void => (writeOld(), seed('off', {})), OLD_NOTICE],
    ['the old page sentence with no plan', (): void => (writeOld(), seed('no-plan', {})), OLD_NOTICE],
    ['the old page sentence beside the question', (): void => (writeOld(), seed('ask-next', {})), OLD_NOTICE],
  ])('T21 gives the person %s', (_name, arrange, message) => {
    vi.stubEnv('HIPPO_FAKE_NOW', OLD_AGE);
    arrange();
    expect(hook().systemMessage).toBe(message);
  });
});
