// A letter with an accent has two forms in Unicode, one part or two. They look the same, so a text saved in
// both forms is one memory: Finder on a Mac and some editors write the two-part form.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { duplicateHash, duplicateKey } from '../../src/base/util/same-text.js';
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
  '\ud55c\uae00',
];
const text = map(arr(pick([...BUILT, 'cedar', 'rack 7']), 1, 5), (w) => `the ${w.join(' ')} box is in Birch`);

let base = '';
let root = '';

beforeEach(() => {
  ({ base, root } = makeStore('two-part-accent', {
    // With this check on, a save of a text that the store holds is left out.
    config: { embeddings: { enabled: false }, salience: { enabled: true } },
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

  it.each(BUILT)('is asked of the word index, never of every row: %s', async (word) => {
    const { captures } = sqliteStore(root);
    writeEntry(root, createMemory('a cedar box'));
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    await captures.textsHolding('default', [word.normalize('NFD')]);
    const asked = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('instr('));
    expect(asked).not.toEqual([]);
    for (const sql of asked) expect(sql).toContain('memories_fts MATCH');
  });

  it('is one text for the rule page: a quote in the other form is found in what the user typed', () => {
    const typed = 'always keep the \u00c5ngstr\u00f6m rack in Birch';
    const [form, other] = [typed.normalize('NFD'), typed.normalize('NFC')];
    const message = { at: '2026-12-01T10:00:00.000Z', session: 's1', project: null, text: form };
    const answer = JSON.stringify([{ rule: 'Keep it in Birch.', applies: 'always', quote: other }]);
    expect(parseNotes(answer, [message], 1)).toHaveLength(1);
  });
});
