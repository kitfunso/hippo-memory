/** The agent inventory check lists each website and README agent claim that says more than the inventory and counts
 * what it cannot read. Neither changes its exit code. */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentClaims } from '../../scripts/lib/agent-claims.mjs';

const REPO = join(import.meta.dirname, '..', '..');
const HOME = 'website/src/pages/index.astro';
const SHARED = 'website/src/pages/shared-memory.astro';

const entry = (id: string, name: string, integration: string[], routes = {}, modes: object[] = []) => ({
  id,
  names: [name],
  integration,
  routes: { toolFailureCapture: null, sessionEndCapture: null, ...routes },
  modes: [{ name: 'terminal', checkpointBeforeLoss: 'shipped', lessonsBeforeLoss: 'planned' }, ...modes],
});
const CLOUD = { name: 'cloud', checkpointBeforeLoss: 'unknown', lessonsBeforeLoss: 'unknown' };
const ENTRIES = [
  entry('alder', 'Alder', ['native-hooks', 'instruction-file'], { toolFailureCapture: 'x', sessionEndCapture: 'x' }),
  entry('birch', 'Birch Code', ['native-plugin', 'mcp-recipe'], { sessionEndCapture: 'opt-in wrapper' }, [CLOUD]),
  entry('cedar', 'Cedar', ['none']),
];

const homeRow = (name: string, words: string) =>
  `<li class="rv"><svg viewBox="0 0 24 24"><use href="#i"/></svg><b>${name}</b><code>${words}</code></li>`;
const homePage = (rows: string) => `<main>\n<ul class="agents">\n${rows}\n</ul>\n</main>\n`;
const sharedPage = (rows: string) => `---\nconst agents = [\n${rows}\n];\n---\n<main></main>\n`;
type Pages = Record<string, string>;
const FINE = {
  [HOME]: homePage(homeRow('Alder', 'AGENTS.md + hooks')),
  [SHARED]: sharedPage(`  { name: 'Alder', href: '/alder/', gets: 'The hooks.' },`),
  'README.md': '# hippo\n\nWorks with:    Alder, Birch Code\n',
};

function claimsOf(pages: Pages, entries: object[] = ENTRIES, others: Pages = {}) {
  const files = new Map(Object.entries({ ...FINE, ...pages, ...others }));
  return agentClaims({
    read: (rel: string) => files.get(rel) ?? '',
    websiteFiles: [HOME, SHARED, ...Object.keys(others)],
    entries,
  });
}

describe('one agent claim', () => {
  it('reads a page whose claims the inventory backs as fine', () => {
    expect(claimsOf({})).toEqual({ readCount: 7, over: [], unread: [], otherLines: 0 });
  });

  it.each([
    [
      'an instruction file',
      'Birch Code',
      'reads AGENTS.md',
      '"AGENTS.md" needs instruction-file, and entry birch lists',
    ],
    ['hooks', 'Birch Code', '9 hooks', '"hooks" needs native-hooks, and entry birch lists native-plugin, mcp-recipe'],
    ['a plugin', 'Alder', 'plugin', '"plugin" needs native-plugin'],
    ['MCP tools', 'Alder', '13 memory tools', '"memory tools" needs mcp-recipe'],
    ['a save one mode lacks', 'Birch Code', 'saves your task before compaction', 'has unknown for "cloud"'],
    ['a planned save', 'Alder', 'saves lessons before compaction', 'has planned for "terminal"'],
    [
      'failed tool calls',
      'Birch Code',
      'stores failed tool calls',
      'needs routes.toolFailureCapture, and entry birch has null',
    ],
    ['an opt-in left out', 'Birch Code', 'captures lessons when the session ends', 'says it is opt-in'],
    ['an agent with no entry', 'Dogwood', '', 'Dogwood: no inventory entry has this name'],
    ['an agent hippo does not support', 'Cedar', '', 'Cedar: entry cedar has integration none'],
  ])('lists %s that says more than the inventory, with file and line', (_, name, words, says) => {
    const { over } = claimsOf({ [HOME]: homePage(homeRow(name, words)) });
    expect(over).toEqual([expect.stringContaining(says)]);
    expect(over[0]).toMatch(/^website\/src\/pages\/index\.astro:3 /);
  });
});

