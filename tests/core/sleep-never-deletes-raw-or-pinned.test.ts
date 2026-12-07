// C1 + H10: sleep never auto-deletes a raw or pinned row, keeps a change made while it
// awaits the LLM, and a dry run previews the deletes a real sleep would make.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { consolidate } from '../../src/index.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { sleepWholeStore, supersede } from '../../src/api/index.js';
import { runSleep } from '../../src/api/sleep/sleep-run.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { sleepResultLines } from '../../src/surface/cli/sleep-render.js';
import { makeRoot } from '../_helpers/make-root.js';
import {
  loadEveryTenantEntries,
  deleteEntry,
  loadAllDirtySummaries,
  batchWriteAndDeleteInFolder,
} from '../_helpers/root-forms.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { detailLines } from '../_helpers/sleep-lines.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, pick } from '../_helpers/property.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

/** Sleep and decay here run on the pre-1.46 7-day base, so memories fade within the test's horizon. */
const createMemory7 = (content: string, options: Parameters<typeof createMemory>[1] = {}) =>
  createMemory(content, { baseHalfLifeDays: 7, ...options });

const roots: string[] = [];

function newRoot(configJson?: string): string {
  const root = makeRoot('c1');
  roots.push(root);
  if (configJson) writeFileSync(join(root, 'config.json'), configJson);
  return root;
}

const rawRow = (content: string): MemoryEntry =>
  createMemory7(content, { kind: 'raw', artifactRef: 'slack://T1/C1/1.0', owner: 'user:U1' });
const ctxFor = (hippoRoot: string): FullContext =>
  apiCtx(hippoRoot, 'default', { subject: 'sleep-test', role: 'admin' });
const sixtyDaysOn = (): Date => new Date(Date.now() + 60 * DAY_MS);
const CACHE_FACT = 'the build cache lives in /var/cache/hippo on the CI runners';

function summarizer(text: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('real network call in a test');
    }),
  );
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ content: [{ text }] }), { status: 200 }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const r of roots.splice(0)) removeDir(r);
});
const { writeEntry, readEntry, sqliteStore, apiCtx } = sessionPerTest();

describe('consolidate never deletes a raw row', () => {
  it.each([false, true])('memoryValue.enabled=%s: the decayed raw row stays, the plain row goes', async (mv) => {
    const root = newRoot(JSON.stringify({ memoryValue: { enabled: mv } }));
    const raw = rawRow('slack message: the deploy moved to friday');
    const plain = createMemory7('an ordinary memory that should decay away');
    writeEntry(root, raw);
    writeEntry(root, plain);

    await consolidate(root, { now: sixtyDaysOn() });

    expect(readEntry(root, raw.id)?.kind).toBe('raw');
    expect(readEntry(root, plain.id)).toBeNull();
    // A second sleep has nothing left to remove: the plain row is already gone and the raw row is never deleted.
    await expect(consolidate(root, { now: sixtyDaysOn() })).resolves.toMatchObject({ removed: 0 });
    expect(readEntry(root, raw.id)?.kind).toBe('raw');
  });
});

