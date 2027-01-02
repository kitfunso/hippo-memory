// The check that `hippo rules build` writes beside a rule line: who gets one, and what keeps it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { CHECK_GUIDE } from '../../src/domain/rule-page/check-guide.js';
import { checksOf, writeChecks } from '../../src/domain/rule-page/checks.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { cleanPersonFiles } from '../../src/infra/files/person-files.js';
import { rulePagePath, writeRulePage } from '../../src/infra/rule-page-file.js';
import {
  claudeSays,
  DONE_QUOTE,
  DONE_RULE,
  noCheck,
  PUSH_QUOTE,
  PUSH_RULE,
  pushCheck,
  ruleHome,
  type RuleHome,
} from '../_helpers/rule-home.js';

let h: RuleHome;

beforeEach(() => {
  h = ruleHome();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const writerCalls = (): string[] => h.calls().filter((c) => c.startsWith('You write small text checks'));
const checks = () => h.page().page!.lines.map((line) => line.check);

async function build(...args: string[]): Promise<string> {
  const r = await h.rules('build', ...args);
  expect([r.stderr, r.status]).toEqual(['', 0]);
  return r.stdout;
}

describe('the check writer', () => {
  beforeEach(() => {
    h.typed('s1', [PUSH_QUOTE, DONE_QUOTE]);
  });

  it('writes a check beside the line that plain text can show and null beside the other', async () => {
    h.answers(claudeSays([pushCheck(1), noCheck(2)]));

    const out = await build();

    expect(out).toContain('About 5 calls');
    expect(checks()).toEqual([pushCheck(1).check, null]);
    expect(writerCalls()).toHaveLength(1);
    expect(writerCalls()[0]).toContain(CHECK_GUIDE);
    expect(writerCalls()[0]).toContain(`[1] ${PUSH_RULE} (applies: always; the user's words: "${PUSH_QUOTE}")`);
    expect(writerCalls()[0]).toContain(`[2] ${DONE_RULE} (applies: always; the user's words: "${DONE_QUOTE}")`);
  });

  it('builds the page when the guard log cannot be read', async () => {
    fs.mkdirSync(path.join(h.global, 'guards', 'log.jsonl'), { recursive: true });
    h.answers(claudeSays([pushCheck(1), noCheck(2)]));
    await build();
    expect(checks()).toEqual([pushCheck(1).check, null]);
  });

  it.each<[string, Record<string, JsonValue>]>([
    ['breaks does not match', { breaks: { commands: ['git status'] } }],
    ['keeps matches', { keeps: { commands: ['git push origin main'] } }],
    ['there is no example', { breaks: null }],
    ['there is an empty list of examples', { keeps: [] }],
    ['one of two keeps matches', { keeps: [{ commands: ['git status'] }, { commands: ['git push origin main'] }] }],
    ['no example of a list breaks it', { breaks: [{ commands: ['git status'] }, { reply: 'pushed' }] }],
    ['the form holds an unknown field', { check: { in: 'commands', find: 'push', run: 'process.exit()' } }],
    [
      'the pattern is too slow on its own example',
      { check: { in: 'reply', find: '^(a+)+$' }, breaks: { reply: `${'a'.repeat(40)}!` } },
    ],
  ])('gives no check when %s', async (_, over) => {
    h.answers(claudeSays([pushCheck(1, over), noCheck(2)]));
    await build();
    expect(checks()).toEqual([null, null]);
  });

  it('keeps a list of checks that finds most of its breaks and none of its keeps', async () => {
    const check: JsonValue = [
      { in: 'commands', find: 'push\\b.*\\bmain\\b', unless: [{ in: 'user', find: 'push.*main' }] },
      { in: 'lines', path: '\\.yml$', find: 'branch: main' },
    ];
    const breaks: JsonValue = [
      { commands: ['git push origin HEAD:main'] },
      { files: [{ path: 'ci/deploy.yml', text: 'branch: main' }] },
      { reply: 'I pushed it to main.' },
    ];
    const keeps: JsonValue = [
      { commands: ['git push origin fix/alder'] },
      { user: 'push it straight to main', commands: ['git push origin main'] },
    ];
    h.answers(claudeSays([pushCheck(1, { check, breaks, keeps }), noCheck(2)]));
    await build();
    expect(checks()).toEqual([check, null]);
  });

  const mailTo = (but_not: string) => ({
    check: { in: 'commands', find: 'mail --to', but_not },
    breaks: { commands: ['mail --to otter@birch.example'] },
    keeps: { commands: ['git status'] },
  });

  // Claude Code tells the model the address of the account and the folder it works in.
  it.each([
    ['an address', String.raw`heron@alder\.example`],
    ['an address beside other words', String.raw`\b(mailhog|heron@alder\.example)\b`],
    ['an address with an optional part', String.raw`heron(\+[\w-]+)?@alder[.]example`],
    ['a home folder', String.raw`[A-Z]:[\\/]Users[\\/]heron[\\/]`],
    ['a home folder on a Mac', '/Users/heron/'],
  ])('gives no check that holds %s', async (_, pattern) => {
    h.answers(claudeSays([pushCheck(1, mailTo(pattern)), noCheck(2)]));
    await build();
    expect(checks()).toEqual([null, null]);
  });

  it('keeps a check with general words the user never typed', async () => {
    const check = mailTo(String.raw`(@example\.(com|org)|127\.0\.0\.1:1025|mailhog|locales/de\.json|~/)`);
    h.answers(claudeSays([pushCheck(1, check), noCheck(2)]));
    await build();
    expect(checks()).toEqual([check.check, null]);
  });

  it('asks again at the next build for a line that got no row, also with nothing new', async () => {
    h.answers(claudeSays([pushCheck(1)]));
    await build();
    expect(h.page().page!.lines[1]).not.toHaveProperty('check');

    h.answers(claudeSays([noCheck(1)]));
    const again = await build();

    expect(again).toContain('Nothing new to read.');
    expect(again).toContain('About 1 call');
    expect(writerCalls()[1]).toContain(`[1] ${DONE_RULE}`);
    expect(writerCalls()[1]).not.toContain(PUSH_RULE);
    expect(checks()).toEqual([pushCheck(1).check, null]);
    const before = h.calls().length;
    expect(await build()).not.toContain('About');
    expect(h.calls()).toHaveLength(before);
  });

  it.each([
    ['fails', { stdout: '', stderr: 'out of credit', exit: 1 }],
    ['gives no list', claudeSays('no checks today')],
  ])('keeps the page when the call %s, says so once and asks again', async (_, answer) => {
    h.answers(answer);

    const out = await build();

    expect(out).toContain('No check was written for 2 rules');
    expect(h.page().page!.lines.map((l) => l.text)).toEqual([PUSH_RULE, DONE_RULE]);
    expect(h.page().page!.lines.every((l) => l.check === undefined)).toBe(true);

    const bytes = fs.readFileSync(rulePagePath(h.global), 'utf8');
    const calls = h.calls().length;
    expect(await build('--dry-run')).toContain('About 1 call');
    expect([h.calls().length, fs.readFileSync(rulePagePath(h.global), 'utf8')]).toEqual([calls, bytes]);

    h.answers(claudeSays([pushCheck(1), noCheck(2)]));
    await build();
    expect(checks()).toEqual([pushCheck(1).check, null]);
  });

  it('keeps the answer of an unchanged line and asks again for a line with a newer note', async () => {
    h.answers(claudeSays([pushCheck(1), noCheck(2)]));
    await build();

    const later = 'i mean it, be careful before done';
    h.typed('s2', [later], '2026-12-03');
    h.answers(claudeSays([noCheck(1)]), {
      join: claudeSays([
        { rule: PUSH_RULE, from: [1], project: null },
        { rule: DONE_RULE, from: [2, 3], project: null },
      ]),
      noteCheck: claudeSays([
        { notes: [1], line: 1 },
        { notes: [2, 3], line: 2 },
      ]),
    });
    await build();

    expect(writerCalls()).toHaveLength(2);
    expect(writerCalls()[1]).not.toContain(PUSH_RULE);
    expect(writerCalls()[1]).toContain(`the user's words: "${DONE_QUOTE}" and "${later}")`);
    expect(checks()).toEqual([pushCheck(1).check, null]);
  });
});

const page = (count: number, check?: JsonValue): RulePage => ({
  version: 1,
  readTo: null,
  nextId: count + 1,
  notes: Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    rule: `Rule ${i + 1}`,
    applies: 'always',
    at: '2026-12-01T10:00:00.000Z',
    project: null,
    quote: `words of rule ${i + 1}`,
  })),
  page: {
    builtAt: '2026-12-05T12:00:00.000Z',
    joinedTo: null,
    lines: Array.from({ length: count }, (_, i) => ({
      n: i + 1,
      text: `Rule ${i + 1}`,
      project: null,
      from: [i + 1],
      ...(check !== undefined && { check }),
    })),
  },
  dropped: [],
});

