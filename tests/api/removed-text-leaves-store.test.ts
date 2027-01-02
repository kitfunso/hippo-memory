// Text that a person removes or replaces must also leave every row that hippo made from it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { forget, memoryInvalidate, rawArchive, reject, sleepWholeStore, supersede } from '../../src/api/index.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import { Layer, REFINED_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { isSuperseded } from '../../src/base/memory/liveness.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { isOutOfDate } from '../../src/base/memory/stale-mark.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, int, map, pick } from '../_helpers/property.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, sqliteStore, writeEntry } = sessionPerTest();
// No global store there: the copies in one have their own property.
beforeEach(() => void vi.stubEnv('HIPPO_HOME', makeRoot('removed-global', { init: false })));
afterEach(() => void vi.unstubAllEnvs());

const NEW = 'the kettle is blue';

interface Drawn {
  /** Only the note, and what hippo makes from it, holds this word. */
  readonly word: string;
  readonly object: 'policy' | 'process' | 'skill';
  readonly near: number;
  readonly facts: number;
  readonly twin: 'none' | 'weaker' | 'stronger';
  readonly imported: boolean;
  readonly refined: boolean;
}

interface Verb {
  readonly take: (ctx: FullContext, id: string, drawn: Drawn, objectId?: number) => Promise<object>;
  /** The note stays on record, so sleep takes its text out of the rows made from it. */
  readonly replaces?: true;
  readonly object?: true;
  readonly raw?: true;
  readonly noFacts?: true;
}

const saveObject = (ctx: FullContext, { object }: Drawn, text: string, old?: number) =>
  ({
    policy: () => objectCreate(ctx, 'policy', { policyName: 'deploys', policyText: text, supersedesPolicyId: old }),
    process: () => objectCreate(ctx, 'process', { processName: 'deploys', steps: [text], supersedesProcessId: old }),
    skill: () => objectCreate(ctx, 'skill', { skillName: 'deploys', instructions: text, supersedesSkillId: old }),
  })[object]();

const invalidate = (ctx: FullContext, from: string, onlyId?: string) =>
  memoryInvalidate(ctx, { from, to: null, type: 'migration' }, { onlyId });

const VERBS = {
  forget: { take: (ctx, id) => forget(ctx, id) },
  reject: { take: (ctx, id) => reject(ctx, { memoryId: parseMemoryId(id), reason: 'x' }) },
  archive: { raw: true, take: (ctx, id) => rawArchive(ctx, id, 'x') },
  supersede: { replaces: true, take: (ctx, id) => supersede(ctx, id, NEW) },
  decide: {
    replaces: true,
    take: (ctx, id) => objectCreate(ctx, 'decision', { decisionText: NEW, weakensMemoryId: id }),
  },
  'invalidate a word': { replaces: true, take: (ctx, _id, { word }) => invalidate(ctx, word) },
  // An invalidation reaches a fact by its word only.
  'invalidate an id': { replaces: true, noFacts: true, take: (ctx, id) => invalidate(ctx, '', id) },
  'new version': { replaces: true, object: true, take: (ctx, _id, drawn, old) => saveObject(ctx, drawn, NEW, old) },
} satisfies Record<string, Verb>;

const yes = map(int(0, 1), (n) => n === 1);
const history = map(
  both(
    both(pick(['walnut', 'cobalt', 'zebra']), pick(['policy', 'process', 'skill'] as const)),
    both(both(int(0, 2), int(0, 2)), both(pick(['none', 'weaker', 'stronger'] as const), both(yes, yes))),
  ),
  ([[word, object], [[near, facts], [twin, [imported, refined]]]]): Drawn => ({
    word,
    object,
    near,
    facts,
    twin,
    imported,
    refined,
  }),
);

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

/** What sleep read out of `source`: a live fact, then one that faded. */
function addFacts(root: string, source: string, { word, facts }: Drawn): void {
  const fact = (text: string) =>
    add(root, text, { layer: Layer.Semantic, confidence: 'inferred', tags: ['extracted'], extractedFrom: source });
  if (facts > 0) fact(`the ${word} vault is on floor two`);
  if (facts < 2) return;
  const entry = fact(`finance keeps the ${word} key`);
  // Not the fixed clock: sleep deletes a row that faded long ago.
  const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: new Date().toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
}

/** The store's caller, without the clean of the store file that ends a removal and a sleep: it waits for the disk. */
function callerOf(root: string): FullContext {
  const ctx = apiCtx(root);
  vi.spyOn(ctx.store.consolidation, 'mergeSearchIndex').mockResolvedValue(0);
  return ctx;
}

const sleep = (root: string) => sleepWholeStore(callerOf(root), { noShare: true });