describe('a claim the check cannot read', () => {
  it.each([
    ['a number', homeRow('Alder', '9 hooks'), 'Alder: "9" in "9 hooks"'],
    ['a word no rule knows', homeRow('Alder', 'hooks in beta'), 'Alder: "beta" in "hooks in beta"'],
    ['a negation', homeRow('Birch Code', 'no hooks'), 'Birch Code: "no hooks"'],
    [
      'a negation with a curly apostrophe',
      homeRow('Birch Code', 'doesn\u2019t need hooks'),
      'Birch Code: "doesn\u2019t need hooks"',
    ],
    ['a thing an agent cannot do', homeRow('Birch Code', 'cannot use hooks'), 'Birch Code: "cannot use hooks"'],
    ['a command in plain text', homeRow('Birch Code', 'hippo mcp'), 'Birch Code: "hippo" in "hippo mcp"'],
    [
      'a command',
      homeRow('Birch Code', 'plugin, `hippo hook install birch`'),
      '"`hippo hook install birch`" in "plugin,',
    ],
    ['a count of agents', homeRow('Alder and 6 more', ''), '"6 more"'],
    ['a count of agents after a plus', homeRow('Alder + 6 more', ''), '"6 more"'],
    ['the words of an agent with no entry', homeRow('Dogwood', 'plugin'), 'Dogwood: "plugin"'],
    ['a name from code', homeRow('{agent.name}', 'plugin'), '{agent.name}'],
    ['a row with no name', '<li><code>plugin</code></li>', 'plugin'],
    ['a title', '<li title="Alder has hooks"><b>Alder</b></li>', 'title="Alder has hooks"'],
    ['an icon label', '<li><svg aria-label="Dogwood"><use/></svg><b>Alder</b></li>', 'aria-label="Dogwood"'],
    [
      'a link',
      `<li><b>Alder</b><a href="https://example.com/x">hooks for Linux</a></li>`,
      '"for Linux" in "hooks for Linux"',
    ],
    ['text between two rows', `${homeRow('Alder', '')}\nand Birch Code\n${homeRow('Alder', '')}`, '"and Birch Code"'],
  ])('counts %s as not read', (_, row, says) => {
    const { unread } = claimsOf({ [HOME]: homePage(row) });
    expect(unread).toEqual([expect.stringContaining(says)]);
  });

  it.each([
    ['a name from code', '{ name: ALDER, gets: "" },', 'name: ALDER, gets'],
    ['a text from code', "{ name: 'Alder', gets: `${n} hooks` },", '${n} hooks'],
    ['a key no reader knows', "{ name: 'Alder', gets: '', saves: 'lessons' },", "saves: 'lessons'"],
    ['a row from code', '...moreAgents,', '...moreAgents'],
  ])('counts %s in the shared memory list as not read', (_, row, says) => {
    const { unread } = claimsOf({ [SHARED]: sharedPage(row) });
    expect(unread).toEqual([expect.stringContaining(says)]);
  });

  it.each([
    ['the home list moved', HOME, '<main><ul class="hosts"></ul></main>', 'no agent row found'],
    ['the shared memory list moved', SHARED, '---\nconst rows = [];\n---\n', 'no agent row found'],
    ['the README line is gone', 'README.md', '# hippo\n', 'README.md has no "Works with:" line'],
  ])('counts a whole page as not read when %s', (_, rel, page, says) => {
    expect(claimsOf({ [rel]: page }).unread).toEqual([`${rel}: ${says}`]);
  });

  it('reads a second list, whatever its tag holds, and names the line of text between its rows', () => {
    const second = `<ul id="more" class="agents" data-n="2">\n${homeRow('Dogwood', '')}\n<AgentRow />\n</ul>`;
    const { over, unread } = claimsOf({ [HOME]: `${homePage(homeRow('Alder', ''))}${second}` });
    expect(over).toEqual([`${HOME}:7 Dogwood: no inventory entry has this name`]);
    expect(unread).toEqual([`${HOME}:8 "<AgentRow />"`]);
  });

  it('still reads each claim when an inventory entry has no names', () => {
    expect(claimsOf({}, [...ENTRIES, { id: 'elder' }]).readCount).toBe(7);
  });

  it('skips a row inside a comment and keeps the line number of the row after it', () => {
    const page = homePage(`<!-- ${homeRow('Cedar', '')}\n-->\n${homeRow('Dogwood', '')}`);
    expect(claimsOf({ [HOME]: page }).over).toEqual([`${HOME}:5 Dogwood: no inventory entry has this name`]);
  });

  it('names the README line that a wrapped name stands on', () => {
    const { over } = claimsOf({
      'README.md': '# hippo\n\nWorks with:    Alder, Birch Code,\n               Dogwood\n',
    });
    expect(over).toEqual(['README.md:4 Dogwood: no inventory entry has this name']);
  });

  it('counts the site lines outside the lists that name an agent, with or without an entry', () => {
    const other = {
      'website/src/pages/teams.astro': '<p>Alder</p>\n<p>Dogwoods</p>\n<p>Dogwood, too</p>\n<p>alder</p>\n',
    };
    const readme = { 'README.md': 'Works with:    Alder, Dogwood\n' };
    expect(claimsOf(readme, ENTRIES, other).otherLines).toBe(2);
  });
});

it('takes a new agent once the inventory has an entry for it, with no change to the check', () => {
  const page = { [HOME]: homePage(homeRow('Dogwood', 'plugin')) };
  const known = claimsOf(page, [...ENTRIES, entry('dogwood', 'Dogwood', ['native-plugin'])]);
  expect(known.over).toEqual([]);
  expect(known.unread).toEqual([]);
});

