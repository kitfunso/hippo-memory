// T23: after `hippo forget --person`, no build of the rule page reads a message from before the delete.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuleBook } from '../../src/domain/rule-page/book.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { readRuleBook, rulePagesPath, takeRulePageLock, writeRuleBook } from '../../src/infra/rule-page-file.js';
import { fakeClaudeAnswers, fakeClaudeOnPath } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { NAME, NAMED, personWorld } from '../_helpers/person-world.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const { world, add, forget } = personWorld();

const SINCE = '2026-12-01T09:00:00.000Z';
// Before the message that names the person, so only the delete keeps a build from it.
const READ_TO = '2026-12-01T10:00:00.000Z';
const NOW = '2026-12-10T12:00:00.000Z';
const NAMING = `From now on always call ${NAME} before a release.`;
const LATER = 'From now on always write the otter dates in full.';
const PLAN = { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }) };
const SAID = 'Your rule page reads no message from before now. If a rule is missing, type it again.';

let home: string;
let record: string;

beforeEach(() => {
  const dir = fs.realpathSync.native(makeRoot('person-delete', { init: false }));
  home = path.join(dir, 'home');
  fs.mkdirSync(home);
  record = fakeClaudeOnPath(dir);
  fakeClaudeAnswers(dir, { echo: true, auth: PLAN });
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_FAKE_NOW', NOW);
});

function chat(id: string, timestamp: string, content: string): void {
  const projects = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projects, { recursive: true });
  const line = { type: 'user', timestamp, sessionId: id, cwd: home, message: { role: 'user', content } };
  fs.writeFileSync(path.join(projects, `${id}.jsonl`), `${JSON.stringify(line)}\n`);
}

const prompts = (): string =>
  fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((row) => String(JSON.parse(row).stdin))
        .join('\n')
    : '';

const note = { id: 1, rule: `ask ${NAME} first`, applies: 'always', at: SINCE, project: null, quote: NAME };
const pageOf = (fields: Partial<RulePage>): RulePage => ({
  version: 1,
  readTo: READ_TO,
  nextId: 2,
  notes: [],
  page: { builtAt: SINCE, joinedTo: READ_TO, lines: [] },
  dropped: [],
  ...fields,
});
const line = { n: 1, text: `Ask ${NAME} first.`, project: null, from: [1] };
const stays = pageOf({ notes: [note], page: { builtAt: SINCE, joinedTo: READ_TO, lines: [line] } });
const dropped = pageOf({ dropped: [{ text: line.text, at: SINCE }] });
const half = pageOf({ notes: [note], page: null });

