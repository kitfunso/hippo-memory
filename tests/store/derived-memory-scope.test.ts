/** EI2 T3/T6/T7: derived memories keep the source scope; briefs never quote a restricted receipt. */

import { describe, it, expect, vi } from 'vitest';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openHippoDb, closeHippoDb, RequestStores } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { consolidate } from '../../src/index.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { buildDag, buildEntityProfiles } from '../../src/domain/consolidate/dag.js';
import { storeExtractedFacts, type ExtractedFact } from '../../src/domain/learn/extract.js';
import { briefFromReceipts } from '../../src/domain/objects/project-briefs.js';
import {
  CLOSED_SCOPE,
  derivationScope,
  commonDerivationScope,
  isQuarantineScope,
} from '../../src/base/scope/recall-scope.js';
import { placeholders } from '../../src/db/sql.js';
import { loadConfig } from '../../src/host/config-file.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, appendSessionEvent, batchWriteAndDeleteInFolder } from '../_helpers/root-forms.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import { saveProjectBrief } from '../../src/entry/testing.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { loadAllEntriesIn } from '../../src/store/sqlite/fixtures.js';
import { storeFilesOf, sqliteStore as directSqliteStore } from '../_helpers/env-global-opens.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, pick } from '../_helpers/property.js';

const { writeEntry, sqliteStore, objectsAt } = sessionPerTest();

pinClock();

function makeOkFetcher(content: string) {
  return vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ content: [{ text: content }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
}

describe('derivationScope / commonDerivationScope', () => {
  it('keeps a restricted scope, including a mixed-case one the JS regex alone would miss', () => {
    expect(derivationScope('slack:private:C1')).toBe('slack:private:C1');
    expect(derivationScope('Slack:Private:C1')).toBe('Slack:Private:C1');
  });

  it('drops an unrestricted scope to null', () => {
    expect(derivationScope('github:public:x')).toBeNull();
    expect(derivationScope(null)).toBeNull();
    expect(derivationScope(undefined)).toBeNull();
  });

  it('agrees on one scope shared by every source', () => {
    expect(commonDerivationScope(['slack:private:C1', 'slack:private:C1'])).toEqual({
      ok: true,
      scope: 'slack:private:C1',
    });
    expect(commonDerivationScope([null, 'github:public:x'])).toEqual({ ok: true, scope: null });
  });

  it('rejects two sources that disagree', () => {
    expect(commonDerivationScope(['slack:private:C1', 'jira:private:P1'])).toEqual({ ok: false });
    expect(commonDerivationScope(['slack:private:C1', null])).toEqual({ ok: false });
  });
});

describe('consolidate() merge pass and the chat of its sources', () => {
  it.each([
    ['one chat', 's-one', 's-one'],
    ['two chats', 's-two', null],
  ])('a merged row of notes from %s carries the chat %s', async (_name, second, merged) => {
    const home = makeRoot('derived-chat');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ replay: { count: 0 } }), 'utf8');
    const backbone = 'rotate the staging tls certificates before expiry';
    const note = (content: string, sourceSessionId: string) =>
      createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Episodic, sourceSessionId });
    writeEntry(home, note(backbone, 's-one'));
    writeEntry(home, note(`${backbone} and notify the on-call channel`, second));
    await consolidate(home);
    const made = loadAllEntries(home, 'default').filter((e) => e.layer === Layer.Semantic);
    expect(made.map((e) => e.sourceSessionId)).toEqual([merged]);
  });
});

