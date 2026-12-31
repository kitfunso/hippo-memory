/** `hippo import --markdown` and `--vault` through the CLI entry: dedup on re-import, vault deletion sync, and the refusals. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { loadAllEntries, loadEmbeddingIndex, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { startHashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { log } from '../../src/base/util/log.js';
import type { JsonObject } from '../../src/base/util/json.js';

const savedCwd = process.cwd();
let cwd: string;
let hippoRoot: string;
beforeEach(() => {
  cwd = makeRoot('import-cli', { init: false });
  mkdirSync(join(cwd, 'global-hippo'));
  hippoRoot = join(cwd, '.hippo');
  initTestStore(hippoRoot);
  vi.stubEnv('HIPPO_HOME', join(cwd, 'global-hippo'));
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(cwd);
});
afterEach(() => {
  process.chdir(savedCwd);
});

// A verb that sets process.exitCode instead of exiting reports it here, as the real process would on exit.
async function runVerb(...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    return { status: r.status || Number(process.exitCode ?? 0), stdout: r.stdout, stderr: r.stderr };
  } finally {
    process.exitCode = undefined;
  }
}

const hippo = (...args: string[]) => runVerb('import', ...args);

const contents = (): string[] =>
  loadAllEntries(hippoRoot, 'default')
    .map((e) => e.content)
    .sort();

import { forAll, int } from '../_helpers/property.js';

describe('hippo import --markdown', () => {
  it('a dry run lists what it would import and writes nothing; a re-import skips what is already stored', async () => {
    writeFileSync(
      join(cwd, 'notes.md'),
      '# Build notes\n\n- the release build needs node 22 or newer\n- run the migration before the deploy step\n',
    );

    const dry = await hippo('--markdown', 'notes.md', '--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('(dry run - nothing written)');
    expect(dry.stdout).toContain('«the release build needs node 22 or newer»');
    expect(contents()).toEqual([]);

    expect((await hippo('--markdown', 'notes.md')).stdout).toMatch(/Imported: +2/);
    expect(contents()).toEqual([
      'run the migration before the deploy step',
      'the release build needs node 22 or newer',
    ]);

    const again = await hippo('--markdown', 'notes.md');
    expect(again.stdout).toMatch(/Imported: +0/);
    expect(again.stdout).toMatch(/Skipped \(dedup\/noise\): 2/);
    expect(contents()).toHaveLength(2);
  });

  it('a dry run counts a line repeated in two sections once, as the import does', async () => {
    writeFileSync(
      join(cwd, 'n.md'),
      '## One\n- the cache is cleared by hand\n## Two\n- the cache is cleared by hand\n',
    );
    for (const args of [['--dry-run'], []]) {
      expect((await hippo('--markdown', 'n.md', ...args)).stdout).toMatch(
        /Imported: +1\n +Skipped \(dedup\/noise\): 1/,
      );
    }
  });

  it('imports each changed value as its own memory and skips only the same text apart from spacing', async () => {
    const line = (value: string, gap = ' '): string =>
      `the staging api for the billing service listens on port${gap}${value} behind the shared load balancer`;
    await forAll(0x8282, 3, int(10, 99999), async (n) => {
      const digits = String(n);
      const changed = [String(n + 1), `-${digits}`, `${digits.slice(0, 1)}.${digits.slice(1)}`];
      const before = contents();
      writeFileSync(join(cwd, 'first.md'), `- ${line(digits)}\n`);
      const first = await hippo('--markdown', 'first.md');
      const second = [line(digits, '   '), ...changed.map((value) => line(value)), line(changed[0]!, '\t ')];
      writeFileSync(join(cwd, 'second.md'), second.map((text) => `- ${text}\n`).join(''));
      const again = await hippo('--markdown', 'second.md');
      expect({
        first: first.stdout.match(/Imported: +(\d+)/)?.[1],
        second: [
          again.stdout.match(/Imported: +(\d+)/)?.[1],
          again.stdout.match(/Skipped \(dedup\/noise\): (\d+)/)?.[1],
        ],
        added: contents().filter((text) => !before.includes(text)),
      }).toEqual({
        first: '1',
        second: ['3', '2'],
        added: [digits, ...changed].map((value) => line(value)).sort(),
      });
    });
  });
});

describe('hippo import with more than one file', () => {
  it('refuses the extra file by name and imports nothing', async () => {
    writeFileSync(join(cwd, 'a.md'), 'the staging database is reset every night\n');
    writeFileSync(join(cwd, 'b.md'), 'the release needs two reviewers\n');

    const r = await hippo('a.md', 'b.md');

    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('not imported: b.md')]);
    expect(contents()).toEqual([]);
  });
});

describe('hippo import of a Windows text file', () => {
  it('splits it by paragraph, not by line', async () => {
    writeFileSync(
      join(cwd, 'notes.txt'),
      'The billing job runs at two\r\nand must finish before the export.\r\n\r\n' +
        'The cache is cleared by hand\r\nafter each schema change.\r\n',
    );

    const r = await hippo('notes.txt');

    expect(r.status, r.stderr).toBe(0);
    expect(contents()).toEqual([
      'The billing job runs at two\nand must finish before the export.',
      'The cache is cleared by hand\nafter each schema change.',
    ]);
  });
});

describe('hippo import of a long paragraph', () => {
  it('keeps it to the end', async () => {
    const long = `${'step one checks the build, '.repeat(100)}and last, tag the build.`;
    writeFileSync(join(cwd, 'notes.txt'), long);
    expect((await hippo('notes.txt')).status).toBe(0);
    expect(contents()).toEqual([long]);
  });
});

describe('hippo import of markdown with headings and code', () => {
  const CODE = '```bash\n# install deps first\nnpm ci\n```';
  const NOTES = `# Project rules\n\n## Release process\n\n- Never run it on Friday\n\n${CODE}\n`;

  it.each([
    ['--claude', 'notes.md'],
    ['--file', 'notes.md'],
    ['--cursor', 'notes.md'],
    ['--cursor', '.cursorrules'],
  ])('%s puts the heading before the text it heads and keeps a code block whole', async (flag, file) => {
    writeFileSync(join(cwd, file), NOTES);
    expect((await hippo(flag, file)).status).toBe(0);
    expect(contents()).toEqual([`Release process:\n${CODE}`, 'Release process: Never run it on Friday']);
  });

  it.each(['--claude', '--file', '--cursor'])(
    '%s keeps a heading that is the rule itself, and no title of a section',
    async (flag) => {
      const rules = ['## Never push to main', '## Keep the staging keys apart', '## 永远不要直接推送到主分支'];
      const body = ['# Project rules', rules[0], rules[1], '### Why', '- They were mixed up once', rules[2], '---'];
      writeFileSync(join(cwd, 'notes.md'), `${body.join('\n\n')}\n`);
      const stored = [...rules, 'Why: They were mixed up once'].sort();

      expect((await hippo(flag, 'notes.md')).stdout).toMatch(/Imported: +4/);
      expect(contents()).toEqual(stored);

      expect((await hippo(flag, 'notes.md')).stdout).toMatch(/Imported: +0/);
      expect(contents()).toEqual(stored);
    },
  );

  it('stores a rule heading once when text explains it', async () => {
    writeFileSync(join(cwd, 'notes.md'), '## Never push to main\n\n- It breaks the release build\n');
    await hippo('--file', 'notes.md');
    expect(contents()).toEqual(['Never push to main: It breaks the release build']);
  });

  it('--markdown makes a tag of a heading in any language', async () => {
    writeFileSync(
      join(cwd, 'notes.md'),
      '## Развёртывание\n\n- Сначала проверка на стенде\n\n## Équipe côté serveur\n\n- Marie garde les clés du serveur\n',
    );
    await hippo('--markdown', 'notes.md');
    const tags = loadAllEntries(hippoRoot, 'default').flatMap((e) => e.tags);
    expect(tags).toEqual(expect.arrayContaining(['развёртывание', 'équipe-côté-serveur']));
  });

  it('--markdown takes no tag from a comment in a code block', async () => {
    writeFileSync(join(cwd, 'notes.md'), NOTES);
    expect((await hippo('--markdown', 'notes.md')).status).toBe(0);
    expect(contents()).toEqual(['Never run it on Friday', CODE]);
    const tags = loadAllEntries(hippoRoot, 'default').map((e) => e.tags.join(' '));
    const want = 'imported release-process untrusted-origin origin:file';
    expect(tags).toEqual([want, want]);
  });
});

describe('hippo import of a JSON file', () => {
  const LISTED = JSON.stringify({ memories: [{ content: 'the staging database is reset every night' }] }, null, 2);

  it.each(['--claude', '--chatgpt', '--file'])('%s reads the memories it lists', async (flag) => {
    writeFileSync(join(cwd, 'memory.json'), LISTED);
    expect((await hippo(flag, 'memory.json')).status).toBe(0);
    expect(contents()).toEqual(['the staging database is reset every night']);
  });

  it.each(['--claude', '--chatgpt', '--file'])(
    '%s reads the text of a hippo export and says what is lost',
    async (flag) => {
      const row = { content: 'deploys go through staging', half_life_days: 7, superseded_by: null };
      const replaced = { ...row, content: 'deploys go straight out', superseded_by: 'mem_1' };
      writeFileSync(join(cwd, 'all.json'), JSON.stringify([row, replaced], null, 2));
      const r = await hippo(flag, 'all.json');
      expect([r.status, r.stderr]).toEqual([
        0,
        expect.stringMatching(
          /without most tags, their source or the mark that a note was checked\..* newer note: 1\. To keep everything, copy/,
        ),
      ]);
      expect(contents()).toEqual(['deploys go through staging']);
    },
  );

  /** The row of an export for a note that nothing holds back, with `change` made to it. */
  const exported = (content: string, change: JsonObject = {}) => ({
    content,
    half_life_days: 7,
    confidence: 'verified',
    scope: null,
    tags: [],
    pinned: false,
    superseded_by: null,
    ...change,
  });
  const importRows = async (flag: string, rows: readonly object[]) => {
    writeFileSync(join(cwd, 'all.json'), JSON.stringify(rows));
    const r = await hippo(flag, 'all.json');
    expect(r.status, r.stderr).toBe(0);
    return r;
  };
  const rowOf = (content: string) => loadAllEntries(hippoRoot, 'default').find((e) => e.content === content);

  it.each<[string, JsonObject, Partial<MemoryEntry>]>([
    ['a private note', { scope: 'slack:private:hr' }, { scope: 'slack:private:hr' }],
    ['a guess', { confidence: 'inferred' }, { confidence: 'inferred' }],
    [
      'a replaced decision',
      { confidence: 'stale', tags: ['decision', 'superseded'] },
      { confidence: 'stale', tags: ['imported', 'superseded'], halfLifeDays: 182 },
    ],
    [
      'an invalidated note',
      { confidence: 'stale', tags: ['invalidated'] },
      { confidence: 'stale', tags: ['imported', 'invalidated'], halfLifeDays: 182 },
    ],
    ['a connector text', { tags: ['untrusted-origin'] }, { tags: ['imported', 'untrusted-origin'] }],
    ['a saved chat message', { tags: ['user-message'] }, { tags: ['imported', 'user-message'] }],
    [
      'no trust the file claims',
      { pinned: true, tags: ['from-user', 'deploy'] },
      { pinned: true, tags: ['imported'], confidence: 'observed', halfLifeDays: 365 },
    ],
  ])('keeps what holds back %s', async (_name, change, kept) => {
    const text = 'payroll day is the twenty fifth';
    await importRows('--file', [exported(text, change)]);
    const first = rowOf(text);
    expect(first).toMatchObject(kept);
    expect((await importRows('--file', [exported(text, change)])).stdout).toMatch(/Imported: +0/);
    expect(loadAllEntries(hippoRoot, 'default')).toEqual([first]);
  });

  it.each(['--claude', '--chatgpt'])('%s keeps a private note private', async (flag) => {
    await importRows(flag, [exported('payroll day is the twenty fifth', { scope: 'slack:private:hr' })]);
    expect(rowOf('payroll day is the twenty fifth')?.scope).toBe('slack:private:hr');
  });

  it.each([
    ['personal:private:sam', 'personal to one person on a server'],
    ['quarantine:private:personal:private:sam', 'personal to one person on a server'],
    ['quarantine:private:github:public:acme/app', 'still waiting for review'],
  ])('leaves out a note in the scope %s and says so', async (scope, why) => {
    const { stderr } = await importRows('--file', [exported('my review is on monday', { scope })]);
    expect(stderr).toContain(`Left out, ${why}: 1.`);
    expect(stderr).toContain('A note that is in this store already stays as it is.');
    expect(contents()).toEqual([]);
  });

  it('takes the current one of two equal notes', async () => {
    const text = 'use postgres for the ledger store';
    await importRows('--file', [exported(text, { confidence: 'stale', tags: ['superseded'] }), exported(text)]);
    expect(rowOf(text)).toMatchObject({ confidence: 'observed', tags: ['imported'] });
  });

  it('keeps the question in front of its answer, in place of a bare answer', async () => {
    const answer = 'yes, always do it';
    const asked = `should we squash each pull request?\n${answer}`;
    await importRows('--file', [{ content: answer }]);
    await importRows('--file', [exported(answer, { lead_in: 'should we squash each pull request?' })]);
    expect(rowOf(answer)?.supersededBy).toBe(rowOf(asked)?.id);
    expect(contents()).toEqual([asked, answer]);
  });

  it('refuses an answer that was rejected without its question', async () => {
    await runVerb('reject', '--value', 'yes, always do it', '--reason', 'out of date');
    await importRows('--file', [exported('yes, always do it', { lead_in: 'should we squash?' })]);
    expect(contents()).toEqual([]);
  });

  it.each([
    ['an object with no list', { user: { display_name: 'Sam Example' } }, /JSON without a list of memories/],
    [
      'a list of chats',
      [{ name: 'Chat', chat_messages: [{ text: 'we picked Postgres' }] }],
      /no memories in a known shape/,
    ],
  ])('refuses %s and imports nothing', async (_name, data, message) => {
    writeFileSync(join(cwd, 'data.json'), JSON.stringify(data, null, 2));
    for (const flag of ['--claude', '--chatgpt', '--file']) {
      const r = await hippo(flag, 'data.json');
      expect([flag, r.status, r.stderr]).toEqual([flag, 1, expect.stringMatching(message)]);
    }
    expect(contents()).toEqual([]);
  });
});