describe('the sleep audit and dedup respect raw and pinned rows', () => {
  it('audit deletes only the plain junk row and logs the caller and a reason', async () => {
    const root = newRoot();
    const raw = rawRow('yes!');
    const pinned = createMemory7('ok ok', { pinned: true });
    const plain = createMemory7('nope');
    for (const e of [raw, pinned, plain]) writeEntry(root, e);

    const result = await sleepWholeStore(ctxFor(root), { noShare: true });

    expect(readEntry(root, raw.id)).not.toBeNull();
    expect(readEntry(root, pinned.id)).not.toBeNull();
    expect(readEntry(root, plain.id)).toBeNull();
    expect(result.audit).toEqual({ errorsRemoved: 1, warningCount: 2 });
    const db = openHippoDb(root);
    try {
      const forgets = listAuditEvents(db, { tenantId: 'default', op: 'forget' });
      expect(forgets.map((f) => f.targetId)).toEqual([plain.id]);
      expect(forgets[0]!.actor).toBe('sleep-test');
      expect(String(forgets[0]!.metadata.reason)).toMatch(/^sleep-audit: /);
    } finally {
      closeHippoDb(db);
    }
  });

  it('dedup keeps a pinned duplicate', async () => {
    const root = newRoot();
    const keeper = createMemory7(CACHE_FACT);
    const pinnedCopy = { ...createMemory(CACHE_FACT, { pinned: true }), strength: 0.5 };
    writeEntry(root, keeper);
    writeEntry(root, pinnedCopy);

    await deduplicateStore(sqliteStore(root));

    expect(readEntry(root, keeper.id)?.content).toBe(CACHE_FACT);
    expect(readEntry(root, pinnedCopy.id)).toMatchObject({ content: CACHE_FACT, pinned: true });
  });

  it('an automatic delete refuses a pinned or raw row; an explicit forget still deletes', () => {
    const root = newRoot();
    const pinned = createMemory7('ok ok', { pinned: true });
    const raw = rawRow('yes!');
    for (const e of [pinned, raw]) writeEntry(root, e);

    expect(deleteEntry(root, pinned.id, { automatic: true })).toBe(false);
    expect(deleteEntry(root, raw.id, { automatic: true })).toBe(false);
    expect(readEntry(root, raw.id)).not.toBeNull();
    expect(deleteEntry(root, pinned.id)).toBe(true);
  });

  it('the sleep audit keeps a row pinned after its snapshot was taken', async () => {
    const root = newRoot();
    const pinned = createMemory7('nope', { pinned: true });
    writeEntry(root, pinned);
    const staleIssue = {
      memoryId: parseMemoryId(pinned.id),
      content: 'nope',
      severity: 'error' as const,
      reason: 'too short',
    };

    const result = await runSleep(
      ctxFor(root),
      { noShare: true },
      {
        auditMemories: () => ({ total: 1, clean: 0, issues: [staleIssue] }),
      },
    );

    expect(readEntry(root, pinned.id)).not.toBeNull();
    expect(result.audit?.errorsRemoved ?? 0).toBe(0);
  });

  it('a dry run previews the dedup and audit deletes and deletes nothing', async () => {
    const root = newRoot();
    const rows = [createMemory7('nope'), createMemory7(CACHE_FACT), { ...createMemory(CACHE_FACT), strength: 0.5 }];
    for (const e of rows) writeEntry(root, e);

    const result = await sleepWholeStore(ctxFor(root), { dryRun: true, noShare: true });

    expect(result.deduped?.removed).toBe(1);
    expect(result.audit).toEqual({ errorsRemoved: 1, warningCount: 0 });
    expect(result.shared).toBeUndefined();
    expect(loadEveryTenantEntries(root)).toHaveLength(3);
  });

  it('the dry-run render says "would" instead of "removed"', () => {
    const out = sleepResultLines({
      active: 3,
      removed: 0,
      mergedEpisodic: 0,
      newSemantic: 0,
      dryRun: true,
      events: [],
      deduped: { removed: 1, semDups: 0, epiDups: 1, crossDups: 0 },
      audit: { errorsRemoved: 1, warningCount: 0 },
    }).join('\n');
    expect(out).toContain('Would dedupe 1 duplicates');
    expect(out).toContain('Audit: would remove 1 junk memories');
    expect(out).not.toMatch(/Deduped|removed 1 junk/);
  });

  it('keeps arbitrary pinned junk and duplicate rows across sleepWholeStore and automatic delete', async () => {
    const junkTexts: readonly string[] = [
      'nope',
      'wait',
      'tbd!',
      'done',
      'bump to v1.2.3 for the release',
      'Merge branch main into dev',
      'WIP: rework the cache layer',
      'chore: release 4.5.6 candidate',
    ];
    const gen = both(pick(junkTexts), both(pick(['cache fact alpha', 'token rule beta']), pick([false, true])));
    const longAgo = new Date(Date.now() - 400 * DAY_MS).toISOString();
    const root = newRoot();
    await forAll(94, 16, gen, async ([junkText, [dupText, mvEnabled]]) => {
      writeFileSync(
        join(root, 'config.json'),
        JSON.stringify({ memoryValue: { enabled: mvEnabled }, dormant: { enabled: false } }),
      );
      const pinnedJunk = createMemory7(junkText, { pinned: true });
      const plainJunk = createMemory7(`${junkText}.`);
      const pinnedFaded = {
        ...createMemory7('the staging database restores nightly from the eu bucket', { pinned: true }),
        created: longAgo,
        lastRetrieved: longAgo,
      };
      const plainFaded = {
        ...createMemory7('invoice exports run on the first monday of every month'),
        created: longAgo,
        lastRetrieved: longAgo,
      };
      const keeper = createMemory7(`the service stores ${dupText} under /var/cache/hippo`, { layer: Layer.Semantic });
      const pinnedDup = {
        ...createMemory7(`the service stores ${dupText} under /var/cache/hippo`, {
          layer: Layer.Semantic,
          pinned: true,
        }),
        outcomeNegative: 1,
        strength: 0.4,
      };
      const pinnedRows = [pinnedJunk, pinnedFaded, pinnedDup];
      const rows = [...pinnedRows, plainJunk, plainFaded, keeper];
      for (const e of [...pinnedRows, plainJunk, plainFaded, { ...keeper, retrievalCount: 2 }]) {
        writeEntry(root, e);
      }

      let outcome = 'pinned rows kept';
      try {
        await sleepWholeStore(ctxFor(root), { noShare: true });

        const stillPinned = pinnedRows.every((e) => readEntry(root, e.id)?.pinned === true);
        const autoDeleted = pinnedRows.some((e) => deleteEntry(root, e.id, { automatic: true }));
        const controlsGone =
          readEntry(root, plainJunk.id) === null &&
          readEntry(root, plainFaded.id) === null &&
          readEntry(root, keeper.id) !== null;
        if (!stillPinned || autoDeleted) outcome = 'pinned row deleted';
        else if (!controlsGone) outcome = 'sleep did not run';
      } finally {
        for (const e of rows) deleteEntry(root, e.id);
      }
      expect(outcome).toBe('pinned rows kept');
    });
  });

  it('keeps a junk, faded or duplicate memory that backs any kind of object across sleepWholeStore and automatic delete', async () => {
    const objects = {
      predictions: ['class_tag', 'claim_text'],
      decisions: ['decision_text'],
      incidents: ['incident_text'],
      processes: ['process_name'],
      policies: ['policy_name', 'policy_text', 'valid_from'],
      skills: ['skill_name', 'instructions'],
      project_briefs: ['repo', 'summary'],
      customer_notes: ['customer', 'note'],
    };
    const backWith = (root: string, table: string, columns: readonly string[], memoryId: string): void => {
      const db = openHippoDb(root);
      try {
        db.prepare(
          `INSERT INTO ${table} (memory_id, tenant_id, created_at, ${columns.join(', ')}) ` +
            `VALUES (?, 'default', ?, ${columns.map(() => '?').join(', ')})`,
        ).run(memoryId, new Date().toISOString(), ...columns.map((column) => `${column} of ${memoryId}`));
      } finally {
        closeHippoDb(db);
      }
    };
    const longAgo = new Date(Date.now() - 400 * DAY_MS).toISOString();
    const root = newRoot();
    await forAll(
      0x7909,
      2,
      both(pick(['nope', 'wait', 'tbd!', 'done']), pick([false, true])),
      async ([junkText, mv]) => {
        writeFileSync(
          join(root, 'config.json'),
          JSON.stringify({ memoryValue: { enabled: mv }, dormant: { enabled: false } }),
        );
        const backed = Object.entries(objects).flatMap(([table, columns]) => {
          const dupText = `the ${table} cache lives under /var/cache/hippo`;
          const rows = {
            junk: createMemory7(junkText),
            faded: {
              ...createMemory7(`the ${table} ledger closes on the first monday of every month`),
              created: longAgo,
              lastRetrieved: longAgo,
            },
            duplicate: { ...createMemory7(dupText, { layer: Layer.Semantic }), strength: 0.4 },
          };
          writeEntry(root, { ...createMemory7(dupText, { layer: Layer.Semantic }), retrievalCount: 2 });
          return Object.entries(rows).map(([why, entry]) => {
            writeEntry(root, entry);
            backWith(root, table, columns, entry.id);
            return { name: `${table} ${why}`, id: entry.id };
          });
        });
        const plainJunk = createMemory7(`${junkText}.`);
        const plainFaded = {
          ...createMemory7('invoice exports run on the first monday of every month'),
          created: longAgo,
          lastRetrieved: longAgo,
        };
        for (const e of [plainJunk, plainFaded]) writeEntry(root, e);

        await sleepWholeStore(ctxFor(root), { noShare: true });

        const missing = backed.filter((b) => readEntry(root, b.id) === null).map((b) => b.name);
        const autoDeleted = backed.filter((b) => deleteEntry(root, b.id, { automatic: true })).map((b) => b.name);
        const controlsLeft = [plainJunk, plainFaded].filter((e) => readEntry(root, e.id) !== null).length;
        for (const b of backed) deleteEntry(root, b.id);
        expect({ missing, autoDeleted, controlsLeft }).toEqual({ missing: [], autoDeleted: [], controlsLeft: 0 });
      },
    );
  });
});

