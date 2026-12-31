// A letter with an accent has two forms in Unicode, one part or two. They look the same, so a text saved in
// both forms is one memory: Finder on a Mac and some editors write the two-part form.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { contextGet } from '../../src/api/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { duplicateHash, duplicateKey, identityText } from '../../src/base/util/same-text.js';
import { promptSearchTerms } from '../../src/base/rank/prompt-recall.js';
import { parseNotes } from '../../src/domain/rule-page/page.js';
import { arr, forAll, map, pick } from '../_helpers/property.js';

const { sqliteStore, writeEntry, sessionDb } = sessionPerTest();
// One word for each way a script builds a letter from parts: Latin, stacked marks, Cyrillic, kana, Hangul.
const BUILT = [
  '\u00c5ngstr\u00f6m',
  'm\u00fcller',
  'Vi\u1ec7t',
  '\u0451\u043b\u043a\u0430',
  '\u304c\u304e',
  '\ud55c\uae00\ub0a0',
  '\u03bb\u03cc\u03b3\u03bf\u03c2',
];
// Words whose letters have two marks, a Greek mark or an Arabic one: each alphabet has its own rule in the index.
const STACKED = [
  'ng\u01b0\u1eddi',
  '\u0111\u01b0\u1ee3c',
  'n\u01b0\u1edbc',
  '\u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03c2',
  '\u0623\u062d\u0645\u062f',
];
const text = map(arr(pick([...BUILT, 'cedar', 'rack 7']), 1, 5), (w) => `the ${w.join(' ')} box is in Birch`);

let base = '';
let root = '';

beforeEach(() => {
  ({ base, root } = makeStore('two-part-accent', {
    // With this check on, a save of a text that the store holds is left out.
    config: {
      embeddings: { enabled: false },
      salience: { enabled: true },
      pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 },
    },
  }));
  vi.stubEnv('HIPPO_HOME', join(base, 'global'));
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
});

function contents(): string[] {
  // SAFETY: the query asks for the one column `content`, which the schema keeps as text.
  const rows = sessionDb(root)
    .prepare('SELECT content FROM memories WHERE superseded_by IS NULL ORDER BY rowid')
    .all() as Array<{ content: string }>;
  return rows.map((row) => row.content);
}

// Notes with little in common, so no sleep merges them.
const NOTES = BUILT.map(
  (word, i) =>
    `${word} ${['rack stands', 'valve leaks', 'pump hums', 'ladder folds', 'hose drips', 'crate tips', 'lid rattles'][i]}`,
);

async function captureAgain(): Promise<void> {
  const said = join(base, 'said.md');
  writeFileSync(said, NOTES.map((note) => `- decision: ${note}`).join('\n'));
  await hippo('capture', '--file', said);
}

async function hippo(...args: string[]): Promise<string> {
  const { status, stdout, stderr } = await runCliAs(args, { cwd: base, env: { ...process.env } });
  expect(status, stderr).toBe(0);
  return stdout;
}
const remember = (said: string): Promise<string> => hippo('remember', said);

