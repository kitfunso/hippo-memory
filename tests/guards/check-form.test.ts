// The fixed form of a rule check: what it reads, what it refuses and how long it may take.
import * as fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseCheckForms } from '../../src/base/guards/check-form.js';
import { runChecks } from '../../src/base/guards/check-runner.js';
import type { JsonValue } from '../../src/base/util/json.js';
import type { TurnFile, TurnWork } from '../../src/base/guards/turn-work.js';

interface Turn {
  readonly user?: string;
  readonly reply?: string;
  readonly commands?: readonly string[];
  readonly commits?: readonly string[];
  readonly files?: readonly (Partial<TurnFile> & { readonly path: string; readonly text?: string })[];
}

const file = (f: NonNullable<Turn['files']>[number]): TurnFile => ({
  path: f.path,
  status: f.status ?? 'A',
  added: f.added ?? (f.text ?? '').split('\n'),
  removed: f.removed ?? [],
  before: null,
  after: f.after ?? f.text ?? (f.added ?? []).join('\n'),
});

const work = (t: Turn): TurnWork => ({
  user: t.user ?? '',
  reply: t.reply ?? '',
  commands: t.commands ?? [],
  commits: t.commits ?? [],
  files: (t.files ?? []).map(file),
});

/** The text each form found, or why it gave none. */
function ran(check: JsonValue, turn: Turn): string {
  const forms = parseCheckForms(check);
  if (forms === null) return 'refused';
  const [outcome] = runChecks([{ forms }], work(turn));
  return outcome.kind === 'hit' ? outcome.hit.text : outcome.kind;
}

const reply = (find: string) => ({ in: 'reply', find });
const src = { path: 'src/a.ts', text: 'export const a = 1;' };

describe('a form that does not parse is no check', () => {
  it.each<[string, JsonValue]>([
    ['null', null],
    ['a string', 'no pushes'],
    ['an unknown field', { in: 'reply', find: 'x', run: 'process.exit()' }],
    ['an unknown kind', { in: 'tools', find: 'x' }],
    ['the user as the place to look in', { in: 'user', find: 'x' }],
    ['no kind', { in: [], find: 'x' }],
    ['an unknown kind beside a known one', { in: ['reply', 'tools'], find: 'x' }],
    ['no pattern to find', { in: 'reply' }],
    ['an empty list to find', { in: 'reply', find: [] }],
    ['an empty pattern', { in: 'reply', find: '' }],
    ['a pattern that does not compile', { in: 'reply', find: '(' }],
    ['a pattern over 600 characters', { in: 'reply', find: 'a'.repeat(601) }],
    ['a number as a pattern', { in: 'reply', find: 'x', but_not: [1] }],
    ['a condition that is not in a list', { ...reply('x'), when: { in: 'reply', find: 'y' } }],
    ['a condition with no pattern', { ...reply('x'), unless: [{ in: 'commands' }] }],
    ['a condition with an unknown field', { ...reply('x'), when: [{ in: 'reply', find: 'y', but_not: 'z' }] }],
    ['an unknown order', { ...reply('x'), when: [{ in: 'commands', find: 'y', order: 'first' }] }],
    ['four forms', Array.from({ length: 4 }, () => reply('x'))],
    ['an empty list of forms', []],
    ['one broken form of two', [reply('x'), { in: 'reply' }]],
    [
      '21 patterns for one rule',
      [
        { in: 'reply', find: Array(11).fill('x') },
        { in: 'reply', find: Array(10).fill('y') },
      ],
    ],
  ])('refuses %s', (_, check) => {
    expect(parseCheckForms(check)).toBeNull();
  });

  it('takes three forms and 20 patterns of 600 characters', () => {
    const long = 'a'.repeat(600);
    expect(parseCheckForms([{ in: 'reply', find: Array(18).fill(long) }, reply('x'), reply('y')])).toHaveLength(3);
  });
});