describe('hippo import of a note an older release cut at 1000 characters', () => {
  const long = `Crane notes: ${'the winch needs oil every third day. '.repeat(50)}then lock the gate.`;
  const cut = long.slice(0, 1000);
  const chatgpt = { source: 'import:chatgpt', tags: ['imported', 'chatgpt'], confidence: 'observed' } as const;

  /** Stores the row the older release left, with `change` made to it since. */
  function storeCut(change: Partial<MemoryEntry> = {}, root = hippoRoot): void {
    writeEntry(root, { ...createMemory(cut, { ...chatgpt, tags: [...chatgpt.tags] }), ...change });
  }
  async function importChatGPT(notes: readonly string[], ...args: string[]): Promise<void> {
    writeFileSync(join(cwd, 'export.json'), JSON.stringify(notes));
    const r = await hippo('--chatgpt', 'export.json', ...args);
    expect(r.status, r.stderr).toBe(0);
  }
  const live = (root = hippoRoot): string[] =>
    loadAllEntries(root, 'default')
      .filter((e) => e.supersededBy === null)
      .map((e) => e.content)
      .sort();

  it.each([
    ['--chatgpt', 'export.json', JSON.stringify([long]), 'import:chatgpt', ['imported', 'chatgpt']],
    ['--claude', 'memory.json', JSON.stringify([long]), 'import:claude', ['imported', 'claude']],
    ['--cursor', '.cursorrules', `- ${long}\n`, 'import:cursor', ['imported', 'cursor']],
    ['--file', 'notes.txt', long, 'import:file', ['imported']],
    ['--markdown', 'notes.md', `## Yard\n\n- ${long}\n`, 'import:markdown', ['imported', 'yard']],
  ])('%s puts the whole note in place of the cut one, once', async (flag, file, body, source, tags) => {
    storeCut({ source, tags });
    writeFileSync(join(cwd, file), body);

    await hippo(flag, file, '--dry-run');
    expect(live()).toEqual([cut]);

    await hippo(flag, file);
    await hippo(flag, file);

    const rows = loadAllEntries(hippoRoot, 'default');
    const whole = rows.find((e) => e.content === long);
    expect(rows.map((e) => [e.content, e.supersededBy])).toEqual([
      [cut, whole?.id],
      [long, null],
    ]);
  });

  it('does so in the global store', async () => {
    const globalRoot = join(cwd, 'global-hippo');
    initTestStore(globalRoot);
    storeCut({}, globalRoot);
    await importChatGPT([long], '--global');
    expect(live(globalRoot)).toEqual([long]);
  });

  it('does so when the whole note is stored already', async () => {
    writeEntry(hippoRoot, createMemory(long, { ...chatgpt, tags: [...chatgpt.tags] }));
    storeCut();
    await importChatGPT([long]);
    expect(live()).toEqual([long]);
  });

  it('knows a cut that split an emoji', async () => {
    const split = `${long.slice(0, 999)}${String.fromCodePoint(0x1f600)} and the rest of the note`;
    storeCut({ content: split.slice(0, 1000) });
    await importChatGPT([split]);
    expect(live()).toEqual([split]);
  });

  it.each<[string, Partial<MemoryEntry>]>([
    ['a pinned row', { pinned: true }],
    ['a row a person gave a tag', { tags: ['imported', 'chatgpt', 'crane'] }],
    ['a row a person took a tag from', { tags: ['imported'] }],
    ['a row in a scope', { scope: 'team:yard' }],
    ['a row of another project', { originProject: 'another-yard' }],
    ['a row with feedback', { outcomePositive: 1 }],
    ['a row a person stated', { source: 'cli', confidence: 'verified' }],
    ['a row of another tenant', { tenantId: 'other' }],
    ['a shorter note of its own', { content: long.slice(0, 990) }],
    ['a longer note of its own', { content: long.slice(0, 1010) }],
  ])('leaves %s', async (_name, change) => {
    storeCut(change);
    await importChatGPT([long]);
    const [kept] = loadAllEntries(hippoRoot, change.tenantId ?? 'default').filter((e) => e.content !== long);
    expect(kept).toMatchObject({ supersededBy: null, ...change });
    expect(live()).toContain(long);
  });

  it('leaves a 1000-character note the import itself holds', async () => {
    storeCut();
    await importChatGPT([cut, long]);
    expect(live()).toEqual([cut, long]);
  });
});