describe('node scripts/checks/check-agent-inventory.mjs', () => {
  const INVENTORY = 'docs/integrations/agent-inventory.json';
  const COUNTS = /(\d+) read, (\d+) of them say more than the inventory, (\d+) not read/;
  const LAST = /^agent inventory: \d+ entries, \d+ named claims reconciled$/;
  let root = '';

  function check(script = join(REPO, 'scripts/checks/check-agent-inventory.mjs')) {
    const run = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
    const [read, over, unread] = (COUNTS.exec(run.stdout) ?? []).slice(1).map(Number);
    return { exit: run.status, out: run.stdout, err: run.stderr, read, over, unread };
  }
  function plant(rel: string, before: string, text: string) {
    const page = readFileSync(join(REPO, rel), 'utf8');
    expect(page).toContain(before);
    writeFileSync(
      join(root, rel),
      page.replace(before, () => before + text),
    );
  }

  // This tree by links, with a real copy of each file that a test changes or runs.
  function link(dir: string, copied: string[]) {
    mkdirSync(join(root, dir), { recursive: true });
    for (const item of readdirSync(join(REPO, dir), { withFileTypes: true })) {
      if (copied.includes(item.name) || item.name === 'node_modules' || item.name.startsWith('.')) continue;
      const [from, to] = [join(REPO, dir, item.name), join(root, dir, item.name)];
      if (item.isDirectory()) symlinkSync(from, to, 'junction');
      else cpSync(from, to);
    }
  }
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-claims-'));
    link('.', ['website', 'docs', 'scripts']);
    link('website', ['src']);
    link('docs', ['integrations']);
    link('scripts', ['lib', 'checks']);
    for (const rel of ['website/src', 'docs/integrations', 'scripts/lib', 'scripts/checks']) {
      cpSync(join(REPO, rel), join(root, rel), { recursive: true });
    }
  });
  // Dogwood is an agent of its own, so no news about a real agent turns a test red.
  beforeEach(() => {
    for (const rel of [HOME, SHARED, 'README.md']) cpSync(join(REPO, rel), join(root, rel));
    const inventory = JSON.parse(readFileSync(join(REPO, INVENTORY), 'utf8'));
    const dogwood = { ...inventory.entries[0], id: 'dogwood', names: ['Dogwood'], integration: ['native-plugin'] };
    writeFileSync(join(root, INVENTORY), JSON.stringify({ ...inventory, entries: [...inventory.entries, dogwood] }));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('reports on the site and the README of this repo, then prints the line it always printed', () => {
    const { exit, out, read } = check();
    expect(exit).toBe(0);
    expect(read).toBeGreaterThan(0);
    expect(out.trim().split('\n').at(-1)).toMatch(LAST);
  });

  it.each([
    [
      'a claim that says more',
      HOME,
      '<ul class="agents">',
      '<li><b>Dogwood</b><code>hooks</code></li>',
      2,
      1,
      0,
      'Dogwood: "hooks" needs native-hooks, and entry dogwood lists native-plugin',
    ],
    [
      'a claim that says more',
      SHARED,
      'const agents = [',
      "{ name: 'Dogwood', gets: 'The hooks.' },",
      2,
      1,
      0,
      'Dogwood: "hooks" needs native-hooks, and entry dogwood lists native-plugin',
    ],
    [
      'a name with no entry',
      'README.md',
      'Works with:    ',
      'Elder, ',
      1,
      1,
      0,
      'Elder: no inventory entry has this name',
    ],
    [
      'a claim that a new entry backs',
      HOME,
      '<ul class="agents">',
      '<li><b>Dogwood</b><code>plugin</code></li>',
      2,
      0,
      0,
      'agent claims (report only, never fails this check): ',
    ],
    ['a claim it cannot read', HOME, '<ul class="agents">', '<li>{more}</li>', 0, 0, 1, '"{more}"'],
  ])('reports %s planted in %s and still exits 0', (_, rel, before, text, read, over, unread, says) => {
    const clean = check();
    plant(rel, before, text);
    const planted = check();
    expect(planted).toMatchObject({
      exit: 0,
      err: '',
      read: clean.read + read,
      over: clean.over + over,
      unread: clean.unread + unread,
    });
    expect(planted.out).toContain(says);
  });

  it('counts a page that is gone as not read and still exits 0', () => {
    rmSync(join(root, HOME));
    const { exit, out } = check();
    expect(exit).toBe(0);
    expect(out).toContain(`${HOME}: ENOENT`);
  });

  it('still exits 0 when the report cannot run, as with no installed packages', () => {
    const { exit, out } = check(join(root, 'scripts/checks/check-agent-inventory.mjs'));
    expect(exit).toBe(0);
    expect(out).toMatch(/^agent claims: no report, .*typescript/);
  });

  it('still exits 1 when the inventory breaks a rule', () => {
    plant(INVENTORY, '"checked": "', 'x');
    const { exit, err } = check();
    expect(exit).toBe(1);
    expect(err).toContain('agent inventory: 1 problem(s)');
  });
});