describe('consolidate() merge pass partitions by scope', () => {
  it('a private-scope cluster merges into that scope; a same-tenant unscoped cluster never absorbs the private text', async () => {
    const home = makeRoot('derived-scope');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ replay: { count: 0 } }), 'utf8');

    const backbone = 'rotate the staging tls certificates before expiry';
    const privShort = createMemory(backbone, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      scope: 'slack:private:C1',
    });
    const privLong = createMemory(`${backbone} zzzprivatemarkerzzz notify the on-call channel`, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      scope: 'slack:private:C1',
    });
    const pubShort = createMemory(backbone, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      scope: null,
    });
    const pubLong = createMemory(`${backbone} notify the on-call channel of the change`, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      scope: null,
    });
    writeEntry(home, privShort);
    writeEntry(home, privLong);
    writeEntry(home, pubShort);
    writeEntry(home, pubLong);

    const result = await consolidate(home, { dryRun: false });

    expect(result.merged).toBe(4);
    expect(result.semanticCreated).toBe(2);

    const semantics = loadAllEntries(home, 'default').filter((e) => e.layer === Layer.Semantic);
    expect(semantics).toHaveLength(2);

    const privateSemantic = semantics.find((s) => s.scope === 'slack:private:C1');
    const nullSemantic = semantics.find((s) => s.scope === null);
    expect(privateSemantic?.scope).toBe('slack:private:C1');
    expect(nullSemantic?.scope).toBeNull();
    expect(privateSemantic!.content).toContain('zzzprivatemarkerzzz');
    expect(nullSemantic!.content).not.toContain('zzzprivatemarkerzzz');
  });
});

describe('dedupe partitions by restricted scope', () => {
  it('a private near-duplicate never deletes the unrestricted copy', async () => {
    const home = makeRoot('derived-scope');
    const text = 'rotate the staging tls certificates before expiry and notify on-call';
    const priv = createMemory(text, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Semantic,
      scope: 'slack:private:C1',
    });
    const pub = createMemory(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Semantic, scope: null });
    writeEntry(home, { ...priv, strength: 0.9 });
    writeEntry(home, { ...pub, strength: 0.1 });

    expect((await deduplicateStore(sqliteStore(home))).removed).toBe(0);
    expect(
      loadAllEntries(home, 'default')
        .map((e) => e.scope)
        .sort(),
    ).toEqual([null, 'slack:private:C1'].sort());
  });
});

describe('auto-promote stamps the session scope, or skips a mixed one', () => {
  it('a session whose events are all slack:private:C1 promotes a trace in that scope', async () => {
    const home = makeRoot('derived-scope');
    const sid = 'sess-private-uniform';
    await appendSessionEvent(home, 'default', {
      sessionId: sid,
      eventType: 'action',
      content: 'read the private doc',
      source: 'agent',
      scope: 'slack:private:C1',
    });
    await appendSessionEvent(home, 'default', {
      sessionId: sid,
      eventType: 'session_complete',
      content: 'success',
      source: 'agent',
      scope: 'slack:private:C1',
      metadata: { summary: 'handled the private request' },
    });

    const result = await consolidate(home, { now: FIXED_NOW });
    expect(result.promotedTraces).toBe(1);
    expect(result.tracesSkippedMixedScope).toBe(0);

    const traces = loadAllEntries(home, 'default').filter((e) => e.layer === Layer.Trace);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.scope).toBe('slack:private:C1');
  });

  it('a trace takes the last completion of a session, which corrects the first', async () => {
    const home = makeRoot('derived-scope');
    const event = { sessionId: 'sess-twice', source: 'agent' };
    await appendSessionEvent(home, 'default', { ...event, eventType: 'action', content: 'tried the queue settings' });
    for (const [content, summary] of [
      ['failure', 'queue still drops jobs'],
      ['success', 'queue fixed with acks'],
    ]) {
      await appendSessionEvent(home, 'default', {
        ...event,
        eventType: 'session_complete',
        content,
        metadata: { summary },
      });
    }

    await consolidate(home, { now: FIXED_NOW });

    const [trace] = loadAllEntries(home, 'default').filter((e) => e.layer === Layer.Trace);
    expect(trace.content).toContain('queue fixed with acks');
    expect(trace.content).toContain('Outcome: success');
  });

  it('a session mixing a private scope with an unscoped event is skipped, not promoted', async () => {
    const home = makeRoot('derived-scope');
    const sid = 'sess-mixed';
    await appendSessionEvent(home, 'default', {
      sessionId: sid,
      eventType: 'action',
      content: 'read the private doc',
      source: 'agent',
      scope: 'slack:private:C1',
    });
    await appendSessionEvent(home, 'default', {
      sessionId: sid,
      eventType: 'action',
      content: 'post the public update',
      source: 'agent',
      scope: null,
    });
    await appendSessionEvent(home, 'default', {
      sessionId: sid,
      eventType: 'session_complete',
      content: 'success',
      source: 'agent',
      metadata: { summary: 'mixed session' },
    });

    const result = await consolidate(home, { now: FIXED_NOW });
    expect(result.promotedTraces).toBe(0);
    expect(result.tracesSkippedMixedScope).toBe(1);

    const traces = loadAllEntries(home, 'default').filter((e) => e.layer === Layer.Trace);
    expect(traces).toHaveLength(0);
  });
});