describe('hippo import of markdown that 3.37.0 imported', () => {
  const RULE = 'Never run it on Friday';
  const HEADED = `## Release process\n\n- ${RULE}\n`;

  /** Stores a row as 3.37.0 left it, with `change` made to it since. */
  function storeOld(content: string, change: Partial<MemoryEntry> = {}): void {
    const row = createMemory(content, { source: 'import:file', tags: ['imported'], confidence: 'observed' });
    writeEntry(hippoRoot, { ...row, ...change });
  }
  async function importNotes(body: string, flag = '--file'): Promise<void> {
    writeFileSync(join(cwd, 'notes.md'), body);
    const r = await hippo(flag, 'notes.md');
    expect(r.status, r.stderr).toBe(0);
  }
  const live = (): string[] =>
    loadAllEntries(hippoRoot, 'default')
      .filter((e) => e.supersededBy === null)
      .map((e) => e.content)
      .sort();

  it.each([
    ['--file', 'import:file', ['imported']],
    ['--claude', 'import:claude', ['imported', 'claude']],
    ['--cursor', 'import:cursor', ['imported', 'cursor']],
  ])('%s puts the note with its heading in place of the old row, once', async (flag, source, tags) => {
    storeOld(RULE, { source, tags });
    await importNotes(HEADED, flag);
    const first = loadAllEntries(hippoRoot, 'default');
    const headed = first.find((e) => e.content === `Release process: ${RULE}`);
    expect(first.map((e) => [e.content, e.supersededBy])).toEqual([
      [RULE, headed?.id],
      [`Release process: ${RULE}`, null],
    ]);

    await importNotes(HEADED, flag);
    expect(loadAllEntries(hippoRoot, 'default')).toEqual(first);
  });

  // The old rows are what `hippo import --file` of 3.37.0 stored for each body; the cut is older.
  const oil = 'the winch needs oil every third day. '.repeat(50).trim();
  it.each<[string, string, string[]]>([
    [
      'a paragraph right under its heading',
      '## Release process\nTag the build first\nand wait for the check.\n',
      ['## Release process Tag the build first and wait for the check.'],
    ],
    ['a wrapped bullet', '## Crane\n- Grease the winch\n  and lock the gate\n', ['Grease the winch and lock the gate']],
    [
      'a bullet with bullets under it',
      '## Crane\n- Start of the day:\n  - grease the winch\n  1. check the brake\n\n  Then open the yard.\n',
      ['Start of the day:', 'grease the winch', 'check the brake', 'Then open the yard.'],
    ],
    [
      'a code block with a comment',
      '## Crane\n```bash\n# install deps first\nnpm ci\n```\n',
      ['## Crane ```bash', '# install deps first npm ci ```'],
    ],
    ['a note cut at 1000 characters', `## Crane\n- ${oil}\n`, [oil.slice(0, 1000)]],
  ])('replaces each old row of %s', async (_name, body, old) => {
    for (const content of old) storeOld(content);
    await importNotes(body);
    expect(live()).toEqual([expect.stringMatching(/^(?:Crane|Release process):\s/)]);
  });

  // The old rows are what `hippo import --cursor` of 3.37.0 stored for each body.
  const COMPACT =
    '# Style\n- Write concise code here\n# Naming rules\nUse lowercase with dashes.\n- Use pnpm for every install\n';
  it.each<[string, string, string[], string[]]>([
    [
      'headings with no blank line',
      COMPACT,
      ['Write concise code here # Naming rules Use lowercase with dashes.', 'Use pnpm for every install'],
      [
        'Naming rules: Use lowercase with dashes.',
        'Naming rules: Use pnpm for every install',
        'Style: Write concise code here',
      ],
    ],
    [
      'a line that is only #',
      'Write tests before the code.\n#\nUse tabs in Go files.\n- Keep the build green\n  - tell when it breaks\n',
      ['Write tests before the code.', 'Use tabs in Go files.', 'Keep the build green', 'tell when it breaks'],
      ['Keep the build green\n  - tell when it breaks', 'Use tabs in Go files.', 'Write tests before the code.'],
    ],
    [
      'a code block',
      '## Crane\n```bash\n#\n# install deps first\nnpm ci\n```\n',
      ['## Crane ```bash', '# install deps first npm ci ```'],
      ['Crane:\n```bash\n#\n# install deps first\nnpm ci\n```'],
    ],
  ])('--cursor leaves no rule twice after %s', async (_name, body, old, now) => {
    for (const content of old) storeOld(content, { source: 'import:cursor', tags: ['imported', 'cursor'] });
    writeFileSync(join(cwd, '.cursorrules'), body);
    await hippo('--cursor', '.cursorrules');
    expect(live()).toEqual(now);
    expect((await hippo('--cursor', '.cursorrules')).stdout).toMatch(/Imported: +0/);
    await importNotes(body, '--cursor');
    expect(live()).toEqual(now);
  });

  it('--cursor puts the note with the same line in place of an old row, not one with a word of it', async () => {
    const change = { source: 'import:cursor', tags: ['imported', 'cursor'] };
    storeOld('React Query for all server state in the app', change);
    writeFileSync(join(cwd, '.cursorrules'), '# Stack\n- React\n- React Query for all server state in the app\n');
    await hippo('--cursor', '.cursorrules');
    const rows = loadAllEntries(hippoRoot, 'default');
    const whole = rows.find((e) => e.content === 'Stack: React Query for all server state in the app');
    expect(rows.find((e) => e.supersededBy)?.supersededBy).toBe(whole?.id);
    expect(live()).toEqual(['Stack: React', whole?.content]);
  });

  it.each<[string, Partial<MemoryEntry>]>([
    ['put in other words', { content: 'Never run it on a Friday' }],
    ['pinned', { pinned: true }],
    ['gave a tag', { tags: ['imported', 'crane'] }],
    ['stated', { source: 'cli', confidence: 'verified' }],
  ])('leaves a row that a person %s', async (_name, change) => {
    storeOld(RULE, change);
    await importNotes(HEADED);
    expect(live()).toEqual([change.content ?? RULE, `Release process: ${RULE}`]);
  });

  it('leaves a row whose text the file also holds as a note of its own', async () => {
    storeOld(RULE);
    await importNotes(`- ${RULE}\n\n${HEADED}`);
    expect(live()).toEqual([RULE, `Release process: ${RULE}`]);
  });

  it('--markdown puts a bullet with bullets under it in place of the old rows', async () => {
    const change = { source: 'import:markdown', tags: ['imported', 'crane'] };
    for (const content of ['Start of the day:', 'grease the winch']) storeOld(content, change);
    await importNotes('## Crane\n- Start of the day:\n  - grease the winch\n', '--markdown');
    expect(live()).toEqual(['Start of the day:\n  - grease the winch']);
  });

  const idOf = (content: string): string => loadAllEntries(hippoRoot, 'default').find((e) => e.content === content)!.id;

  it.each([
    ['replaced', ['supersede', 'Never run it on Thursday'], 'Never run it on Thursday'],
    ['invalidated', ['invalidate', '--id'], RULE],
  ])('leaves out a note whose old row a person %s', async (_name, [verb, ...rest], left) => {
    storeOld(RULE);
    const args = verb === 'supersede' ? [idOf(RULE), ...rest] : [...rest, idOf(RULE)];
    expect((await runVerb(verb!, ...args)).status).toBe(0);
    for (const dry of [['--dry-run'], []]) {
      writeFileSync(join(cwd, 'notes.md'), HEADED);
      expect((await hippo('notes.md', ...dry)).stdout).toMatch(/Imported: +0\n +Skipped \(dedup\/noise\): +1/);
    }
    expect(live()).toEqual([left]);
  });

  it('keeps a rule under each heading that holds it, though the first took the old row', async () => {
    storeOld(RULE);
    await importNotes(`## Winch\n- ${RULE}\n\n## Crane\n- ${RULE}\n`);
    await importNotes(`## Winch\n- ${RULE}\n\n## Hoist\n- ${RULE}\n`);
    expect(live()).toEqual([`Crane: ${RULE}`, `Hoist: ${RULE}`, `Winch: ${RULE}`]);
  });

  it.each([
    ['forget', []],
    ['reject', ['--reason', 'wrong']],
  ])('%s of the new note takes the old row, and the memory sleep had merged from it', async (verb, why) => {
    const rules = ['on tuesday after the morning standup', 'with a signed tag on tuesday', 'on tuesday with two votes'];
    for (const rule of rules) storeOld(`billing deploys run ${rule}`);
    expect((await runVerb('sleep', '--no-share')).status).toBe(0);
    expect(live().filter((text) => text.includes(rules[0]!))).toHaveLength(2);
    await importNotes(`## Billing\n${rules.map((rule) => `- billing deploys run ${rule}\n`).join('')}`);

    const old = idOf(`billing deploys run ${rules[0]}`);

    const { stdout } = await runVerb(verb, idOf(`Billing: billing deploys run ${rules[0]}`), ...why);

    expect(stdout).toContain(old);
    expect(contents().filter((text) => text.includes(rules[0]!))).toEqual([]);
  });
});