describe('a row changed while sleep awaits the LLM keeps the change', () => {
  it('a mid-sleep pin, forget and supersede all survive the batch flush', async () => {
    const root = newRoot();
    const condemned = createMemory7('a fact that decays below the threshold by day sixty');
    const forgotten = createMemory7('the staging cluster restarts every sunday at noon', { baseHalfLifeDays: 30 });
    const replaced = createMemory7('invoices are exported as csv files on the first monday', { baseHalfLifeDays: 30 });
    for (const e of [condemned, forgotten, replaced]) writeEntry(root, e);

    let calls = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      if (calls++ === 0) {
        writeEntry(root, { ...readEntry(root, condemned.id)!, pinned: true });
        deleteEntry(root, forgotten.id);
        await supersede(ctxFor(root), replaced.id, 'invoices are exported as parquet files on the first monday');
      }
      return new Response(JSON.stringify({ content: [{ text: '[]' }] }), { status: 200 });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('real network call in a test');
      }),
    );
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');

    const result = await consolidate(root, { now: sixtyDaysOn(), fetcher });

    expect(fetcher).toHaveBeenCalled();
    expect(readEntry(root, condemned.id)?.pinned).toBe(true);
    expect(readEntry(root, forgotten.id)).toBeNull();
    expect(readEntry(root, replaced.id)?.supersededBy).toMatch(/^mem_[0-9a-f]+$/);
    expect(result.removed).toBe(0);
    expect(result.removedIds).toEqual([]);
    expect(detailLines(result)).toContain(
      `  ↩  ${condemned.id} not removed: pinned or already gone before sleep saved`,
    );
  });

  it('facts linked to a new summary keep the link, so the next sleep pays for no duplicate or rebuild', async () => {
    const root = newRoot();
    const facts = [
      'alice moved the deploy to friday',
      'alice owns the billing service',
      'alice reviews every schema change',
    ].map((text) => createMemory7(text, { layer: Layer.Semantic, dagLevel: 1, tags: ['extracted', 'speaker:alice'] }));
    for (const f of facts) writeEntry(root, f);
    const fetcher = summarizer('Alice moved the deploy to Friday, owns billing and reviews schema changes.');

    await consolidate(root, { now: new Date(Date.now() + DAY_MS), fetcher });
    await consolidate(root, { now: new Date(Date.now() + 2 * DAY_MS), fetcher });

    const after = facts.map((f) => readEntry(root, f.id)!);
    expect(after[0]!.dagParentId).toMatch(/^[a-z]+_[0-9a-f]+$/);
    expect(new Set(after.map((f) => f.dagParentId)).size).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await loadAllDirtySummaries(root)).toEqual([]);
  });

  it('a summary rebuilt during sleep keeps its new text', async () => {
    const root = newRoot();
    const summary = createMemory7('alice owns the billing service', {
      layer: Layer.Semantic,
      dagLevel: 2,
      tags: ['speaker:alice', 'dag-summary'],
    });
    writeEntry(root, summary);
    writeEntry(
      root,
      createMemory7('alice now also runs the friday deploy', {
        layer: Layer.Semantic,
        dagLevel: 1,
        dagParentId: summary.id,
        tags: ['extracted', 'speaker:alice'],
      }),
    );
    const rebuilt = 'Alice owns the billing service and runs the Friday deploy.';

    await consolidate(root, { now: new Date(Date.now() + DAY_MS), fetcher: summarizer(rebuilt) });

    expect(readEntry(root, summary.id)?.content).toBe(rebuilt);
  });

  it('a row queued twice in one flush keeps its last version, even a field set back to its loaded value', () => {
    const root = newRoot();
    writeEntry(root, createMemory7('the deploy runs on friday'));
    const [loaded] = loadEveryTenantEntries(root);
    const snapshot = new Map([[loaded!.id, structuredClone(loaded!)]]);

    batchWriteAndDeleteInFolder(
      root,
      [
        { ...loaded!, strength: 0.5 },
        { ...loaded!, retrievalCount: 1 },
      ],
      [],
      { snapshot },
    );

    expect(readEntry(root, loaded!.id)).toMatchObject({ strength: loaded!.strength, retrievalCount: 1 });
  });
});
