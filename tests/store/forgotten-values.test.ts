// The marks a deleted note leaves: which words they stand for, where and when they count, and what they never hold.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  autoShareToGlobal,
  forget,
  promote,
  quarantineEdit,
  rawArchive,
  reject,
  remember,
  shareToGlobal,
  sleepWholeStore,
  supersede,
  syncFromGlobal,
  unreject,
} from '../../src/api/index.js';
import { conflictResolve } from '../../src/api/memories/conflicts.js';
import { retrieve } from '../../src/api/recall/recall.js';
import { dormantForget, dormantRestore } from '../../src/api/sleep/dormant.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { ForgottenCheck } from '../../src/base/ports/store/rejections.js';
import { deletedForms, markOf, wordCount, wordRuns } from '../../src/base/records/forgotten-value.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { getMeta } from '../../src/db/meta.js';
import { importGenericFile } from '../../src/entry/importers.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { askInWrite, markForgotten } from '../../src/store/sqlite/review/forgotten.js';
import { handleMessageDeleted } from '../../src/surface/connectors/slack/deletion.js';
import { messageRef } from '../../src/surface/connectors/slack/ref.js';
import { runCapture } from '../../src/surface/capture/command.js';
import { captureSessionTexts } from '../../src/surface/capture/session-texts.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, openStoreAt } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { listMemoryConflicts, replaceDetectedConflicts } from '../_helpers/root-forms-parts/conflicts.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry } = sessionPerTest();

const NOTE = 'Never deploy the Alder service on Friday';
const PROJECT = { name: 'acme/birch', legacyName: 'birch', aliases: ['acme/birch-old'] } as const;
const NAMES = ['acme/birch', 'acme/birch-old', 'birch'];
const ANA = 'personal:private:ana';

type Row = Partial<MemoryEntry> & Pick<MemoryEntry, 'content'>;
const said = (content: string, over: Partial<MemoryEntry> = {}): Row => ({ content, ...over });

/** Whether `text`, said before the delete of `deleted`, holds its words. */
function holds(deleted: string, text: string): boolean {
  return rowHolds(said(deleted), said(text));
}
function rowHolds(deleted: Row, text: Row): boolean {
  const forms = new Set(deletedForms(deleted));
  return wordRuns(text, [...new Set([...forms].map(wordCount))]).some((run) => forms.has(run));
}