describe('hippo import counts', () => {
  const GOOD = 'the staging database is reset every night';
  const REJECTED = 'the launch word is bananas';
  const NOTES = ['ok', GOOD, GOOD, REJECTED];
  const BULLETS = NOTES.map((note) => `- ${note}\n`).join('');

  it.each([
    ['--file', 'notes.txt', NOTES.join('\n')],
    ['--file', 'notes.json', JSON.stringify(NOTES)],
    ['--chatgpt', 'notes.txt', NOTES.join('\n')],
    ['--claude', 'notes.md', BULLETS],
    ['--cursor', '.cursorrules', BULLETS],
    ['--markdown', 'notes.md', BULLETS],
  ])('%s %s finds as many notes as it imports, skips and rejects', async (flag, file, body) => {
    await runVerb('reject', '--value', REJECTED, '--reason', 'out of date');
    writeFileSync(join(cwd, file), body);
    for (const args of [['--dry-run'], []]) {
      const { stdout } = await hippo(flag, file, ...args);
      const counts = [...stdout.matchAll(/^ +(?:Source|Imported|Skipped|Rejected).*: +(\d+)$/gm)].map((m) => m[1]);
      expect(counts).toEqual(['4', '1', '2', '1']);
    }
  });
});

describe('hippo import embedding backfill', () => {
  const notes =
    '# Build notes\n\n- the release build needs node 22 or newer\n- run the migration before the deploy step\n';
  const FILE = ['--markdown', 'notes.md'];
  const VAULT = ['--vault', 'vault', '--name', 'notes'];

  /** Runs `hippo import <args>` against an embedding server and returns the warnings logged before the command returned. */
  async function importWithEmbeddings(
    status: number,
    args: readonly string[] = FILE,
  ): Promise<{ stdout: string; warnings: string[] }> {
    const embeddings = await startHashedEmbeddings();
    embeddings.setStatus(status);
    const config = { embeddings: { provider: 'openai', model: 'hashed-16', apiBaseUrl: embeddings.url } };
    writeFileSync(join(hippoRoot, 'config.json'), JSON.stringify(config));
    vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
    writeFileSync(join(cwd, 'notes.md'), notes);
    mkdirSync(join(cwd, 'vault'));
    writeFileSync(join(cwd, 'vault', 'deploy.md'), '# Deploy\nThe deploy runs from the main branch only.\n');
    writeFileSync(join(cwd, 'vault', 'cache.md'), '# Cache\nThe cache is cleared every night at two.\n');
    const warnings: string[] = [];
    const warn = vi.spyOn(log, 'warn').mockImplementation((line) => {
      warnings.push(line);
    });
    try {
      const { stdout } = await hippo(...args);
      return { stdout, warnings };
    } finally {
      warn.mockRestore();
      await embeddings.close();
    }
  }

  // The command's store runtime closes as the command returns, so the backfill must settle by then.
  it('embeds the imported rows before the command returns', async () => {
    const { stdout, warnings } = await importWithEmbeddings(200);
    expect(stdout).toMatch(/Imported: +2/);
    expect(warnings).toEqual([]);
    expect(Object.keys(loadEmbeddingIndex(hippoRoot))).toHaveLength(2);
  });

  it('reports a backfill the embedding server fails before the command returns', async () => {
    const { stdout, warnings } = await importWithEmbeddings(500);
    expect(stdout).toMatch(/Imported: +2/);
    expect(contents()).toHaveLength(2);
    expect(warnings).toEqual([
      expect.stringMatching(/^import: embedding backfill failed \(.+\); 2 rows have no vector; run 'hippo embed'/),
    ]);
  });

  it('embeds the rows a vault import writes before the command returns', async () => {
    const { stdout, warnings } = await importWithEmbeddings(200, VAULT);
    expect(stdout).toMatch(/Imported: +2/);
    expect(warnings).toEqual([]);
    expect(Object.keys(loadEmbeddingIndex(hippoRoot))).toHaveLength(2);
  });

  it('reports a vault backfill the embedding server fails before the command returns', async () => {
    const { stdout, warnings } = await importWithEmbeddings(500, VAULT);
    expect(stdout).toMatch(/Imported: +2/);
    expect(warnings).toEqual([
      expect.stringMatching(/^import: embedding backfill failed \(.+\); 2 rows have no vector; run 'hippo embed'/),
    ]);
  });

  it('a backfill that fails still imports, and warns with the rows left without a vector and the command that finishes them', async () => {
    // An API provider with no key makes the backfill reject after the rows are saved.
    writeFileSync(join(hippoRoot, 'config.json'), JSON.stringify({ embeddings: { provider: 'openai', model: 'm' } }));
    writeFileSync(join(cwd, 'notes.md'), notes);
    vi.stubEnv('OPENAI_API_KEY', '');
    const warnings: string[] = [];
    const warn = vi.spyOn(log, 'warn').mockImplementation((line) => {
      warnings.push(line);
    });

    const r = await hippo('--markdown', 'notes.md').finally(() => warn.mockRestore());

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Imported: +2/);
    expect(contents()).toHaveLength(2);
    expect(warnings).toEqual([
      expect.stringMatching(
        /^import: embedding backfill failed \(.*OPENAI_API_KEY is not set.*\); 2 rows have no vector; run 'hippo embed' to backfill$/,
      ),
    ]);
  });
});