describe('a text in one-part and in two-part letters', () => {
  it('has one key and one hash, and letters that look different keep two', async () => {
    await forAll(11, 300, text, (t) => {
      expect(duplicateKey(t.normalize('NFD'))).toBe(duplicateKey(t.normalize('NFC')));
      expect(duplicateHash(t.normalize('NFD'))).toBe(duplicateHash(t.normalize('NFC')));
    });
    expect(duplicateKey('m\u00fcller')).not.toBe(duplicateKey('muller'));
    expect(duplicateKey('\ufb01le')).not.toBe(duplicateKey('file'));
    expect(duplicateKey('x\u00b2')).not.toBe(duplicateKey('x2'));
  });

  it('stays two memories when Unicode swaps one sign for another, as no search for the one finds the other', async () => {
    // Ohm and Omega, a Hindi letter with its dot inside and beside it, two forms of a Japanese name sign.
    for (const sign of ['\u2126', '\u095c', '\ufa19']) {
      const [typed, swapped] = [`${sign} m\u00fcller rack`, `${sign} m\u00fcller rack`.normalize('NFC')];
      expect(swapped).not.toBe(typed);
      expect(duplicateKey(typed)).not.toBe(duplicateKey(swapped));
      expect(duplicateHash(typed)).not.toBe(duplicateHash(swapped));
      expect(duplicateKey(typed.replace('\u00fc', 'u\u0308'))).toBe(duplicateKey(typed));
    }
  });

  it('gives the prompt hook the same words to look up in either spelling', () => {
    const prompt = `cedar ${BUILT.join(' ')}`;
    expect(promptSearchTerms(prompt.normalize('NFD'))).toEqual(promptSearchTerms(prompt));
  });

  it.each([
    ['a search', 'NFC'],
    ['a search', 'NFD'],
    ['the prompt hook', 'NFC'],
    ['the prompt hook', 'NFD'],
  ] as const)('is found by %s when the one row holds it in %s, for every letter', async (verb, form) => {
    const letters = Array.from({ length: 0x3000 - 0x80 }, (_, i) => String.fromCodePoint(0x80 + i)).filter(
      (c) => /\p{L}/u.test(c) && c.toLowerCase() === c && c.normalize('NFC') === c && c.normalize('NFD') !== c,
    );
    expect(letters.length).toBeGreaterThan(400);
    const words = [...letters.map((c, i) => `ra${c}ck${i}`), ...BUILT, ...STACKED];
    const notes = Array.from({ length: Math.ceil(words.length / 15) }, (_, i) => words.slice(15 * i, 15 * i + 15));
    const rows = notes.map((note) => createMemory(note.join(' ').normalize(form)));
    for (const row of rows) writeEntry(root, row);
    const { contextReads, sharing } = sqliteStore(root);
    const admit = { currentProject: 'alder', includeCrossProject: true };
    const askHook = async (word: string) => {
      const recall = { terms: promptSearchTerms(word), limit: 5 };
      return (await contextReads.ambientCandidates('default', { recentNeeded: 0, admit, recall })).recall ?? [];
    };
    const ask =
      verb === 'a search' ? (word: string) => sharing.recallEntries(word, { limit: 5, tenantId: 'default' }) : askHook;
    const missed: string[] = [];
    for (const [i, word] of words.entries()) {
      const { id } = rows[Math.floor(i / 15)];
      if (!(await ask(word)).some((e) => e.id === id)) missed.push(word);
    }
    expect(missed).toEqual([]);
  });

  it('counts once in the order of a search when the word index holds both spellings as one word', async () => {
    const notes = ['m\u00fcller box', 'rack valve', 'rack hose', 'valve pump', ...Array(8).fill('cedar gate opens')];
    for (const note of notes) writeEntry(root, createMemory(note));
    const best = await sqliteStore(root).sharing.recallEntries('m\u00fcller rack valve', {
      limit: 1,
      tenantId: 'default',
    });
    expect(best.map((e) => e.content)).toEqual(['rack valve']);
  });

  it.each(BUILT)('is saved once, in the form that came first: %s', async (word) => {
    const said = `the ${word} rack is in Birch`;
    await remember(said.normalize('NFD'));
    await remember(said.normalize('NFC'));
    expect(contents()).toEqual([said.normalize('NFD')]);
  });

  it('is saved once when every word of it has an accent', async () => {
    const said = 'Vi\u1ec7t \u0110\u1ee9c t\u1ed1t \u00c5ngstr\u00f6m';
    await remember(said.normalize('NFC'));
    await remember(said.normalize('NFD'));
    expect(contents()).toEqual([said]);
  });

  it('is folded into one by a sleep, and recall shows one of two that stand', async () => {
    const said = 'the \u00c5ngstr\u00f6m rack is in Birch';
    for (const form of ['NFC', 'NFD']) writeEntry(root, createMemory(said.normalize(form)));
    const recall = await hippo('recall', 'Birch rack', '--json');
    expect(JSON.parse(recall).results).toHaveLength(1);
    await hippo('sleep', '--no-share');
    expect(contents()).toHaveLength(1);
  });

  it.each(BUILT)('is found when a note is asked for in the other form: %s', async (word) => {
    const said = `the ${word} rack is in Birch`;
    writeEntry(root, createMemory(said.normalize('NFC')));
    const { captures } = sqliteStore(root);
    const held = await captures.textsHolding('default', [said.normalize('NFD')]);
    expect(held.map((row) => row.content)).toEqual([said.normalize('NFC')]);
  });

  it.each(BUILT)('is found in a row of an older hippo that holds two-part letters: %s', async (word) => {
    const said = `the ${word} rack is in Birch`;
    writeEntry(root, createMemory(said.normalize('NFD')));
    // No verb of this version can write the hash that an older one made of the two-part letters.
    sessionDb(root).prepare('UPDATE memories SET duplicate_hash = 7').run();
    const held = await sqliteStore(root).captures.textsHolding('default', [said.normalize('NFC')]);
    expect(held.map((row) => row.content)).toEqual([said.normalize('NFD')]);
  });

  it.each([
    ['NFC', 'NFD'],
    ['NFD', 'NFC'],
  ] as const)('is found when its text is %s and its lead-in is %s, and dedup folds it', async (own, before) => {
    const leadIn = 'Is the caf\u00e9 rack in Birch?'.normalize(before);
    const said = createMemory('Yes, the caf\u00e9 one.'.normalize(own), { leadIn });
    writeEntry(root, said);
    expect(identityText(said)).toBe(`${said.content}\u001f${leadIn}`);
    const held = await sqliteStore(root).captures.textsHolding('default', [identityText(said)]);
    expect(held.map((row) => row.id)).toEqual([said.id]);
    writeEntry(root, createMemory(said.content.normalize(before), { leadIn }));
    await hippo('dedup');
    expect(contents()).toHaveLength(1);
  });

  it.each([
    ['an old row and a new one in the other form', ['NFD', 'NFC'], [7, null]],
    ['an old row and a new one in the same form', ['NFD', 'NFD'], [7, null]],
    ['two old rows, one in each form', ['NFD', 'NFC'], [7, null]],
    ['two old rows in one form, which share the old hash', ['NFD', 'NFD'], [7, 7]],
  ] as const)('hippo dedup leaves one of %s, for any script', async (_name, forms, oldHashes) => {
    for (const word of BUILT) {
      forms.forEach((form, i) => {
        const row = createMemory(`the ${word} rack is in Birch`.normalize(form));
        writeEntry(root, row);
        const old = sessionDb(root).prepare('UPDATE memories SET duplicate_hash = ? WHERE id = ?');
        if (oldHashes[i] !== null) old.run(oldHashes[i], row.id);
      });
    }
    expect(await hippo('dedup')).toContain('(same text apart from spacing and accent spelling)');
    expect(contents().map((said) => said.normalize('NFC'))).toEqual(
      BUILT.map((word) => `the ${word} rack is in Birch`),
    );
  });

  it.each(BUILT)('is asked of the word index, never of every row: %s', async (word) => {
    const { captures } = sqliteStore(root);
    writeEntry(root, createMemory('a cedar box'));
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    await captures.textsHolding('default', [word.normalize('NFD')]);
    const asked = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('instr('));
    expect(asked).not.toEqual([]);
    for (const sql of asked) expect(sql).toContain('memories_fts MATCH');
  });

  it.each([
    ['sleep', ['NFC', 'NFD'], () => hippo('sleep', '--no-share')],
    ['dedup', ['NFD', 'NFC'], () => hippo('dedup')],
    ['a capture of the text in one-part letters', ['NFD'], captureAgain],
  ] as const)('is found by recall and by the prompt hook in both forms after %s', async (_name, forms, drop) => {
    // With no other match recall falls back to every row, so each question also names the cedar gate.
    const put = (said: string) => writeEntry(root, { ...createMemory(said), originProject: 'alder' });
    put('the cedar gate opens at nine');
    for (const note of NOTES) for (const form of forms) put(note.normalize(form));
    await drop();
    expect(contents()).toHaveLength(NOTES.length + 1);
    for (const [i, word] of BUILT.entries()) {
      for (const asked of ['NFC', 'NFD'] as const) {
        const question = `cedar ${word}`.normalize(asked);
        const recall = await hippo('recall', question, '--json', '--limit', '50');
        const hook = await contextGet(apiCtx(root), {
          pinnedOnly: true,
          prompt: question,
          currentProject: 'alder',
        });
        const said = { recall, hook: hook.entries.map((e) => e.entry.content).join('\n') };
        for (const [verb, text] of Object.entries(said)) {
          expect(text.normalize('NFC'), `${verb} asked in ${asked}`).toContain(NOTES[i]);
        }
      }
    }
  });

  it.each(['NFC', 'NFD'] as const)(
    'is copied by no sync when the project holds it in the other form: %s',
    async (form) => {
      const other = form === 'NFC' ? 'NFD' : 'NFC';
      const shared = join(base, 'global');
      initTestStore(shared);
      const forEveryProject = (said: string) => writeEntry(shared, { ...createMemory(said), originProject: '' });
      for (const note of NOTES) {
        writeEntry(root, createMemory(note.normalize(form)));
        forEveryProject(note.normalize(other));
      }
      forEveryProject('the cedar gate opens at nine');
      await hippo('sync');
      expect(contents()).toEqual([...NOTES.map((note) => note.normalize(form)), 'the cedar gate opens at nine']);
    },
  );

  it.each(BUILT)('is weakened by hippo invalidate in either form, in a text and in a tag: %s', async (word) => {
    for (const [form, other] of [
      ['NFC', 'NFD'],
      ['NFD', 'NFC'],
    ] as const) {
      const { root: one, base: cwd } = makeStore(`invalidate-${form}`);
      const named = createMemory(`${word} server is up`.normalize(form));
      const tagged = createMemory('the cedar gate opens at nine', { tags: [word.normalize(form)] });
      for (const row of [named, tagged]) writeEntry(one, row);
      const { stdout } = await runCliAs(['invalidate', word.normalize(other), '--dry-run'], {
        cwd,
        env: { ...process.env },
      });
      expect(stdout).toContain(named.id);
      expect(stdout).toContain(tagged.id);
    }
  });

  it('is one text for the rule page: a quote in the other form is found in what the user typed', () => {
    const typed = 'always keep the \u00c5ngstr\u00f6m rack in Birch';
    const [form, other] = [typed.normalize('NFD'), typed.normalize('NFC')];
    const message = { at: '2026-12-01T10:00:00.000Z', session: 's1', project: null, text: form };
    const answer = JSON.stringify([{ rule: 'Keep it in Birch.', applies: 'always', quote: other }]);
    expect(parseNotes(answer, [message], 1)).toHaveLength(1);
  });
});