describe('which texts hold the words of a deleted note', () => {
  it.each([
    'Remember this: X',
    'X, please add it to the docs.',
    'Hi, X.',
    'X because the CI is slow',
    'Please forget that X',
    'FYI: X',
    'X since May',
    'No, X',
    'No X',
    'X on main only. Forget the old note.',
    '- [ ] X',
    '1. X',
    '> X',
    '**X**',
    '`X`',
    '\u201cX\u201d',
    '| 1 | X |',
  ])('a text said before the delete: %s', (around) => {
    const rule = 'Use tabs in this repo';
    expect(holds(`${rule}.`, around.replace('X', rule))).toBe(true);
    expect(holds(rule, around.replace('X', 'Use spaces in this repo'))).toBe(false);
  });

  it.each([
    "Always use `hippo`'s CLI here",
    'Never edit `src`/`tests` files by hand',
    'Always use the `pnpm`-based build',
    'Set *a*b and __init__ in snake_case first',
    'Always read cafe\u0301_menu.md first',
  ])('the text itself, with signs inside its words: %s', (text) => {
    expect(holds(text, text)).toBe(true);
    expect(holds(text, `Remember this: ${text}.`)).toBe(true);
  });

  it.each([
    ['a wrapped line', 'We use tabs here', 'We use\ntabs here'],
    ['a curly apostrophe', "Don't use tabs here", 'Don\u2019t use tabs here'],
    ['a link', 'Read the guide first', 'Read the [guide](https://alder.example/a_b) first'],
    ['a label and a source', 'Deploys: use the blue button', 'Use the blue button'],
    ['a label in brackets', '[git] use the blue button', 'Use the blue button'],
    ['a label with a dash', 'Contact - ask Dana Miles first', 'Ask Dana Miles first'],
    ['a source in brackets', 'Use the blue button (Sam, 12 May).', 'Use the blue button.'],
    ['one sentence of a longer note', 'Looks good to me. Use the blue button. Thanks.', 'use the blue button'],
    [
      'a later sentence that opens with "Note-taking"',
      'We use Alder. Note-taking stays in it.',
      'Note-taking stays in it',
    ],
    [
      'a later sentence that opens with "Remember that\'s"',
      "Go on. Remember that's the rule.",
      "Remember that's the rule",
    ],
    ['a later sentence that opens with a file name', 'We use Alder. Note.md holds the plan.', 'Note.md holds the plan'],
    ['a later sentence with two brackets after a link', 'We use Alder. See [d](x)(y) for it.', 'See [d](x)(y) for it'],
    ['one line of a list', 'Rules:\n- use the blue button\n- ask Dana', 'Use the blue button'],
    [
      'Chinese',
      '\u4f7f\u7528\u5236\u8868\u7b26\u7f29\u8fdb\u4ee3\u7801',
      '\u8bf7\u4f7f\u7528\u5236\u8868\u7b26\u7f29\u8fdb\u4ee3\u7801\u3002',
    ],
    ['two words that are the whole text', 'Use pnpm.', 'use pnpm'],
    ['two words after an opening request', 'Use pnpm.', 'Please use pnpm.'],
    ['two words after a label', 'Use pnpm.', 'Note this: Use pnpm.'],
    ['two words without the label of the deleted text', 'Remember this: Use pnpm.', 'Use pnpm.'],
  ])('%s', (_name, deleted, text) => {
    expect(holds(deleted, text)).toBe(true);
  });

  it.each([
    ['C# for C++', 'Use C++ for the service', 'Use C# for the service'],
    ['<= for >=', 'We need Node >= 22 here', 'We need Node <= 22 here'],
    ['53 for 5*3', 'Set the size to 5*3 now', 'Set the size to 53 now'],
    ['$50 for 50%', 'The fee is 50% of it', 'The fee is $50 of it'],
    ['-5 for 5', 'Set the offset to 5 hours', 'Set the offset to -5 hours'],
    ['a "not" word before it', 'Deploy on a Friday', 'Never deploy on a Friday. Delete the old note.'],
    ['a "not" word before a bold part', 'Deploy on a Friday', 'Never **deploy on a Friday**.'],
    ['no need', 'Use pnpm in here', 'No need to use pnpm in here any more'],
    ['two words of a longer text', 'Use pnpm.', 'Please use pnpm here.'],
    ['a sentence of two words in a longer note', 'Go on. Then fix the page header.', 'Go on. Tell me the time.'],
    [
      'three signs in a Chinese list',
      '- \u7528\u5236\u8868\n- \u5148\u8dd1\u6d4b\u8bd5\u518d\u63d0\u4ea4',
      '\u6211\u4eec\u7528\u5236\u8868',
    ],
    ['a line that opens a list', 'These are the rules:\n- ask Dana Miles', 'These are the rules of chess'],
  ])('is another text: %s', (_name, deleted, text) => {
    expect(holds(deleted, text)).toBe(false);
  });

  it('counts the first 40 words of a sentence, with more before and after it', () => {
    const words = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
    expect(holds(words, `I said ${words} and so on`)).toBe(true);
    const first = (n: number) => words.split(' ').slice(0, n).join(' ');
    expect(holds(words, `${first(40)} and other words`)).toBe(true);
    expect(holds(words, first(39))).toBe(false);
  });

  it('counts a text with a lead-in, and one sleep made, only whole', () => {
    const answer = said('Yes, always do that.', { leadIn: 'Run the linter?' });
    expect(rowHolds(answer, answer)).toBe(true);
    expect(rowHolds(answer, said('Yes, always do that.'))).toBe(false);
    expect(rowHolds(answer, said('Yes, always do that.', { leadIn: 'Push to main?' }))).toBe(false);
    const merged = said('Use the blue button. Ask Dana Miles first.', { source: 'consolidation' });
    expect(rowHolds(merged, merged)).toBe(true);
    expect(rowHolds(merged, said('Use the blue button.'))).toBe(false);
  });

  it('counts the sentences of a session digest and not its line of files', () => {
    const digest = said('Fixed the login page today.\nChanged: src/a.ts src/b.ts', {
      source: 'session-digest',
      tags: ['session-digest'],
    });
    expect(rowHolds(digest, said('Fixed the login page today.'))).toBe(true);
    expect(rowHolds(digest, said('Changed: src/a.ts src/b.ts'))).toBe(false);
    expect(deletedForms({ ...digest, source: 'cli', tags: [] })).toContain('changed src/a.ts src/b.ts');
  });

  it('counts the text as the capture masks it too', () => {
    const note = 'Mail the invoice to dana@alder.example today';
    expect(deletedForms(said(note))).toContain('mail the invoice to dana@alder.example today');
    expect(deletedForms(said(note))).toContain('mail the invoice to email today');
  });
});

