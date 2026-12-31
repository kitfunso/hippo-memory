// `hippo explain` lists the rows that `hippo recall` prints: both verbs fit one ranking to one budget.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, sessionDb } = sessionPerTest();
const WORDS = ['proxy', 'gate', 'port', 'ledger', 'cedar', 'birch', 'deploy', 'token'];

let base = '';
let root = '';

beforeEach(() => {
  ({ base, root } = makeStore('explain-rows', { config: { embeddings: { enabled: false } } }));
  vi.stubEnv('HIPPO_HOME', join(base, 'global'));
  vi.stubEnv('HIPPO_SESSION_ID', '');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
});

async function hippo(...args: string[]): Promise<string> {
  const { status, stdout, stderr } = await runCliAs(args, { cwd: base, env: { ...process.env } });
  expect(status, stderr).toBe(0);
  return stdout;
}

const idsIn = (text: string): string[] => [...new Set(text.match(/\bm_[0-9a-f]{4}\b/g) ?? [])];
const idsOf = (json: string): string[] => JSON.parse(json).results.map((r: { id: string }) => r.id);

/** Puts a note in the store under an id a test can find in printed text. */
function note(text: string, n: number, extra: Partial<MemoryEntry> = {}): void {
  const id = `m_${(0x1000 + n).toString(16)}`;
  writeEntry(root, { ...createMemory(text), id, ...extra });
}

/** The ids each form of the two verbs shows for one question. */
async function shown(question: string, ...flags: string[]) {
  const recall = ['recall', question, ...flags];
  const explain = ['explain', question, ...flags];
  return {
    recall: idsOf(await hippo(...recall, '--json')),
    recallText: idsIn(await hippo(...recall)),
    explain: idsOf(await hippo(...explain, '--json')),
    explainText: idsIn(await hippo(...explain)),
  };
}

describe('hippo explain', () => {
  beforeEach(() => vi.stubEnv('HIPPO_READ_ONLY', '1'));

  it('lists the rows recall prints, in its order, for any notes, question and budget', async () => {
    const words = map(arr(pick(WORDS), 1, 4), (w) => w.join(' '));
    const body = map(both(words, int(0, 5)), ([w, long]) => `${w} ${'holds on each branch '.repeat(long)}`.trim());
    let n = 0;
    await forAll(
      20261228,
      6,
      both(arr(body, 6, 14), arr(both(pick(WORDS), pick(['150', '300', '700'])), 3, 3)),
      async ([texts, asks]) => {
        for (const text of texts) note(`Note ${n}: the ${text}`, n++);
        for (const [question, budget] of asks) {
          const got = await shown(question, '--budget', budget);
          expect(got).toEqual({ ...got, recallText: got.recall, explain: got.recall, explainText: got.recall });
        }
      },
    );
    expect(n).toBeGreaterThan(30);
  });

  it('leaves out the rows that the plan line takes the room of', async () => {
    for (let n = 0; n < 12; n++) note(`the cedar gate rollout ${n} ${'holds on each branch '.repeat(3)}`.trim(), n);
    const got = await shown('the cedar gate rollout will take 3 days', '--budget', '330');
    expect(got.recall.length).toBeGreaterThan(1);
    expect(got.explain).toEqual(got.recall);
  });

  it('puts the rows of the session goal first, as recall does', async () => {
    note('the cedar gate opens at nine', 1);
    note('the cedar gate opens at nine on the north side of the yard', 2, { tags: ['birch-goal'] });
    vi.stubEnv('HIPPO_SESSION_ID', 'sess-1');
    vi.stubEnv('HIPPO_READ_ONLY', '');
    await hippo('goal', 'push', 'birch-goal');
    vi.stubEnv('HIPPO_READ_ONLY', '1');
    const got = await shown('cedar gate');
    expect(got.recall[0]).toBe('m_1002');
    expect(got.explain).toEqual(got.recall);
    // The score at the head of a row is the last one its lines name.
    const [, head, steps] = /composite=(\S+)([\s\S]*?)\n\n/.exec(await hippo('explain', 'cedar gate'))!;
    expect(/goal-boost: \S+ -> (\S+)/.exec(steps!)![1]).toBe(head);
  });

  it.each([
    ['the physics engine', ['--physics']],
    ['the physics engine with replaced notes', ['--physics', '--include-superseded']],
    ['replaced notes', ['--include-superseded']],
    ['the plain engine', ['--classic']],
    ['a short list', ['--limit', '3']],
  ])('lists the rows recall prints with %s', async (_name, flags) => {
    for (let n = 0; n < 8; n++) {
      const replaced = n % 4 === 0 ? { supersededBy: `m_${(0x1000 + n + 1).toString(16)}` } : {};
      note(`the cedar gate rule ${n} holds in hall ${n * 3}`, n, replaced);
    }
    const got = await shown('cedar gate rule', '--budget', '400', ...flags);
    expect(got.recall.length).toBeGreaterThan(1);
    expect(got).toEqual({ ...got, recallText: got.recall, explain: got.recall, explainText: got.recall });
  });

  it('takes no notice of a flag of recall that it calls ignored', async () => {
    note('the cedar gate opens at nine', 1);
    const plain = await hippo('explain', 'cedar gate');
    expect(plain).toContain('m_1001');
    for (const flag of [
      ['--layer', 'nosuch'],
      ['--reranker', 'nosuch'],
      ['--goal', 'birch'],
      ['--min-results', '9'],
    ]) {
      expect(await hippo('explain', 'cedar gate', ...flag)).toBe(plain);
    }
  });

  it('reads the global store beside the local one, and reads it once when it is the store asked', async () => {
    note('the cedar gate opens at nine', 1);
    const global = join(base, 'global');
    initTestStore(global);
    for (const n of [2, 3, 4]) {
      writeEntry(global, {
        ...createMemory(`the cedar gate rule ${n} is shared`),
        id: `m_${(0x1000 + n).toString(16)}`,
      });
    }
    const beside = await shown('cedar gate');
    expect([...beside.recall].sort()).toEqual(['m_1001', 'm_1002', 'm_1003', 'm_1004']);
    expect(beside).toEqual({
      ...beside,
      recallText: beside.recall,
      explain: beside.recall,
      explainText: beside.recall,
    });
    vi.stubEnv('HIPPO_HOME', root);
    const alone = await shown('cedar gate');
    expect(alone.recall).toEqual(['m_1001']);
    expect(alone.explain).toEqual(alone.recall);
    expect(JSON.parse(await hippo('explain', 'cedar gate', '--json')).candidates).toBe(1);
  });

  it('writes nothing, also for a question that recall answers with a plan line', async () => {
    vi.stubEnv('HIPPO_READ_ONLY', '');
    for (let n = 0; n < 4; n++) note(`the cedar gate rollout ${n}`, n);
    const db = sessionDb(root);
    // SAFETY: the query asks for the one column `name`, which SQLite keeps as text.
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%'")
      .all() as Array<{ name: string }>;
    const all = () => tables.map((t) => JSON.stringify([t, db.prepare(`SELECT * FROM "${t.name}"`).all()]));
    const before = all();
    await hippo('explain', 'the cedar gate rollout will take 3 days');
    expect(all()).toEqual(before);
  });
});