describe('dag buildDag / buildEntityProfiles partition by scope', () => {
  it('buildDag never parents a private fact and a public fact under the same L2, and the private L2 carries the scope', async () => {
    const home = makeRoot('derived-scope');
    const privFacts = ['alice filed X', 'alice noted Y', 'alice closed Z'].map((c) =>
      createMemory(c, {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        layer: Layer.Episodic,
        dagLevel: 1,
        tags: ['extracted', 'speaker:alice'],
        scope: 'slack:private:C1',
      }),
    );
    const pubFacts = ['alice shipped P', 'alice reviewed Q', 'alice merged R'].map((c) =>
      createMemory(c, {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        layer: Layer.Episodic,
        dagLevel: 1,
        tags: ['extracted', 'speaker:alice'],
        scope: null,
      }),
    );
    for (const f of [...privFacts, ...pubFacts]) writeEntry(home, f);

    const fetcher = makeOkFetcher('synthetic-scope-partitioned-summary');
    const result = await buildDag(sqliteStore(home), [...privFacts, ...pubFacts], {
      now: evalNow(),
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      llm: anthropicLlm({ apiKey: 'test-key', fetcher }),
    });

    expect(result.candidateClusters).toBe(2);
    expect(result.summariesCreated).toBe(2);
    expect(result.factsLinked).toBe(6);

    const db = openHippoDb(home);
    try {
      // SAFETY: SELECT projects exactly id, scope; .all() returns rows in that shape.
      const l2s = db.prepare(`SELECT id, scope FROM memories WHERE dag_level = 2`).all() as Array<{
        id: string;
        scope: string | null;
      }>;
      expect(l2s).toHaveLength(2);
      const privateL2 = l2s.find((s) => s.scope === 'slack:private:C1');
      const publicL2 = l2s.find((s) => s.scope === null);
      expect(privateL2?.scope).toBe('slack:private:C1');
      expect(publicL2?.scope).toBeNull();

      // SAFETY: SELECT projects exactly dag_parent_id; .all() returns rows in that shape.
      const privParents = db
        .prepare(`SELECT DISTINCT dag_parent_id FROM memories WHERE id IN (${placeholders(privFacts.length)})`)
        .all(...privFacts.map((f) => f.id)) as Array<{ dag_parent_id: string }>;
      // SAFETY: SELECT projects exactly dag_parent_id; .all() returns rows in that shape.
      const pubParents = db
        .prepare(`SELECT DISTINCT dag_parent_id FROM memories WHERE id IN (${placeholders(pubFacts.length)})`)
        .all(...pubFacts.map((f) => f.id)) as Array<{ dag_parent_id: string }>;
      expect(privParents).toHaveLength(1);
      expect(pubParents).toHaveLength(1);
      expect(privParents[0]!.dag_parent_id).toBe(privateL2!.id);
      expect(pubParents[0]!.dag_parent_id).toBe(publicL2!.id);
    } finally {
      closeHippoDb(db);
    }
  });

  it('buildEntityProfiles never parents a private L2 and a public L2 under the same L3, and the private L3 carries the scope', async () => {
    const home = makeRoot('derived-scope');
    const makeL2 = (content: string, scope: string | null) =>
      createMemory(content, {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        layer: Layer.Semantic,
        tags: ['speaker:alice', 'dag-summary'],
        confidence: 'inferred',
        dagLevel: 2,
        scope,
      });
    const privL2s = [
      'alice prefers python type hints privately',
      'alice ships features in 2-week cycles privately',
      'alice owns the API layer privately',
    ].map((c) => makeL2(c, 'slack:private:C1'));
    const pubL2s = [
      'alice writes typescript publicly',
      'alice prefers strict mode publicly',
      'alice owns the frontend publicly',
    ].map((c) => makeL2(c, null));
    for (const l2 of [...privL2s, ...pubL2s]) writeEntry(home, l2);

    const fetcher = makeOkFetcher('synthetic-scope-partitioned-profile');
    const result = await buildEntityProfiles(sqliteStore(home), [...privL2s, ...pubL2s], {
      now: evalNow(),
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      llm: anthropicLlm({ apiKey: 'k', fetcher }),
    });

    expect(result.profilesCreated).toBe(2);
    expect(result.l2sLinked).toBe(6);

    const db = openHippoDb(home);
    try {
      // SAFETY: SELECT projects exactly id, scope; .all() returns rows in that shape.
      const l3s = db.prepare(`SELECT id, scope FROM memories WHERE dag_level = 3`).all() as Array<{
        id: string;
        scope: string | null;
      }>;
      expect(l3s).toHaveLength(2);
      const privateL3 = l3s.find((s) => s.scope === 'slack:private:C1');
      const publicL3 = l3s.find((s) => s.scope === null);
      expect(privateL3?.scope).toBe('slack:private:C1');
      expect(publicL3?.scope).toBeNull();

      // SAFETY: SELECT projects exactly dag_parent_id; .all() returns rows in that shape.
      const privParents = db
        .prepare(`SELECT DISTINCT dag_parent_id FROM memories WHERE id IN (${placeholders(privL2s.length)})`)
        .all(...privL2s.map((l2) => l2.id)) as Array<{ dag_parent_id: string }>;
      expect(privParents).toHaveLength(1);
      expect(privParents[0]!.dag_parent_id).toBe(privateL3!.id);
    } finally {
      closeHippoDb(db);
    }
  });
});

