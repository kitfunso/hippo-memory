// People ask in other words than a note holds, so rare shared words must count and variety must not beat a match.
import { beforeEach, describe, expect, it } from 'vitest';
import { retrieveWithCliCore } from '../../src/api/index.js';
import { NO_SESSION } from '../../src/api/recall/rows.js';
import type { RankRecallResult } from '../../src/api/recall/pipeline.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import type { SearchResult } from '../../src/base/rank/search-types.js';
import { resetAllPhysicsState } from '../../src/db/physics-state.js';
import { embedAll } from '../../src/domain/search/embed-memories.js';
import { fitBudget } from '../../src/domain/search/finalize.js';
import { hybridSearch, vectorSourceOf, type HybridRankOptions } from '../../src/domain/search/hybrid.js';
import { rankPhysics } from '../../src/domain/search/physics-search.js';
import { searchBothHybrid } from '../../src/domain/sharing/search-both.js';
import { loadConfig } from '../../src/host/config-file.js';
import { fitRecallBlock, priceRecallEntries, rankOptions } from '../../src/surface/cli/recall-block.js';
import { parseRecallFlags } from '../../src/surface/cli/recall-flags.js';
import { toolRecallText } from '../../src/surface/mcp/tool-recall.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, loadEmbeddingIndex, pushGoal } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { sharingStores } from '../_helpers/sharing-stores.js';

const { apiCtx, writeEntry, sqliteStore, sessionDb } = sessionPerTest();
const NOW = new Date('2026-01-15T00:00:00.000Z');

/** Text, closeness to the question by meaning (none: no vector yet) and the axis it shares with its near-copies. */
type Notes = ReadonlyArray<readonly [text: string, closeness?: number, axis?: string]>;

/** The search model, stood in for by fixed vectors: the question lies on axis 0, each note leans off it on its own. */
function standIn(notes: Notes): EmbeddingProvider {
  const axes = notes.map(([text, , axis]) => axis ?? text);
  const vector = (text: string): number[] => {
    // The text to embed ends with the note's tags.
    const at = notes.findIndex(([note]) => text === note || text.startsWith(`${note} `));
    if (at < 0) return [1, ...notes.map(() => 0)];
    const closeness = notes[at][1];
    if (closeness === undefined) return [];
    const own = axes.indexOf(axes[at]);
    return [closeness, ...notes.map((_, i) => (i === own ? Math.sqrt(1 - closeness ** 2) : 0))];
  };
  return { kind: 'local', id: 'fixed', model: 'fixed', isAvailable: () => true, embed: async (ts) => ts.map(vector) };
}

const SMALL_TALK: Notes = [
  ['What to do when the kitchen is out of coffee', 0.08],
  ['When it is Friday I do what Birch should do', 0.05],
  ['What I do when it is my turn at the standup', 0.1],
  ['I should do the lunch order when Cedar is out of it', 0.02],
  ['Do what the list says when it is out', 0.06],
  ['When should I do it, and what is it for', 0.04],
];