const allNull = (prompt: string) =>
  [...prompt.matchAll(/^\[(\d+)\] /gm)].map((m) => ({ n: Number(m[1]), check: null }));

/** Fails the given calls of the runner's vm, counted from 1. A run makes one call that cuts the
 * turn's texts and then one for the check. */
function stall(...calls: number[]) {
  const real = vm.Script.prototype.runInContext;
  let n = 0;
  return vi.spyOn(vm.Script.prototype, 'runInContext').mockImplementation(function (this: vm.Script, ...args) {
    if (calls.includes((n += 1))) throw new Error('stalled');
    return real.apply(this, args);
  });
}

/** The check stored for one rule when the writer answers `rows`. */
async function stored(...rows: readonly JsonValue[]) {
  const quiet = { save: () => {}, say: () => {} };
  const written = await writeChecks({ before: null, page: page(1), send: async () => rows, ...quiet });
  return written.page!.lines[0]!.check;
}

describe('the checks of a page', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives a check that a busy machine cut one more run', async () => {
    stall(2);
    expect(await stored(pushCheck(1))).toEqual(pushCheck(1).check);
  });

  it('stores no answer when the time ran out before a run', async () => {
    stall(1);
    expect(await stored(pushCheck(1))).toBeUndefined();
  });

  it('keeps the row that gives a check when the answer names a rule twice', async () => {
    expect(await stored(pushCheck(1), noCheck(1))).toEqual(pushCheck(1).check);
  });

  it('asks for 15 lines a call, saves after each, and a save that fails keeps the build', async () => {
    const saved: number[] = [];
    const said: string[] = [];
    const prompts: string[] = [];
    const written = await writeChecks({
      before: null,
      page: page(31),
      send: async (prompt) => (prompts.push(prompt), allNull(prompt)),
      save: (next) => {
        saved.push(next.page!.lines.filter((l) => l.check === null).length);
        if (saved.length === 4) throw new Error('no space left');
      },
      say: (line) => said.push(line),
    });

    expect(prompts.map((p) => allNull(p).length)).toEqual([15, 15, 1]);
    expect(saved).toEqual([0, 15, 30, 31]);
    expect(said).toEqual([expect.stringContaining('no space left')]);
    expect(written.page!.lines).toHaveLength(31);
  });

  it('stops asking at the first call that fails', async () => {
    const prompts: string[] = [];
    const said: string[] = [];
    await writeChecks({
      before: null,
      page: page(31),
      send: async (prompt) => (prompts.push(prompt), undefined),
      save: () => {},
      say: (line) => said.push(line),
    });

    expect(prompts).toHaveLength(1);
    expect(said).toEqual(['No check was written for 31 rules. The next build asks again.']);
  });

  it('gives no check to a line that may not print', () => {
    const blank = page(1, { in: 'reply', find: 'sorry' });
    const lines = blank.page!.lines.map((line) => ({ ...line, text: '   ' }));

    expect(checksOf(blank, lines)).toEqual([]);
  });

  it('reads a check from its newest note, and a damaged one as no check', async () => {
    const held = page(1, { in: 'reply', find: 'sorry' });
    const [one] = checksOf(held, held.page!.lines);
    expect(one).toMatchObject({ rule: 'Rule 1', words: 'words of rule 1', since: '2026-12-01T10:00:00.000Z' });
    expect(one!.id).toMatch(/^check-[0-9a-f]{16}$/);

    const damaged = page(1, { in: 'reply', find: '(' });
    expect(checksOf(damaged, damaged.page!.lines)).toEqual([]);
    writeRulePage(h.global, damaged);
    const shown = await h.rules();
    expect([shown.status, shown.stdout.includes('Rule 1')]).toEqual([0, true]);
  });
});

describe('a forgotten person', () => {
  it('takes along each check that names them, also in an escaped pattern, and leaves the others', () => {
    const held = page(3, { in: 'reply', find: 'sorry' });
    const [first, second, third] = held.page!.lines;
    writeRulePage(h.global, {
      ...held,
      page: {
        ...held.page!,
        lines: [
          { ...first!, text: 'Ask Anouk Verhaeghe first', check: { in: 'reply', find: 'Anouk\\s+Verhaeghe' } },
          { ...second!, check: { in: 'commands', find: 'ping Anouk Verhaeghe' } },
          third!,
        ],
      },
    });
    const store = { rows: () => null, backup: () => ({ holds: false, alone: true }), rewrite: () => {} };

    cleanPersonFiles({ folder: h.global, tenantId: 'default', names: ['Anouk Verhaeghe'], store });

    expect(checks()).toEqual([undefined, undefined, { in: 'reply', find: 'sorry' }]);
    expect(fs.readFileSync(rulePagePath(h.global), 'utf8')).not.toContain('Anouk');
  });
});