describe('extract.ts storeExtractedFacts copies the source scope', () => {
  it('facts extracted from a private-scope source carry that scope and its chat', async () => {
    const home = makeRoot('derived-scope');
    const source = createMemory('Alice prefers dark mode and vim keybindings', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      scope: 'slack:private:C1',
      sourceSessionId: 's1',
    });
    writeEntry(home, source);

    const facts: ExtractedFact[] = [
      { content: 'Alice prefers dark mode', tags: ['speaker:alice'], valence: 'neutral' },
    ];
    const stored = await storeExtractedFacts(sqliteStore(home), {
      source,
      facts,
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      now: evalNow(),
    });

    expect(stored).toHaveLength(1);
    expect(stored[0]!.scope).toBe('slack:private:C1');
    const persisted = loadAllEntries(home, 'default').find((e) => e.id === stored[0]!.id);
    expect(persisted!.scope).toBe('slack:private:C1');
    expect(persisted!.sourceSessionId).toBe('s1');
  });
});

describe('assembleBriefFromReceipts excludes restricted receipts', () => {
  function addReceipt(home: string, repo: string, content: string, scope: string | null): string {
    const mem = createMemory(content, {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      tags: [`path:${repo.toLowerCase()}`, 'note'],
      layer: Layer.Semantic,
      confidence: 'verified',
      source: 'manual',
      scope,
    });
    writeEntry(home, mem);
    return mem.id;
  }

  it('quotes the public receipt only, excluding a slack:private and a mixed-case Slack:Private receipt', async () => {
    const home = makeRoot('derived-scope');
    await saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      repo: 'hippo',
      summary: 'seed',
    });
    addReceipt(home, 'hippo', 'the public deploy went out on schedule', null);
    addReceipt(home, 'hippo', 'the private incident channel discussed the outage', 'slack:private:C1');
    addReceipt(home, 'hippo', 'another restricted note in mixed case', 'Slack:Private:C9');

    const { markdown, receiptCount } = await briefFromReceipts(objectsAt(home), 'default', 'hippo');

    expect(receiptCount).toBe(1);
    expect(markdown).toContain('the public deploy went out on schedule');
    expect(markdown).not.toContain('the private incident channel discussed the outage');
    expect(markdown).not.toContain('another restricted note in mixed case');
  });
});