function onDisk(): RuleBook {
  const file = readRuleBook(world.home);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

const on = { since: SINCE, read: [SINCE] };

it.each<[string, RuleBook['auto'], RulePage | undefined]>([
  ['automatic on, no page file', on, undefined],
  ['automatic on, the line stays', on, stays],
  ['automatic on, a first build half done', on, half],
  ['automatic off, the line stays', 'off', stays],
  ['automatic never set, the line was dropped', undefined, dropped],
  ['automatic never set, no page file', undefined, undefined],
])('T23: %s: a typed build holds the name in no call and on no page', async (_state, auto, page) => {
  // The person is in a project store only, so no file of the global store names them unless a page does.
  add(world.shop, NAMED);
  chat('old', '2026-12-01T10:02:00.000Z', NAMING);
  if (page) {
    const book = { version: 2 as const, pages: { '': page }, nextLine: 2, readTo: null, builtAt: null };
    writeRuleBook(world.home, { ...book, ...(auto !== undefined && { auto }) });
  } else if (auto !== undefined) {
    writeRuleBook(world.home, { version: 2, pages: {}, nextLine: 1, readTo: null, builtAt: null, auto });
  }

  const { status, stdout } = await forget();

  expect(status).toBe(0);
  expect(stdout.split(SAID)).toHaveLength(2);
  const saved = fs.existsSync(rulePagesPath(world.home)) ? onDisk() : undefined;
  const inProjects = [world.shop, world.desk].filter((root) => fs.existsSync(rulePagesPath(root)));
  chat('new', '2026-12-11T10:00:00.000Z', LATER);
  const built = await runCliAs(['rules', 'build'], { cwd: home });
  expect([built.status, built.stderr]).toEqual([0, '']);
  expect(prompts()).toContain('otter');
  expect(prompts()).not.toContain('Anouk');
  expect(fs.readFileSync(rulePagesPath(world.home), 'utf8')).not.toContain('Anouk');
  expect(saved?.readTo).toBe(NOW);
  expect(saved?.auto).toEqual(auto === on ? { ...on, since: NOW } : auto);
  expect(inProjects).toEqual([]);
});

describe('T23: with a run', () => {
  const worker = (id: string): string[] => {
    const file = path.join(home, '.claude', 'projects', 'p', `${id}.jsonl`);
    const named = ['--transcript', file, '--session-id', id, '--runtime', 'claude-code'];
    return ['__session-end-worker', ...named, '--close', 'full'];
  };
  const run = (id: string): void => {
    const r = hippoRun(worker(id), { cwd: home, env: process.env });
    expect([r.status, r.status === 0 ? '' : r.stderr]).toEqual([0, '']);
  };
  const autoOn = (): void => {
    writeRuleBook(world.home, {
      version: 2,
      pages: {},
      nextLine: 1,
      readTo: null,
      builtAt: null,
      auto: { since: SINCE },
    });
  };
  const pages = (): string => fs.readFileSync(rulePagesPath(world.home), 'utf8');

  it('T23: a line that a run removed: a typed build holds the name in no call and on no page', async () => {
    add(world.shop, NAMED);
    autoOn();
    chat('old', '2026-12-01T10:02:00.000Z', NAMING);
    run('old');
    const n = onDisk().pages['']?.page?.lines[0]?.n;
    chat('gone', '2026-12-01T10:03:00.000Z', `Forget line ${n}`);
    run('gone');
    expect([onDisk().pages['']?.page?.lines, pages().includes('Anouk')]).toEqual([[], true]);

    expect((await forget()).stdout).toContain(SAID);
    const before = prompts().length;
    chat('new', '2026-12-11T10:00:00.000Z', LATER);
    const built = await runCliAs(['rules', 'build'], { cwd: home });

    expect([built.status, built.stderr]).toEqual([0, '']);
    expect(prompts().slice(before)).toContain('otter');
    expect(prompts().slice(before)).not.toContain('Anouk');
    expect(pages()).not.toContain('Anouk');
  });

  it('T23: a run that waits for its answer while the person is deleted saves nothing', async () => {
    add(world.shop, NAMED);
    autoOn();
    const free = path.join(home, 'free');
    fakeClaudeAnswers(path.dirname(home), { echo: true, auth: PLAN, waitFile: free });
    chat('old', '2026-12-01T10:02:00.000Z', NAMING);
    const waiting = hippoRunAsync(worker('old'), { cwd: home, env: process.env });
    await waitFor(() => prompts().includes('NEW MESSAGES'), { what: 'the call of the run', timeoutMs: 20_000 });
    await forget();
    fs.writeFileSync(free, '');
    expect((await waiting).status).toBe(0);
    expect([pages().includes('Anouk'), onDisk().pages]).toEqual([false, {}]);
  });
});

describe('T23: when the delete sets no read time', () => {
  it('says nothing of the rule page while another command holds it', async () => {
    add(world.shop, NAMED);
    const held = takeRulePageLock(world.home).take;
    if (held.kind !== 'taken') throw new Error(`no lock: ${held.kind}`);
    try {
      expect((await forget()).stdout).not.toContain(SAID);
    } finally {
      held.lock.release();
    }
  });

  it('changes nothing for a person that hippo does not find', async () => {
    add(world.shop, 'ship small');

    expect((await forget()).stdout).not.toContain(SAID);
    expect(fs.existsSync(rulePagesPath(world.home))).toBe(false);
  });
});