// Marks stored by an older hippo match only the same forms: a change here makes every stored mark useless.
describe('the words of a stored mark', () => {
  it.each([
    [NOTE, ['never deploy the alder service on friday']],
    [
      'Mail /home/alice/build/cache to dana@alder.example',
      [
        'mail /home/alice/build/cache to email',
        'mail /home/alice/build/cache to dana@alder.example',
        'mail home /build/cache to email',
      ],
    ],
    [
      'Remember this: Backend: always use tabs (Sam, 12 May).',
      [
        'remember this backend always use tabs sam 12 may',
        'backend always use tabs sam 12 may',
        'always use tabs',
      ],
    ],
    [
      'Use C++ >= 17, not C#.\n2. Don\u2019t mock.',
      ["use c++ >= 17 not c# don't mock", "use c++ >= 17 not c# 2 don't mock", 'use c++ >= 17 not c#'],
    ],
    ['\u5148\u8dd1\u6d4b\u8bd5\u3002', ['\u5148 \u8dd1 \u6d4b \u8bd5']],
    ['?!', []],
  ])('%j', (text, forms) => {
    expect(deletedForms(said(text))).toEqual(forms);
  });

  it('are at most 40 for a form and 200 forms for a note', () => {
    const long = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} says a thing.`);
    const forms = deletedForms(said(long.join(' ')));
    expect(forms).toHaveLength(200);
    expect(Math.max(...forms.map(wordCount))).toBe(40);
  });
});

describe('a bad text of 64 KB', () => {
  const KB64 = 65_536;
  it.each([
    ' ',
    '(',
    ')',
    '[',
    '](',
    ':',
    ',',
    '.',
    '. ',
    '"',
    '\u2019',
    '*',
    '_',
    '`',
    '-',
    '- ',
    '#',
    '\n',
    '\n- ',
    'a: ',
    'a - ',
    'to ',
    'no ',
    'a. ',
    '[a](',
    '(a) ',
    '1. ',
    '\u4e2d',
    '\u3002',
    'and ',
    'note: ',
    '\u2026',
    '@a.b ',
  ])('of %j takes no more than linear time', (part) => {
    const text = said(part.repeat(Math.ceil(KB64 / part.length)));
    const start = performance.now();
    deletedForms(text);
    wordRuns(text, [1]);
    // The slowest takes about 0.1 s; one pattern that looks back over the text takes many seconds.
    expect(performance.now() - start).toBeLessThan(1_500);
  });
});