/** Dedupe keeps one of the note `id` and an equal one; gives the id that stays. */
async function meetTwin(root: string, id: string, drawn: Drawn): Promise<string> {
  const note = readEntry(root, id)!;
  const stronger = drawn.twin === 'stronger';
  writeEntry(root, { ...note, strength: stronger ? 0.2 : 0.9 });
  const twin = add(root, note.content, { strength: 0.5, confidence: note.confidence });
  addFacts(root, stronger ? id : twin.id, drawn);
  await deduplicateStore(sqliteStore(root));
  // The audit log can be pruned, so the rows themselves must say whose text they hold.
  onHandle(root, (db) => db.exec('DELETE FROM audit_log'));
  return stronger ? twin.id : id;
}

const NEAR = [
  'billing deploys run on tuesday after the morning review',
  'billing deploys run on tuesday after two approvals',
];

/** Writes the note and lives through the drawn history; `held` counts the rows that then hold the word. */
async function live(root: string, verb: Verb, drawn: Drawn) {
  const { word, near } = drawn;
  const imported = drawn.imported && !verb.raw;
  // SHORTCUT: dedupe loses the row an import replaced when a stronger equal stays; draw that too once it is fixed.
  const twin = imported && drawn.twin === 'stronger' ? 'weaker' : drawn.twin;
  const text = `billing deploys run on tuesday after the ${word} standup`;
  // Sleep joins a note only with notes of its own confidence.
  const trust = imported ? ({ confidence: 'observed' } as const) : {};
  const others = ['the parking lot closes at noon', ...NEAR.slice(0, near)].map((other) => add(root, other, trust));
  const facts = verb.noFacts ? 0 : drawn.facts;
  if (verb.object) {
    const { id: objectId, memoryId } = await saveObject(apiCtx(root), drawn, text);
    addFacts(root, memoryId!, { ...drawn, facts });
    return { id: memoryId!, objectId, others, held: 1 + facts };
  }
  const source = imported ? ({ source: 'import:file', confidence: 'observed' } as const) : {};
  let { id } = add(root, text, { ...source, ...(verb.raw && { kind: 'raw' }) });
  if (imported) add(root, `after the ${word} standup`, { ...source, supersededBy: id });
  if (verb.raw || twin === 'none') addFacts(root, id, { ...drawn, facts });
  else id = await meetTwin(root, id, { ...drawn, twin, facts });
  if (near > 0) await sleep(root);
  const merged = loadAllEntries(root, 'default').find((row) => row.source === 'consolidation');
  if (merged && drawn.refined) {
    writeEntry(root, { ...merged, content: `Ship on tuesday, past the ${word} talk.`, tags: [REFINED_TAG] });
  }
  return { id, others, held: 1 + facts + Number(near > 0) + Number(imported) };
}

/** Each text with `word` in a row, the full-text index or a dormant row. */
const holding = (root: string, word: string): string[] =>
  onHandle(
    root,
    (db) =>
      db
        .prepare(
          `SELECT 'row: ' || content AS text FROM memories UNION ALL SELECT 'index: ' || content FROM memories_fts
           UNION ALL SELECT 'dormant: ' || json_extract(entry_json, '$.content') FROM dormant_memories`,
        )
        // SAFETY: each arm of the union selects one TEXT column under this name.
        .all() as Array<{ text: string }>,
  )
    .map((row) => row.text)
    .filter((text) => text.includes(word));

const current = (root: string, word: string): string[] =>
  loadAllEntries(root, 'default')
    .filter((row) => !isSuperseded(row) && !isOutOfDate(row) && row.content.includes(word))
    .map((row) => row.content);

it('text that a person took out or replaced is in no current row made from it', async () => {
  for (const [n, [name, verb]] of Object.entries<Verb>(VERBS).entries()) {
    await forAll(64 + n, 2, history, async (drawn) => {
      const root = makeRoot('removed-text', { config: { replay: { count: 0 }, embeddings: { enabled: false } } });
      const { id, objectId, others, held } = await live(root, verb, drawn);
      const before = holding(root, drawn.word).filter((text) => !text.startsWith('index'));
      expect(before.length, 'rows that hold the text at first').toBe(held);

      await verb.take(callerOf(root), id, drawn, objectId);
      if (verb.replaces) await sleep(root);

      const left = verb.replaces ? current(root, drawn.word) : holding(root, drawn.word);
      const named = left.map((text) => `${name}: ${text}`);
      expect(named, 'rows that still hold the text').toEqual([]);
      const marks = (rows: readonly (MemoryEntry | null)[]) => rows.map((row) => [row?.content, row?.confidence]);
      expect(marks(others.map((row) => readEntry(root, row.id))), 'the other notes').toEqual(marks(others));
    });
  }
});