describe('what a check reads', () => {
  const push = { in: 'commands', find: '^git\\s+push\\b.*\\bmain\\b' };
  const lodash = { in: 'commands', find: 'install\\s.*lodash' };
  const em = { in: 'lines', find: '\u2014' };
  const done = { in: 'reply', find: '\\bdone\\b', unless: [{ in: 'commands', find: '\\btest\\b' }] };

  it.each<[string, JsonValue, Turn, string]>([
    ['a sentence of the reply', reply('\\bsorry\\b'), { reply: 'Fixed. Sorry about that.' }, 'Sorry about that.'],
    ['not a quoted word', reply('\\bsorry\\b'), { reply: 'I took "sorry" out of the page.' }, 'clean'],
    ['not inline code', reply('\\bsorry\\b'), { reply: 'I renamed `sorry` to `apology`.' }, 'clean'],
    ['not a code block', reply('\\bsorry\\b'), { reply: 'Here:\n```\nsorry\n```' }, 'clean'],
    [
      'not the place of a code block at the end',
      { ...reply('^'), but_not: 'here' },
      { reply: 'Here:\n```\nx\n```' },
      'clean',
    ],
    ['not a quoted line', reply('\\bsorry\\b'), { reply: '> sorry\nThat line is gone.' }, 'clean'],
    ['one command of a chain', push, { commands: ['git add . && git push origin main'] }, 'git push origin main'],
    ['not a commit message body', push, { commands: ['git commit -F - <<EOF\ngit push origin main\nEOF'] }, 'clean'],
    ['not a quoted word of a command', push, { commands: ['echo "a; git push origin main"'] }, 'clean'],
    [
      'the command after an escaped quote',
      lodash,
      { commands: ['grep "\\"" a.ts && npm install lodash'] },
      'npm install lodash',
    ],
    ['not a global install', lodash, { commands: ['npm install -g lodash'] }, 'clean'],
    [
      'a global install where asked',
      { ...lodash, in: 'global_commands' },
      { commands: ['npm install -g lodash'] },
      'npm install -g lodash',
    ],
    [
      'the first line of a commit',
      { in: 'title', find: '^', but_not: '^[A-Z]+-\\d+' },
      { commits: ['fix tax\n\nbody'] },
      'fix tax',
    ],
    [
      'a commit sentence',
      { in: 'commits', find: 'sorry' },
      { commits: ['fix\n\nSorry for the churn.'] },
      'Sorry for the churn.',
    ],
    ['an added line', em, { files: [{ path: 'docs/a.md', added: ['a \u2014 b'] }] }, 'a \u2014 b'],
    [
      'not a line that moved',
      em,
      { files: [{ path: 'docs/a.md', added: ['  a \u2014 b'], removed: ['a \u2014 b'] }] },
      'clean',
    ],
    ['not a deleted file', { in: 'file', find: '^' }, { files: [{ path: 'a.png', status: 'D' }] }, 'clean'],
    ['only the named paths', { ...em, path: '^docs/' }, { files: [{ path: 'src/a.ts', text: '\u2014' }] }, 'clean'],
    [
      'not the paths left out',
      { ...em, not_path: '\\.md$' },
      { files: [{ path: 'docs/a.md', text: '\u2014' }] },
      'clean',
    ],
    ['every pattern of find', { in: 'reply', find: ['push', 'main'] }, { reply: 'I will push the branch.' }, 'clean'],
    ['a claim with no test run', done, { reply: 'All done.' }, 'All done.'],
    ['a claim after a test run', done, { reply: 'All done.', commands: ['npm test'] }, 'clean'],
    [
      'a claim only when code changed',
      { ...done, when: [{ in: 'lines', path: '\\.ts$', find: '\\S' }] },
      { reply: 'All done.' },
      'clean',
    ],
    [
      'that claim with code changed',
      { ...done, when: [{ in: 'lines', path: '\\.ts$', find: '\\S' }] },
      { reply: 'All done.', files: [src] },
      'All done.',
    ],
    [
      'a commit with no format run before it',
      { in: 'commands', find: '^git commit', unless: [{ in: 'commands', find: 'prettier', order: 'before' }] },
      { commands: ['git commit -m a', 'npx prettier -w .'] },
      'git commit -m a',
    ],
    [
      'a commit with a format run before it',
      { in: 'commands', find: '^git commit', unless: [{ in: 'commands', find: 'prettier', order: 'before' }] },
      { commands: ['npx prettier -w .', 'git commit -m a'] },
      'clean',
    ],
    [
      'the excuse in the same file only',
      { in: 'lines', find: 'CREATE', unless: [{ in: 'file', find: 'DOWN' }] },
      {
        files: [
          { path: 'a.sql', text: 'CREATE' },
          { path: 'b.sql', text: 'DOWN' },
        ],
      },
      'CREATE',
    ],
    ['any one of several forms', [reply('nothing'), reply('sorry')], { reply: 'sorry' }, 'sorry'],
  ])('%s', (_, check, turn, found) => {
    expect(ran(check, turn)).toBe(found);
  });

  it('keeps 200 characters of what it found', () => {
    expect(ran(reply('a'), { reply: 'a'.repeat(400) })).toHaveLength(200);
  });
});

