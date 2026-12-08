/** EI2 T3/T6/T7: derived memories keep the source scope; briefs never quote a restricted receipt. */

import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestStores } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { consolidate } from '../../src/index.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { briefFromReceipts } from '../../src/domain/objects/project-briefs.js';
import { loadConfig } from '../../src/host/config-file.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, appendSessionEvent, batchWriteAndDeleteInFolder } from '../_helpers/root-forms.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import { saveProjectBrief } from '../../src/entry/testing.js';
import { loadAllEntriesIn } from '../../src/store/sqlite/fixtures.js';
import { storeFilesOf, sqliteStore as directSqliteStore } from '../_helpers/env-global-opens.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, pick } from '../_helpers/property.js';

const { writeEntry, objectsAt } = sessionPerTest();

pinClock();

describe('auto-promote stamps the session scope, or skips a mixed one', () => {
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
    const gen = both(pick(restrictedChoices), both(pick(openChoices), pick(topicChoices)));
    const home = makeRoot('derived-scope-prop');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ replay: { count: 0 } }), 'utf8');
    const session = new RequestStores();
    const files = storeFilesOf(home, { session });
    try {
      await forAll(85, 16, gen, async ([restricted, [pubScope, topic]]) => {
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
        const remainingDups = loadAllEntriesIn(files).filter((e) => e.content === dupText).length;
        const outcome = {
          split:
            merged.merged === 4 &&
            merged.semanticCreated === 2 &&
            semantics.length === 2 &&
            privOut !== undefined &&
            pubOut !== undefined &&
            privOut.content.includes(`privmark-${topic}`) &&
            !privOut.content.includes(`pubmark-${topic}`) &&
            pubOut.content.includes(`pubmark-${topic}`) &&
            !pubOut.content.includes(`privmark-${topic}`),
          dedupe: deduped.removed === 0 && remainingDups === 2 ? 'kept both' : 'lost a copy',
        };
        expect(outcome).toEqual({ split: true, dedupe: 'kept both' });
      });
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