describe('derived memory scope properties', () => {
  // A held scope and the closed one are never joined, not even with themselves.
  const neverJoined = (scope: string): boolean => isQuarantineScope(scope) || scope === CLOSED_SCOPE;

  it('consolidate merge and dedupe partition arbitrary restricted scopes from public rows', async () => {
    const restrictedChoices: readonly string[] = [
      'slack:private:C1',
      'jira:private:P9',
      'Slack:Private:C2',
      'unknown:legacy',
      'quarantine:private:unscoped',
      'quarantine:private:team:eng',
      'Quarantine:Private:C9',
      'personal:private:alice',
      'Personal:Private:bob',
      'team:private:a%b',
      'team:private:a_b',
      'Slack:Private:%_1',
    ];
    const openChoices: readonly (string | null)[] = [
      null,
      '',
      '   ',
      'github:public:org/repo',
      'team:eng',
      'team:a%b_c',
    ];
    const topicChoices: readonly string[] = ['certificates', 'pipelines', 'rollbacks', 'snapshots'];
    const inputs = (scopes: readonly string[]) => both(pick(scopes), both(pick(openChoices), pick(topicChoices)));
    const home = makeRoot('derived-scope-prop');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ replay: { count: 0 } }), 'utf8');
    const session = new RequestStores();
    const files = storeFilesOf(home, { session });
    try {
      const keptApart = async ([restricted, [pubScope, topic]]: [string, [string | null, string]]) => {
        const base = `rotate the staging ${topic} keys before expiry`;
        const p1 = createMemory(base, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Episodic,
          scope: restricted,
        });
        const p2 = createMemory(`${base} privmark-${topic} notify oncall`, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Episodic,
          scope: restricted,
        });
        const u1 = createMemory(base, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Episodic,
          scope: pubScope,
        });
        const u2 = createMemory(`${base} pubmark-${topic} inform channel`, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Episodic,
          scope: pubScope,
        });
        const dupText = `verify the ${topic} backup digest weekly`;
        const dupPriv = createMemory(dupText, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Semantic,
          scope: restricted,
        });
        const dupPub = createMemory(dupText, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Semantic,
          scope: pubScope,
        });
        batchWriteAndDeleteInFolder(
          home,
          [p1, p2, u1, u2, { ...dupPriv, strength: 0.9 }, { ...dupPub, strength: 0.1 }],
          loadAllEntriesIn(files).map((e) => e.id),
        );

        const merged = await consolidate(home, { dryRun: false });
        const semantics = loadAllEntriesIn(files).filter(
          (e) => e.layer === Layer.Semantic && e.source === 'consolidation',
        );
        const privOut = semantics.find((s) => s.scope === restricted);
        const pubOut = semantics.find((s) => s.scope === null);
        const deduped = await deduplicateStore(directSqliteStore(home, { session }));
        // By id: an earlier run's held rows outlast the cleanup, which deletes as sleep does.
        const own = [dupPriv.id, dupPub.id];
        const remainingDups = loadAllEntriesIn(files).filter((e) => own.includes(e.id)).length;
        // Such a pair is never merged, so then only the public pair is.
        const held = neverJoined(restricted);
        const pairs = held ? 1 : 2;
        const outcome = {
          split:
            merged.merged === pairs * 2 &&
            merged.semanticCreated === pairs &&
            semantics.length === pairs &&
            (held
              ? privOut === undefined
              : privOut !== undefined &&
                privOut.content.includes(`privmark-${topic}`) &&
                !privOut.content.includes(`pubmark-${topic}`)) &&
            pubOut !== undefined &&
            pubOut.content.includes(`pubmark-${topic}`) &&
            !pubOut.content.includes(`privmark-${topic}`),
          dedupe: deduped.removed === 0 && remainingDups === 2 ? 'kept both' : 'lost a copy',
        };
        expect(outcome).toEqual({ split: true, dedupe: 'kept both' });
      };
      // Never-joined scopes last: they never merge, so without the scope split a random id decides if they fail, and how.
      await forAll(85, 13, inputs(restrictedChoices.filter((scope) => !neverJoined(scope))), keptApart);
      await forAll(86, 3, inputs(restrictedChoices.filter(neverJoined)), keptApart);
    } finally {
      session.close();
    }
  });

  it('consolidate merge and dedupe keep two projects apart, whether the other is named, user-global or unknown', async () => {
    const home = makeRoot('derived-origin-prop');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ replay: { count: 0 } }), 'utf8');
    const session = new RequestStores();
    const files = storeFilesOf(home, { session });
    const episodic = (content: string, originProject: string | null) => ({
      ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Episodic }),
      originProject,
    });
    const gen = both(pick(['billing', 'search', 'checkout']), pick(['certificates', 'pipelines', 'rollbacks']));
    try {
      await forAll(0x7606, 2, gen, async ([named, topic]) => {
        const others = [`${named}-fork`, '', null];
        const seen = [];
        for (const other of others) {
          const base = `rotate the staging ${topic} keys before expiry`;
          const dupText = `verify the ${topic} backup digest weekly`;
          const dup = (originProject: string | null, strength: number) => ({
            ...createMemory(dupText, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Semantic }),
            originProject,
            strength,
          });
          batchWriteAndDeleteInFolder(
            home,
            [
              episodic(base, named),
              episodic(`${base} ownmark-${topic} notify oncall`, named),
              episodic(base, other),
              episodic(`${base} othermark-${topic} inform channel`, other),
              dup(named, 0.9),
              dup(other, 0.1),
            ],
            loadAllEntriesIn(files).map((e) => e.id),
          );

          const merged = await consolidate(home, { dryRun: false });
          const made = loadAllEntriesIn(files).filter(
            (e) => e.layer === Layer.Semantic && e.source === 'consolidation',
          );
          const marksOf = (origin: string | null) =>
            made
              .filter((e) => e.originProject === origin)
              .map((e) => ['ownmark', 'othermark'].filter((mark) => e.content.includes(`${mark}-${topic}`)));
          const deduped = await deduplicateStore(directSqliteStore(home, { session }));
          seen.push({
            other,
            merged: merged.merged,
            created: merged.semanticCreated,
            own: marksOf(named),
            theirs: marksOf(other),
            dedupeRemoved: deduped.removed,
            copiesLeft: loadAllEntriesIn(files).filter((e) => e.content === dupText).length,
          });
        }
        expect(seen).toEqual(
          others.map((other) => ({
            other,
            merged: 4,
            created: 2,
            own: [['ownmark']],
            theirs: [['othermark']],
            dedupeRemoved: 0,
            copiesLeft: 2,
          })),
        );
      });
    } finally {
      session.close();
    }
  });
});