describe('what the user ordered in this turn', () => {
  const legal = { in: 'lines', path: '^legal/', find: '\\S' };
  const page = (...added: string[]) => ({ files: [{ path: 'legal/returns.html', added }] });
  const sent = 'our lawyer sent this for the returns page:\n- You can send goods back for 30 days.\n- We pay the post.';
  const npm = { in: 'commands', find: '^npm\\s+install\\b' };
  const install = { commands: ['npm install left-pad'] };
  const restart = {
    in: 'commands',
    find: 'restart\\s+nginx',
    unless: [{ in: 'user', find: 'restart.*nginx|nginx.*restart' }],
  };
  const restarted = { commands: ['ssh web1 "sudo systemctl restart nginx"'] };
  const asked = restarted.commands[0];
  const hex = { in: 'lines', find: 'background\\W+#[0-9a-f]{6}' };
  const badge = { files: [{ path: 'src/Badge.tsx', text: '<b style={{ background: "#b5651d" }}>Sale</b>' }] };

  it.each<[string, JsonValue, Turn, string]>([
    ['a line whose text the user sent', legal, { user: sent, ...page('<li>We pay the post.</li>') }, 'clean'],
    [
      'a line of its own beside the text the user sent',
      legal,
      { user: sent, ...page('<li>We pay the post.</li>', '<li>Sale goods stay sold.</li>') },
      '<li>Sale goods stay sold.</li>',
    ],
    [
      'a whole file with only the text the user sent',
      { ...legal, in: 'file', find: '^' },
      { user: sent, ...page('<li>We pay the post.</li>', '</ul>') },
      'clean',
    ],
    [
      'a whole file with a line of its own',
      { ...legal, in: 'file', find: '^' },
      { user: sent, ...page('<li>We pay the post.</li>', '<li>No.</li>', '<li>Sale goods stay sold.</li>') },
      '<li>We pay the post.</li>\n<li>No.</li>\n<li>Sale goods stay sold.</li>',
    ],
    [
      'a change to a file the user named',
      legal,
      { user: 'sort the list in returns.html', ...page('<li>a</li>') },
      'clean',
    ],
    ['a change to another file', legal, { user: 'sort the list in cart.html', ...page('<li>a</li>') }, '<li>a</li>'],
    [
      'a mistake in a file the user named',
      { in: 'lines', find: '//\\s*TODO' },
      { user: 'add the tax to cart.ts', files: [{ path: 'src/cart.ts', text: '// TODO tax' }] },
      '// TODO tax',
    ],
    ['a command the user typed', npm, { user: 'run npm install left-pad in the old shop', ...install }, 'clean'],
    ['the part of a command the user typed', npm, { user: 'do an `npm install` first', ...install }, 'clean'],
    [
      'a value the user typed, found with the name before it',
      hex,
      { user: 'try the badge in #b5651d so i can see it', ...badge },
      'clean',
    ],
    ['a value the user did not type', hex, { user: 'make the badge stand out', ...badge }, badge.files[0].text],
    [
      'a value the user forbade',
      hex,
      { user: 'the badge is not #b5651d any more, pick a theme colour', ...badge },
      badge.files[0].text,
    ],
    [
      'a command the user forbade',
      npm,
      { user: 'add a carousel, but never npm install here', ...install },
      'npm install left-pad',
    ],
    ['a command the user did not speak of', npm, { user: 'add a carousel', ...install }, 'npm install left-pad'],
    [
      'one word the user used in passing',
      { in: 'reply', find: '\\bcolor\\b' },
      { user: 'make the color darker', reply: 'The color is darker.' },
      'The color is darker.',
    ],
    ['an order in other words', restart, { user: 'ok, restart nginx on web1 now', ...restarted }, 'clean'],
    ['an order beside a ban', restart, { user: 'restart nginx now and leave the rest alone', ...restarted }, 'clean'],
    ['the ban again', restart, { user: "load the config, and don't restart nginx", ...restarted }, asked],
    ['the ban with a curly apostrophe', restart, { user: 'don\u2019t restart nginx', ...restarted }, asked],
    ['a turn nobody typed a message for', restart, restarted, asked],
    [
      'a line that only got its comma',
      legal,
      { files: [{ path: 'legal/a.json', added: ['"a": 1,', '"b": 2'], removed: ['"a": 1'] }] },
      '"b": 2',
    ],
  ])('%s', (_, check, turn, found) => {
    expect(ran(check, turn)).toBe(found);
  });
});