describe('a question in other words', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('reworded-question');
  });

  /** Writes the notes with their vectors and answers where a search reads them. */
  async function seed(notes: Notes, tagsOf: (text: string) => string[] = () => []) {
    for (const [text] of notes) {
      const entry = createMemory(text, { tags: tagsOf(text) });
      writeEntry(root, { ...entry, created: NOW.toISOString(), lastRetrieved: NOW.toISOString() });
    }
    const model = standIn(notes);
    await embedAll(localIndex(root), undefined, model);
    return vectorSourceOf({ store: sqliteStore(root), config: loadConfig(root), embedderFor: () => model });
  }

  async function search(question: string, notes: Notes, options: HybridRankOptions = {}): Promise<SearchResult[]> {
    const source = await seed(notes);
    return hybridSearch(question, loadAllEntries(root, 'default'), { source, now: NOW, scope: null, ...options });
  }

  const textsOf = (results: SearchResult[]): string[] => results.map((r) => r.entry.content);

  it('a reworded question finds its note among notes that share only filler words', async () => {
    const reset = 'Password resets go through the Alder admin page';
    const results = await search('what should I do when I am locked out of it', [...SMALL_TALK, [reset, 0.4]]);
    expect(textsOf(results).slice(0, 5), 'the first five of a reworded question').toContain(reset);
  });

  it('variety does not lift an unrelated note above notes that match', async () => {
    const notes: Notes = [...target, [cafe, 0.06]];
    const results = await search(question, notes);
    expect(textsOf(results)).toHaveLength(notes.length);
    expect(textsOf(results).at(-1), 'the last note of the list').toBe(cafe);
  });

  it('the old order, which sets the length of the list, lets variety lift any note', async () => {
    const results = await search(question, [...target, [cafe, 0.06]], { wholeWordWeight: true });
    expect(textsOf(results)).toHaveLength(target.length + 1);
    expect(textsOf(results).at(-1), 'the last note of the list').not.toBe(cafe);
  });

  const question = 'deploy rollout to the new staging cluster';
  const cafe = 'café opening hours for the team lunch';
  const waiting = 'deploy keys are kept by Birch';
  const logs: Notes = [0, 1, 2, 3, 4, 5].map((n) => [`deploy log line ${n} for the nightly batch`, 0.33, 'log']);
  const target: Notes = [['deploy target is the new staging cluster in eu west', 0.8], ...logs];

  it('a weak match without a vector stands no lower than the variety step alone puts it', async () => {
    const texts = textsOf(await search(question, [...target, [waiting], [cafe, 0.06]]));
    expect(texts).toHaveLength(target.length + 2);
    expect(texts.indexOf(waiting), 'the place of the note without a vector').toBeLessThanOrEqual(3);
    expect(texts.at(-1), 'the last note of the list').toBe(cafe);
  });

  it('a weak match of a global store that was never embedded is not held under the rest', async () => {
    const source = await seed([...target, [cafe, 0.06]]);
    const global = makeRoot('reworded-question-global');
    writeEntry(global, { ...createMemory(waiting), created: NOW.toISOString(), lastRetrieved: NOW.toISOString() });
    const model = await source?.provider();
    const results = await searchBothHybrid(question, ...sharingStores(root, global), {
      tenantId: 'default',
      embedderFor: () => model!,
      now: NOW,
      scope: null,
    });
    const texts = textsOf(results);
    expect(texts).toHaveLength(target.length + 2);
    expect(texts.indexOf(waiting), 'the place of the never embedded note').toBeLessThanOrEqual(3);
    expect(texts.at(-1), 'the last note of the list').toBe(cafe);
  });

  it('one rare word outweighs several common ones', async () => {
    const grandma = 'Grandma was born in Leeds in the spring';
    const askers = ['Alder', 'Birch', 'Cedar', 'Dana', 'Elm', 'Fern'];
    const common: Notes = askers.map((name) => [`${name} asked me how many years older the building is`, 0.3]);
    const results = await search('how many years older is my grandma than me', [...common, [grandma, 0.3]]);
    expect(textsOf(results)[0], 'the first note of the list').toBe(grandma);
  });

  it('a note that waits for its vector keeps its whole word weight', async () => {
    const waiting = 'The deploy notes live in the Birch folder';
    const embedded = 'The deploy bot posts in the Cedar channel';
    const results = await search('deploy rollback steps', [[waiting], [embedded, 0.5]], { explain: true });
    const weights = new Map(results.map((r) => [r.entry.content, r.breakdown?.bm25Weight]));
    expect(weights.get(waiting)).toBe(0.4);
    expect(weights.get(embedded)).toBeLessThan(0.4);
  });

  it('a question of filler words keeps the whole word weight', async () => {
    const results = await search('what do I do when it is out', SMALL_TALK, { explain: true });
    expect(results.map((r) => r.breakdown?.bm25Weight)).toEqual(SMALL_TALK.map(() => 0.4));
  });

  it('physics search keeps an unrelated note under the notes that match', async () => {
    const lunch = 'lunch options near my office';
    const withState = [
      'deploy target is the new staging cluster in eu west',
      'the billing service is frozen on fridays',
    ];
    const notes: Notes = [
      [withState[0], 0.6],
      [withState[1], 0.46],
      ['deploy log line 0 for the nightly batch', 0.5],
      [lunch, 0.5],
    ];
    const source = await seed(notes);
    const entries = loadAllEntries(root, 'default');
    const particles = entries.filter((e) => withState.includes(e.content));
    resetAllPhysicsState(sessionDb(root), particles, loadEmbeddingIndex(root), { now: NOW });
    const results = await rankPhysics(question, entries, { source, now: NOW, scope: null });
    expect(textsOf(results)).toHaveLength(notes.length);
    expect(textsOf(results).at(-1), 'the last note of a physics search').toBe(lunch);
  });

  it('rank fusion reports the word weight that it ranked with', async () => {
    const results = await search('deploy rollback steps', [['The deploy bot posts in the Cedar channel', 0.5]], {
      explain: true,
      scoring: 'rrf',
    });
    expect(results.map((r) => r.breakdown?.bm25Weight)).toEqual([0.4]);
  });

  describe('the length of the list', () => {
    const ask = 'what should I do when I am locked out of it';
    // The old order puts the long notes first; the new one puts the three short notes first, so more notes fit.
    const mixed: Notes = [
      ...SMALL_TALK.map(([text, closeness]) => {
        return [
          `${text}, as the long list on the board by the door has said to all of us since spring`,
          closeness,
        ] as const;
      }),
      ['Password resets go through the Alder admin page', 0.4],
      ['Cedar keeps the spare door cards', 0.38],
      ['Lost badges go to Birch', 0.36],
    ];
    const suggestion = 'Close a prediction of this kind, so that the next one has a number to stand on. '.repeat(2);
    const planning = { watching: { reason: 'tiebreak', detectedPhrase: '3 days', suggestion } } as const;
    const from = (least: number, step: number): number[] => Array.from({ length: 30 }, (_, i) => least + i * step);

    async function context(notes = mixed, tagsOf?: (text: string) => string[]) {
      const model = await (await seed(notes, tagsOf))!.provider();
      const ctx = apiCtx(root);
      return { ...ctx, infra: { ...ctx.infra, embedderFor: () => model } };
    }

    it('is no longer than in the old order, in one store and in two', async () => {
      const source = await seed(mixed);
      const model = await source!.provider();
      const entries = loadAllEntries(root, 'default');
      const list = (options: HybridRankOptions) =>
        hybridSearch(ask, entries, { source, now: NOW, scope: null, ...options });
      const stores = sharingStores(root, makeRoot('reworded-question-empty'));
      const all = await list({ budget: Infinity });
      let cut = 0;
      for (const budget of from(20, 10)) {
        const old = await list({ budget, wholeWordWeight: true });
        const fits = fitBudget(all, budget, undefined);
        const wanted = textsOf(fits.slice(0, old.length));
        expect(textsOf(await list({ budget })), `one store, budget ${budget}`).toEqual(wanted);
        const both = { tenantId: 'default', embedderFor: () => model, now: NOW, scope: null, budget };
        expect(textsOf(await searchBothHybrid(ask, ...stores, both)), `two stores, budget ${budget}`).toEqual(wanted);
        if (fits.length > old.length) cut++;
      }
      expect(cut, 'budgets at which the new order alone fits more notes').toBeGreaterThan(0);
    });

    it('hippo recall keeps to it when a plan line takes some of the room', async () => {
      const ctx = await context();
      let cut = 0;
      for (const budget of from(200, 20)) {
        const flags = { budget: String(budget), classic: true };
        const parsed = parseRecallFlags(ctx, flags);
        const priced = priceRecallEntries(ctx, ask, parsed);
        const inspect = (rank: RankRecallResult): void => {
          const shown = (change: Partial<RankRecallResult>): number => {
            const ranked = { ...priced, rank: { ...rank, ...change } };
            return fitRecallBlock({ ctx, query: ask, parsed, ranked, planning, loaded: NO_SESSION }).results.length;
          };
          const old = shown({ results: rank.oldOrder!, oldOrder: undefined });
          expect(shown({}), `notes shown at budget ${budget}`).toBeLessThanOrEqual(old);
          if (shown({ oldOrder: undefined }) > old) cut++;
        };
        await retrieveWithCliCore(
          ctx,
          { query: ask, boost: {} },
          { rank: rankOptions(ask, flags, parsed, priced), inspect },
        );
      }
      expect(cut, 'budgets at which the last cut alone keeps more notes').toBeGreaterThan(0);
    });

    it('hippo_recall keeps to it too', async () => {
      const ctx = await context();
      const opts = { query: ask, window: { includeContinuity: false }, filter: {}, boost: {} };
      const text = await toolRecallText(ctx, { opts, budget: 150, project: undefined });
      const shown = mixed.filter(([note]) => text.includes(note)).length;
      expect(shown).toBeGreaterThan(0);
      // The old order prints 2 notes here and the new order alone 4; a note's head can be a token longer.
      expect(shown).toBeLessThan(4);
    });

    describe('when a goal lifts a long note, which takes more room in the old order', () => {
      const more = ', and the same words stand on the board by the back door too';
      const lifted = mixed[2][0] + more.repeat(6);
      const notes: Notes = [
        ...mixed.map(([text, closeness], i) => {
          if (i === 2) return [lifted, closeness] as const;
          return [i < SMALL_TALK.length ? text + more.repeat(2) : text, closeness] as const;
        }),
        ['Alder resets lost keys', 0.37],
        ['Birch opens the side gate', 0.35],
        ['Cedar holds the master key', 0.34],
      ];
      const tagged = () => context(notes, (text) => (text === lifted ? ['standup'] : []));

      it('hippo_recall keeps to it with an active goal', async () => {
        const ctx = await tagged();
        await pushGoal(root, { sessionId: 's1', tenantId: 'default', goalName: 'standup' });
        const opts = { query: ask, window: { includeContinuity: false }, filter: {}, boost: { sessionId: 's1' } };
        const text = await toolRecallText(ctx, { opts, budget: 300, project: undefined });
        // Without the goal the old order prints 4 notes here.
        expect(notes.filter(([note]) => text.includes(note))).toHaveLength(2);
      });

      it('hippo recall keeps to it with --goal', async () => {
        const ctx = await tagged();
        const flags = { budget: '750', classic: true, goal: 'standup' };
        const parsed = parseRecallFlags(ctx, flags);
        const priced = priceRecallEntries(ctx, ask, parsed);
        let shown = 0;
        const inspect = (rank: RankRecallResult): void => {
          const ranked = { ...priced, rank };
          shown = fitRecallBlock({ ctx, query: ask, parsed, ranked, planning, loaded: NO_SESSION }).results.length;
        };
        await retrieveWithCliCore(
          ctx,
          { query: ask, boost: { goalTag: parsed.goalTag } },
          { rank: rankOptions(ask, flags, parsed, priced), inspect },
        );
        // Without the goal the old order prints 7 notes here.
        expect(shown).toBe(6);
      });
    });
  });
});