describe('hippo import --vault', () => {
  it('imports each note once, skips unchanged notes, and archives a note deleted from the vault', async () => {
    const vault = join(cwd, 'vault');
    mkdirSync(vault);
    // A zero byte in a file must not cut the note there.
    writeFileSync(join(vault, 'deploy.md'), '# Deploy\nThe deploy runs\0 from the main branch only.\n');
    writeFileSync(join(vault, 'cache.md'), '# Cache\nThe cache is cleared every night at two.\n');

    expect((await hippo('--vault', vault, '--name', 'notes')).stdout).toMatch(/Notes found: +2\n +Imported: +2/);
    expect(contents().join('\n')).toMatch(/cache is cleared[\s\S]*deploy runs\uFFFD from the main branch only/);

    expect((await hippo('--vault', vault, '--name', 'notes')).stdout).toMatch(/Skipped \(unchanged\): +2/);

    rmSync(join(vault, 'cache.md'));
    const synced = await hippo('--vault', vault, '--name', 'notes');
    expect(synced.stdout).toMatch(/Archived \(removed\): +1/);
    expect(contents().join('\n')).not.toContain('cache is cleared');
    expect(contents().join('\n')).toContain('deploy runs');
  });

  it('refuses an empty folder for a vault the store holds notes of, and archives nothing', async () => {
    mkdirSync(join(cwd, 'vault'));
    mkdirSync(join(cwd, 'unmounted'));
    writeFileSync(join(cwd, 'vault', 'a.md'), 'the api port is 4000\n');
    await hippo('--vault', 'vault', '--name', 'notes');

    const r = await hippo('--vault', 'unmounted', '--name', 'notes');

    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('Nothing was archived')]);
    expect(contents()).toEqual(['the api port is 4000\n']);
  });

  it('refuses a missing folder, a missing --name, --global and an empty --scope', async () => {
    const vault = join(cwd, 'vault');
    mkdirSync(vault);
    const cases: Array<[string[], RegExp]> = [
      [['--vault', join(cwd, 'nope'), '--name', 'n'], /Vault folder not found/],
      [['--vault', vault], /requires --name <vault>/],
      [['--vault', vault, '--name', 'n', '--global'], /does not support --global/],
      [['--vault', vault, '--name', 'n', '--scope', ' '], /--scope requires a value\. Nothing was changed/],
      [['--markdown', join(cwd, 'missing.md')], /File not found/],
      [['--markdown', vault], /is a folder\. Give one file, or use hippo import --vault/],
      [[], /Usage: hippo import/],
    ];
    for (const [args, message] of cases) {
      const r = await hippo(...args);
      expect([args.join(' '), r.status]).toEqual([args.join(' '), 1]);
      expect(r.stderr).toMatch(message);
    }
    expect(contents()).toEqual([]);
  });
});

it.each([
  [
    'UTF-16 with its mark, as PowerShell 5.1 writes for >',
    Buffer.from('\ufeff- the release build needs node 22\r\n', 'utf16le'),
  ],
  ['UTF-8 with a mark', Buffer.from('\ufeff- the release build needs node 22\r\n')],
])('hippo import reads a text file saved as %s', async (_encoding, bytes) => {
  writeFileSync(join(cwd, 'notes.txt'), bytes);
  mkdirSync(join(cwd, 'vault'));
  writeFileSync(join(cwd, 'vault', 'note.md'), bytes);
  for (const args of [
    ['--file', 'notes.txt'],
    ['--markdown', 'notes.txt'],
    ['--vault', 'vault', '--name', 'v'],
  ]) {
    const r = await hippo(...args);
    expect(r.status, r.stderr).toBe(0);
  }
  expect(contents().length).toBeGreaterThan(0);
  for (const content of contents()) expect(content).toMatch(/^(?:- )?the release build needs node 22(?:\r\n)?$/);
});