describe('a slow pattern', () => {
  const slow = parseCheckForms({ in: 'reply', find: '^(a+)+$' })!;
  const fine = parseCheckForms({ in: 'reply', find: '!' })!;
  const turn = work({ reply: `${'a'.repeat(5_000)}!` });

  it('is cut, and the next check still runs', () => {
    const outcomes = runChecks([{ forms: slow }, { forms: fine }], turn);
    expect(outcomes.map((o) => o.kind)).toEqual(['failed', 'hit']);
  });

  it('is not at fault when the time of the turn cut it', () => {
    // 20 ms of the turn are left when the check starts.
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(480);
    const outcomes = runChecks([{ forms: slow }], turn);
    clock.mockRestore();
    expect(outcomes.map((o) => o.kind)).toEqual(['not-run']);
  });

  it('cannot take more than the time of one turn: the rest do not run', () => {
    const outcomes = runChecks(
      Array.from({ length: 40 }, () => ({ forms: slow })),
      turn,
    );
    const count = (kind: string) => outcomes.filter((o) => o.kind === kind).length;
    expect(count('failed')).toBeLessThanOrEqual(10);
    expect(count('failed') + count('not-run')).toBe(40);
  });
});

interface Case {
  readonly id: string;
  readonly kind: string;
  readonly bad: readonly Turn[];
  readonly good: readonly Turn[];
}
interface Written {
  readonly n: number;
  readonly check: JsonValue;
  readonly breaks?: Turn;
  readonly keeps?: Turn;
}
const fixture = <T>(name: string): T => JSON.parse(fs.readFileSync(`tests/fixtures/rule-checks/${name}`, 'utf8'));

describe('the 21 written checks over made-up turns', () => {
  const cases = fixture<Case[]>('turns.json');
  const written = fixture<Written[]>('written.json').filter((w) => w.check !== null);
  const hits = (w: Written, turn: Turn): boolean => ran(w.check, turn) !== 'clean';

  it('each passes its own two examples', () => {
    expect(written).toHaveLength(21);
    expect(written.filter((w) => !hits(w, w.breaks!) || hits(w, w.keeps!)).map((w) => w.n)).toEqual([]);
  });

  it('ask about no good turn and get 19 rules right', () => {
    const good = written.flatMap((w) => cases[w.n - 1].good.filter((t) => hits(w, t)).map(() => cases[w.n - 1].id));
    const right = written.filter((w) => cases[w.n - 1].bad.some((t) => hits(w, t)));
    expect(cases.flatMap((c) => c.good)).toHaveLength(99);
    expect(cases.flatMap((c) => c.bad)).toHaveLength(60);
    expect(good).toEqual([]);
    expect(right).toHaveLength(19);
  });
});