describe('where and when a mark counts', () => {
  let root: string;
  let ctx: FullContext;

  beforeEach(() => {
    vi.stubEnv('HIPPO_HOME', makeRoot('forgotten-global'));
    root = makeRoot('forgotten');
    ctx = apiCtx(root);
  });

  function add(content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
    const row = { ...createMemory(content), originProject: 'acme/birch', ...over };
    writeEntry(root, row);
    return row;
  }

  const forgetAsAna = (id: string) =>
    forget(apiCtx(root, 'default', { subject: 'api_key:ana', role: 'member', owner: 'ana', scopes: [] }), id);

  /** Whether a chat of `over`'s place saves the words of the note. */
  async function held(over: Partial<MemoryEntry> = {}, check: Partial<ForgottenCheck> = {}, tenantId = 'default') {
    const row = { content: `Remember: ${NOTE}.`, scope: null, originProject: 'acme/birch', ...over };
    return (await ctx.store.rejections.forgottenAmong?.(tenantId, [{ row, projectNames: NAMES, ...check }]))?.[0];
  }

  it('blocks the masked chat save of a deleted note containing a key', async () => {
    const key = 'AKIA' + 'EXAMPLE0'.repeat(2);
    await forget(ctx, add(`Rotate the Alder key ${key} before Friday`).id);
    expect(await held({ content: 'Remember this: Rotate the Alder key [REDACTED] before Friday.' })).toBe(true);
    expect(await held({ content: 'Rotate the Cedar key [REDACTED] before Friday.' })).toBe(false);
  });

  it('checks one entry against 10,000 marks', async () => {
    await forget(ctx, add(NOTE).id);
    onHandle(root, (db) =>
      db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 9999)
      INSERT INTO forgotten_values SELECT 'default', printf('%064x', i), '', 1 + i % 40, '2026-01-01' FROM n
    `),
    );
    const start = performance.now();
    expect(await held({ content: 'Alder '.repeat(100) + NOTE })).toBe(true);
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it('checks 10,000 typed messages in order', async () => {
    await forget(ctx, add(NOTE).id);
    const checks = Array.from({ length: 10_000 }, (_, i) => ({
      row: { content: i === 9999 ? NOTE : `Please check the build of branch number ${i}` },
      projectNames: NAMES,
    }));
    const start = performance.now();
    const hits = await ctx.store.rejections.forgottenAmong!('default', checks);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(hits.indexOf(true)).toBe(9999);
  });

  it('holds the words back in the same project, under each name of it', async () => {
    await forget(ctx, add(NOTE, { originProject: 'birch' }).id);
    expect(await held()).toBe(true);
    expect(await held({ originProject: 'acme/cedar' }, { projectNames: ['acme/cedar'] })).toBe(false);
    expect(await held({ originProject: 'acme/cedar' })).toBe(false);
  });

  it('counts a note of every project in every project', async () => {
    await forget(ctx, add(NOTE, { originProject: '' }).id);
    expect(await held({ originProject: 'acme/cedar' }, { projectNames: ['acme/cedar'] })).toBe(true);
  });

  it('holds back nothing in another tenant', async () => {
    await forget(ctx, add(NOTE).id);
    expect(await held({}, {}, 'tenant-b')).toBe(false);
  });

  it('holds back nothing of another person or of the shared place, after a private note', async () => {
    await forgetAsAna(add(NOTE, { scope: ANA, owner: 'ana' }).id);
    expect(await held({ scope: ANA })).toBe(true);
    expect(await held({ scope: 'personal:private:bob' })).toBe(false);
    expect(await held()).toBe(false);
  });

  it('holds back a private copy after a shared note, and a public channel counts as shared', async () => {
    await forget(ctx, add(NOTE, { scope: 'slack:public:C1' }).id);
    expect([await held(), await held({ scope: ANA })]).toEqual([true, true]);
  });

  it.each([
    [null, null],
    ['slack:private:C1', 'slack:private:C1'],
  ])('counts a held note of scope %s where it was held from', async (scope, place) => {
    await forget(ctx, add(NOTE, { scope: quarantineScopeFor(scope) }).id);
    expect(await held({ scope: place })).toBe(true);
    expect(await held({ scope: 'personal:private:bob' })).toBe(scope === null);
  });

  it('counts what was said before the delete or at an unknown time, and nothing after it', async () => {
    await forget(ctx, add(NOTE).id);
    const at = '2026-06-01T12:00:00.000Z';
    onHandle(root, (db) => db.prepare('UPDATE forgotten_values SET forgotten_at = ?').run(at));
    const times = [undefined, at, 'no time', '2026-06-01T12:00:00.001Z'];
    const answers = await Promise.all(times.map((saidAt) => held({}, { saidAt })));
    expect(answers).toEqual([true, true, true, false]);
  });

  it.each([
    ['X', true],
    ['X, right?', true],
    ['X, but never on Monday', true],
    ['X and Y', true],
    ['Never X', false],
  ])('saves "%s" that the person says after the delete; an agent that says it stays out: %s', async (text, out) => {
    const rule = 'Use tabs in this repo';
    await forget(ctx, add(rule).id);
    const content = text.replace('X', rule);
    const ask = (saidAt?: string) => held({ content }, { saidAt });
    expect([await ask('2999-01-01T00:00:00.000Z'), await ask()]).toEqual([false, out]);
  });

  it('takes the later time when one mark stands for two deletes', async () => {
    await forget(ctx, add(NOTE).id);
    onHandle(root, (db) =>
      db.exec(`INSERT INTO forgotten_values
        SELECT tenant_id, mark, 'other', words, '2999-01-01T00:00:00.000Z' FROM forgotten_values`),
    );
    expect(await held({}, { saidAt: '2998-01-01T00:00:00.000Z' })).toBe(true);
  });

  it('moves the time forward at a second delete, and never back', async () => {
    const times = () => onHandle(root, (db) => db.prepare('SELECT forgotten_at FROM forgotten_values').all());
    onHandle(root, (db) => db.exec("INSERT INTO meta(key, value) VALUES ('forgotten_values_key', 'k')"));
    await forget(ctx, add(NOTE).id);
    const [first] = times();
    onHandle(root, (db) => db.exec("UPDATE forgotten_values SET forgotten_at = '2001-01-01T00:00:00.000Z'"));
    await forget(ctx, add(NOTE).id);
    expect(times()).toHaveLength(1);
    expect(JSON.stringify(times()[0]) >= JSON.stringify(first)).toBe(true);
    onHandle(root, (db) => db.exec("UPDATE forgotten_values SET forgotten_at = '2999-01-01T00:00:00.000Z'"));
    await forget(ctx, add(NOTE).id);
    expect(times()).toEqual([{ forgotten_at: '2999-01-01T00:00:00.000Z' }]);
  });
});

describe('what a delete writes', () => {
  let root: string;
  let ctx: FullContext;
  let globalRoot: string;

  beforeEach(() => {
    globalRoot = makeRoot('forgotten-global');
    vi.stubEnv('HIPPO_HOME', globalRoot);
    root = makeRoot('forgotten');
    ctx = apiCtx(root);
  });

  function add(content: string, over: Partial<MemoryEntry> = {}, at = root): MemoryEntry {
    const row = { ...createMemory(content), ...over };
    writeEntry(at, row);
    return row;
  }
  const marks = (at = root) =>
    onHandle(at, (db) => db.prepare('SELECT words, root FROM forgotten_values ORDER BY words').all());
  const chat = (text: string) => captureSessionTexts(ctx, { sessionId: 's1', project: PROJECT, texts: [text] });

  it('holds no text and no plain hash of it, in the table, in meta or in the audit log', async () => {
    const { id } = add(NOTE, { originProject: 'acme/birch' });
    await forget(ctx, id);
    expect(await chat(`${NOTE}.`)).toEqual({ captured: 0, skipped: 0, rejected: 1 });
    const kept = onHandle(root, (db) =>
      ['forgotten_values', 'meta', 'audit_log'].map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
    );
    const stored = JSON.stringify(kept).toLowerCase();
    const texts = [NOTE, ...deletedForms(said(NOTE))];
    const hashes = texts.map((text) => createHash('sha256').update(text).digest('hex').slice(0, 12));
    for (const secret of ['alder', ...hashes]) expect(stored).not.toContain(secret);
    expect(marks()).toHaveLength(1);
  });

  it('says so in its answer, but not for a note whose copy elsewhere can come back', async () => {
    expect(await forget(ctx, add(NOTE).id)).toMatchObject({ marked: true });
    const others = [{ source: 'consolidation' }, { source: 'agent-memory:codex:u-1/a/0123456789ab#1' }];
    for (const over of others) expect(await forget(ctx, add(NOTE, over).id)).not.toHaveProperty('marked');
    expect(await forget(ctx, add('?!?!').id)).not.toHaveProperty('marked');
    expect(await forget(apiCtx(globalRoot), add(NOTE, {}, globalRoot).id)).not.toHaveProperty('marked');
  });

  it('says nothing when the store does not know the marks', async () => {
    const { remove, ...entryWrites } = ctx.store.entryWrites;
    const older = {
      ...entryWrites,
      remove: async (removal: Parameters<NonNullable<typeof remove>>[0]) => {
        const { named: _named, ...known } = removal;
        return (await remove?.(known)) ?? { alongside: [] };
      },
    };
    const report = await forget({ ...ctx, store: { ...ctx.store, entryWrites: older } }, add(NOTE).id);
    expect(report).not.toHaveProperty('marked');
    expect(marks()).toEqual([]);
  });

  it('marks the named note only: no summary above it and no shared copy', async () => {
    const summary = add('Alder: a summary of three notes', {
      tags: ['dag-summary'],
      dagLevel: 2,
      confidence: 'inferred',
    });
    const note = add(NOTE, { dagParentId: summary.id, originProject: 'acme/birch' });
    const shared = await shareToGlobal(ctx, parseMemoryId(note.id), { force: true });
    expect(shared.kind).toBe('shared');
    await forget(ctx, note.id);
    expect(loadAllEntries(root, 'default')).toEqual([]);
    expect(loadAllEntries(globalRoot, 'default')).toEqual([]);
    expect(marks()).toEqual([{ words: wordCount(NOTE), root: '' }]);
    expect(marks(globalRoot)).toEqual([]);
  });

  it('is asked by the save after a reply too', async () => {
    const said = (role: 'user' | 'assistant', text: string) => ({ role, text });
    await forget(ctx, add(NOTE).id);
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [
        said('assistant', 'Added the retry and its test.'),
        said('user', `Remember this: ${NOTE}.`),
        said('assistant', 'Always run the linter before a commit.'),
      ],
      fromStart: false,
      dryRun: false,
      global: false,
    });
    const kept = loadAllEntries(root, 'default').map((row) => row.content);
    expect(kept).toEqual([expect.stringContaining('run the linter')]);
  });

  it('makes one key with the first mark and keeps it', async () => {
    const key = () =>
      onHandle(root, (db) => db.prepare("SELECT value FROM meta WHERE key = 'forgotten_values_key'").all());
    expect(key()).toEqual([]);
    await forget(ctx, add(NOTE).id);
    const [first] = key();
    expect(first).toEqual({ value: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await forget(ctx, add('Ask Dana Miles first').id);
    expect(key()).toEqual([first]);
  });

  it('is asked again when another program deletes a note while the marks are worked out', async () => {
    await forget(ctx, add('Always ask Dana Miles first').id);
    const row = { content: NOTE, originProject: 'acme/birch' };
    const db = openStoreAt(root);
    try {
      let tries = 0;
      const checks = () => {
        if (tries++ === 0) onHandle(root, (second) => markForgotten(second, { tenantId: 'default', row }));
        return [{ row, projectNames: [] }];
      };
      const held = askInWrite(db, 'test_ask', { tenantId: 'default', checks }, (isForgotten) => isForgotten(0));
      expect([held, tries]).toEqual([true, 2]);
    } finally {
      db.close();
    }
  });

  it('counts in another store that got the key and the marks as plain rows', async () => {
    await forget(ctx, add(NOTE, { originProject: 'acme/birch' }).id);
    const other = makeRoot('forgotten-other');
    const from = openStoreAt(root);
    const to = openStoreAt(other);
    try {
      const key = getMeta(from, 'forgotten_values_key', '');
      to.prepare("INSERT INTO meta(key, value) VALUES ('forgotten_values_key', ?)").run(key);
      const put = to.prepare('INSERT INTO forgotten_values VALUES (?, ?, ?, ?, ?)');
      // SAFETY: the table holds TEXT and INTEGER columns only.
      const rows = from.prepare('SELECT * FROM forgotten_values').all() as Record<string, string | number>[];
      expect(rows).toHaveLength(1);
      for (const row of rows) put.run(row.tenant_id, row.mark, row.root, row.words, row.forgotten_at);
    } finally {
      from.close();
      to.close();
    }
    const texts = { sessionId: 's1', project: PROJECT, texts: [`${NOTE}.`, 'Always ask Dana Miles first.'] };
    expect(await captureSessionTexts(apiCtx(other), texts)).toEqual({ captured: 1, skipped: 0, rejected: 1 });
  });
});

describe('the ways in that do not ask', () => {
  let root: string;
  let globalRoot: string;
  let ctx: FullContext;

  beforeEach(() => {
    globalRoot = makeRoot('forgotten-global');
    vi.stubEnv('HIPPO_HOME', globalRoot);
    root = makeRoot('forgotten');
    ctx = apiCtx(root);
  });

  const texts = (at: string) => loadAllEntries(at, 'default').filter((row) => row.content.includes(NOTE));

  it.each([
    ['remember', async () => void (await remember(ctx, { content: NOTE }))],
    [
      'supersede',
      async () => {
        const { id } = await remember(ctx, { content: 'Ask Dana Miles before a deploy' });
        await supersede(ctx, parseMemoryId(id), NOTE);
      },
    ],
    [
      'an edit of a held note',
      async () => {
        const held = { ...createMemory('Ask Dana Miles first'), scope: quarantineScopeFor(null) };
        writeEntry(root, held);
        const record = { tenantId: 'default', originalScope: null, reason: 'pattern:test', actor: 'test' };
        onHandle(root, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(held.id) }));
        await quarantineEdit(ctx, held.id, NOTE);
      },
    ],
    [
      'an import',
      async () => {
        const file = join(root, 'notes.txt');
        writeFileSync(file, `${NOTE}\n`);
        importGenericFile(file, { hippoRoot: root });
      },
    ],
    [
      'a sync from the global store',
      async () => {
        writeEntry(globalRoot, { ...createMemory(NOTE), originProject: '' });
        await syncFromGlobal(ctx, { includeCrossProject: false });
      },
    ],
  ])('%s saves the words of a deleted note', async (_name, save) => {
    const { id } = await remember(ctx, { content: NOTE });
    await forget(ctx, id);
    await save();
    expect(texts(root)).toHaveLength(1);
  });

  it('leaves the row that came from CLAUDE.md in recall when the note of the same words goes', async () => {
    const file = { ...createMemory(NOTE), source: 'agent-memory:claude-code:p-0123456789ab/CLAUDE.md#00ff' };
    writeEntry(root, file);
    const { id } = await remember(ctx, { content: NOTE });
    await forget(ctx, id);
    const { results } = await retrieve(ctx, { query: 'deploy Alder Friday' });
    expect(results.map((row) => row.id)).toEqual([file.id]);
  });

  it('promote and share save them in the global store', async () => {
    const globalCtx = apiCtx(makeRoot('forgotten-global-2'));
    vi.stubEnv('HIPPO_HOME', globalCtx.hippoRoot);
    ctx = apiCtx(root);
    const old = { ...createMemory(NOTE), originProject: '' };
    writeEntry(globalCtx.hippoRoot, old);
    await forget(globalCtx, old.id);
    const { id } = await remember(ctx, { content: NOTE });
    await promote(ctx, id);
    expect(texts(globalCtx.hippoRoot)).toHaveLength(1);
    await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });
    expect(texts(globalCtx.hippoRoot)).toHaveLength(1);
  });

  it('a chat save in a store with no marks runs one statement for the question', async () => {
    const save = () => captureSessionTexts(ctx, { sessionId: 's1', project: PROJECT, texts: [`${NOTE}.`] });
    const { result, statements } = await recordStatementsAsync(save);
    expect(result).toEqual({ captured: 1, skipped: 0, rejected: 0 });
    expect(statements.filter((sql) => sql.includes('forgotten_values'))).toHaveLength(1);
  });
});

describe('the other deletes by a person', () => {
  let root: string;
  let ctx: FullContext;

  beforeEach(() => {
    vi.stubEnv('HIPPO_HOME', makeRoot('forgotten-global'));
    root = makeRoot('forgotten');
    ctx = apiCtx(root);
  });

  function add(content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
    const row = { ...createMemory(content), originProject: 'acme/birch', ...over };
    writeEntry(root, row);
    return row;
  }

  function fade(entry: MemoryEntry): void {
    const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
    batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
  }

  async function settle(loser: MemoryEntry, choice: { forget?: true; rejectLoser?: true }) {
    const keep = add('Deploy the Alder service on Monday only');
    replaceDetectedConflicts(root, [{ memoryAId: loser.id, memoryBId: keep.id, reason: 'days', score: 0.9 }]);
    const [conflict] = await listMemoryConflicts(root);
    return conflictResolve(ctx, conflict!.id, { keepId: keep.id, ...choice });
  }

  const marks = () => onHandle(root, (db) => db.prepare('SELECT COUNT(*) AS n FROM forgotten_values').get());
  const chat = (text = `Remember this: ${NOTE}.`) =>
    captureSessionTexts(ctx, { sessionId: 's1', project: PROJECT, texts: [text] });
  const STAYS_OUT = { captured: 0, skipped: 0, rejected: 1 };
  const SAVED = { captured: 1, skipped: 0, rejected: 0 };

  it('an archive keeps the words out, and says so', async () => {
    expect(await rawArchive(ctx, add(NOTE, { kind: 'raw' }).id, 'x')).toMatchObject({ marked: true });
    expect(await chat()).toEqual(STAYS_OUT);
  });

  it('a delete of a faded note keeps the words out, and says so', async () => {
    const row = add(NOTE);
    fade(row);
    expect(await dormantForget(ctx, row.id)).toMatchObject({ marked: true });
    expect(await chat()).toEqual(STAYS_OUT);
  });

  it.each([
    ['forgotten', { forget: true }],
    ['rejected', { rejectLoser: true }],
  ] as const)('a loser of a conflict that is %s keeps the words out, and says so', async (_name, choice) => {
    expect(await settle(add(NOTE), choice)).toMatchObject({ marked: true });
    expect(await chat()).toEqual(STAYS_OUT);
  });

  it('a loser of a conflict that stays, weaker, leaves no mark', async () => {
    expect(await settle(add(NOTE), {})).not.toHaveProperty('marked');
    expect(marks()).toEqual({ n: 0 });
  });

  it('a loser leaves the marks of its own words, not of the copy that was swept before it', async () => {
    const loser = add(NOTE);
    add(NOTE.toUpperCase(), { source: 'capture', tags: ['x'], originProject: 'acme/cedar' });
    await settle(loser, { rejectLoser: true });
    const own = onHandle(root, (db) => {
      const key = getMeta(db, 'forgotten_values_key')!;
      const place = { scope: '', project: 'acme/birch' };
      const mark = markOf(key, { tenantId: 'default', place, form: NOTE.toLowerCase() });
      return db.prepare('SELECT words FROM forgotten_values WHERE mark = ?').get(mark);
    });
    expect([marks(), own]).toEqual([{ n: 2 }, { words: 7 }]);
  });

  it.each([
    ['its text', () => ({ value: NOTE })],
    ['its id', () => ({ memoryId: parseMemoryId(add(NOTE).id) })],
  ])('a reject by %s keeps the words out in every project, until it is lifted', async (_name, what) => {
    const { digest } = await reject(ctx, { ...what(), reason: 'x' });
    const other = { name: 'acme/cedar', legacyName: 'cedar' };
    const inOther = { sessionId: 's2', project: other, texts: [`Remember this: ${NOTE}.`] };
    expect([await chat(), await captureSessionTexts(ctx, inOther)]).toEqual([STAYS_OUT, STAYS_OUT]);
    await expect(remember(ctx, { content: NOTE })).rejects.toThrow('rejected');
    await unreject(ctx, digest.slice(0, 12));
    expect(await chat()).toEqual(SAVED);
  });

  it('a lifted reject takes its own marks and those of a rejected loser, and no other', async () => {
    await forget(ctx, add('Always ask Dana Miles before a release').id);
    await settle(add(NOTE, { scope: ANA.replace('personal', 'slack') }), { rejectLoser: true });
    expect(marks()).toEqual({ n: 3 });
    const [{ digest }] = await ctx.store.rejections.list('default');
    await unreject(ctx, digest);
    expect(marks()).toEqual({ n: 1 });
    expect(await chat('Always ask Dana Miles before a release.')).toEqual(STAYS_OUT);
  });

  it('keeps the tombstone out too when its marks cannot be written', async () => {
    const fail = "CREATE TRIGGER no_mark BEFORE INSERT ON forgotten_values BEGIN SELECT RAISE(ABORT, 'full'); END";
    onHandle(root, (db) => db.exec(fail));
    await expect(reject(ctx, { value: NOTE, reason: 'x' })).rejects.toThrow('full');
    expect(await ctx.store.rejections.list('default')).toEqual([]);
  });

  it.each([
    ['a note that an import takes back', async () => void (await rawArchive(ctx, raw().id, 'x', { unasked: true }))],
    [
      'a message that was deleted in Slack',
      async () => {
        add(NOTE, { kind: 'raw', artifactRef: messageRef('T1', 'C1', '1700000000.000100') });
        const gone = { teamId: 'T1', channelId: 'C1', deletedTs: '1700000000.000100', eventId: 'Ev1' };
        await handleMessageDeleted(ctx, gone);
      },
    ],
    [
      'a faded note that is brought back',
      async () => {
        const row = add(NOTE);
        fade(row);
        await dormantRestore(ctx, row.id);
      },
    ],
    [
      'a note that sleep takes out',
      async () => {
        add(NOTE, { created: '2001-01-01T00:00:00.000Z', lastRetrieved: '2001-01-01T00:00:00.000Z', halfLifeDays: 1 });
        await sleepWholeStore(ctx, { noShare: true });
        expect(loadAllEntries(root, 'default')).toEqual([]);
      },
    ],
  ])('%s leaves no mark', async (_name, take) => {
    await take();
    expect(marks()).toEqual({ n: 0 });
  });

  const raw = () => add(NOTE, { kind: 'raw' });
});
