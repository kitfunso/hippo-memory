import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { loadConfig } from '../../src/host/config-file.js';
import { contextGet, type ContextOptions } from '../../src/api/index.js';
import { createDeliveryRecorder, type DeliveryObserver } from '../../src/api/delivery/delivery-recorder.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { DEFAULT_EMBEDDING_MODEL } from '../../src/base/embeddings/local.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { sessionDigestId, SESSION_DIGEST_TAG } from '../../src/base/session/session-digest-row.js';
import { saveSessionHandoff } from '../_helpers/root-forms.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, int } from '../_helpers/property.js';

const { writeEntry, sqliteStore, apiCtx } = sessionPerTest();

const PROJECT = 'proj-a';

let tmpRoot: string;
let local: string;
let ctx: FullContext;

function seed(root: string, content: string, extra: Partial<MemoryEntry> = {}) {
  const entry = {
    ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
    originProject: PROJECT,
    ...extra,
  };
  writeEntry(root, entry);
  return entry;
}

function ids(result: { entries: Array<{ entry: { id: string } }> }) {
  return result.entries.map((e) => e.entry.id);
}

function writeConfig(root: string, json: string): void {
  fs.writeFileSync(path.join(root, 'config.json'), json);
  ctx = { ...ctx, config: loadConfig(root) };
}

function recallOff(root: string): void {
  writeConfig(root, '{"pinnedInject":{"promptRecall":false}}');
}

function promptRecallOn(root: string): void {
  writeConfig(
    root,
    JSON.stringify({
      pinnedInject: {
        promptRecall: true,
        promptRecallThreshold: 0.1,
        promptRecallMinShared: 1,
      },
    }),
  );
}

beforeEach(() => {
  tmpRoot = makeRoot('global-read-order', { init: false });
  local = path.join(tmpRoot, 'local', '.hippo');
  const globalRoot = path.join(tmpRoot, 'global');
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(globalRoot, { recursive: true });
  initTestStore(local);
  initTestStore(globalRoot);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  ctx = apiCtx(local, 'default', { subject: 'cli', role: 'admin' });
});

const HANDOFF_SESSION = 'earlier';

function saveTranscriptHandoff(root: string): void {
  saveSessionHandoff(root, 'default', {
    version: 1,
    sessionId: HANDOFF_SESSION,
    summary: 'Reviewed the deploy plan with the release owner',
    nextAction: 'tag the release',
    evidence: { derivedFrom: 'transcript' },
  });
}

function seedHandoffDigest(root: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return seed(root, 'Closed the session after the deploy review and the tag plan', {
    id: sessionDigestId('default', HANDOFF_SESSION),
    tags: [SESSION_DIGEST_TAG],
    source: SESSION_DIGEST_TAG,
    sourceSessionId: HANDOFF_SESSION,
    ...extra,
  });
}

function withGlobalAmbient(
  base: FullContext,
  onCall: (args: Parameters<FullContext['store']['contextReads']['ambientCandidates']>) => void,
): FullContext {
  const reach = base.reach;
  const global = reach?.global;
  if (reach === undefined || global === undefined) throw new Error('the test needs a global store in reach');
  const reads = global.store.contextReads;
  return {
    ...base,
    reach: {
      ...reach,
      global: {
        ...global,
        store: {
          ...global.store,
          contextReads: {
            ...reads,
            ambientCandidates: (...args: Parameters<typeof reads.ambientCandidates>) => {
              onCall(args);
              return reads.ambientCandidates(...args);
            },
          },
        },
      },
    },
  };
}

function countingGlobalReads(base: FullContext) {
  let count = 0;
  return {
    ctx: withGlobalAmbient(base, () => {
      count += 1;
    }),
    calls: () => count,
  };
}

describe('a pinned-only context call with a transcript handoff', () => {
  it('reads the global store once when an omitted transcript handoff hides its digest, and books the digest as filtered', async () => {
    recallOff(local);
    const globalRoot = path.join(tmpRoot, 'global');
    const shown = seed(globalRoot, 'the deploy checklist names the release owner', { pinned: true });
    const digest = seedHandoffDigest(globalRoot, { pinned: true });
    saveTranscriptHandoff(local);
    const rec = createDeliveryRecorder({
      now: evalNow(),
      ledger: sqliteStore(local).ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({ session_id: 'now', hook_event_name: 'UserPromptSubmit' }),
    });
    const counted = countingGlobalReads(ctx);
    const result = await contextGet(counted.ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      currentSessionId: 'now',
      ownHandoffOnly: true,
      budget: 2000,
      deliveryObserver: rec,
    });

    expect(ids(result)).toContain(shown.id);
    expect(ids(result)).not.toContain(digest.id);
    expect(counted.calls()).toBe(1);
    expect(rec.takeEvent()?.filteredCount).toBe(1);
  });

  it('reads recent rows once after the task sections, so a hidden handoff digest gives its recent slot to the next row', async () => {
    recallOff(local);
    const globalRoot = path.join(tmpRoot, 'global');
    const nowMs = Date.now();
    const older = seed(globalRoot, 'the release branch freezes on thursday at noon', {
      created: new Date(nowMs - 60_000).toISOString(),
    });
    for (let i = 0; i < 31; i++) {
      seed(globalRoot, `other project release note number ${i} from another repo`, {
        originProject: 'other-project',
        created: new Date(nowMs - 30_000 + i).toISOString(),
      });
    }
    const digest = seedHandoffDigest(globalRoot);
    const opts: ContextOptions = {
      pinnedOnly: true,
      currentProject: PROJECT,
      currentSessionId: 'now',
      ownHandoffOnly: true,
      includeRecent: 1,
      budget: 2000,
    };

    const control = await contextGet(ctx, opts);
    expect(ids(control)).toContain(digest.id);
    expect(ids(control)).not.toContain(older.id);

    saveTranscriptHandoff(local);
    const counted = countingGlobalReads(ctx);
    const result = await contextGet(counted.ctx, opts);
    expect(ids(result)).toContain(older.id);
    expect(ids(result)).not.toContain(digest.id);
    expect(counted.calls()).toBe(1);
  });

  it('offers a matching unpinned handoff digest to prompt recall, where eligibility rejects it, so the delivery rows match master', async () => {
    promptRecallOn(local);
    const globalRoot = path.join(tmpRoot, 'global');
    const digest = seedHandoffDigest(globalRoot);
    saveTranscriptHandoff(local);
    const rec = createDeliveryRecorder({
      now: evalNow(),
      ledger: sqliteStore(local).ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({ session_id: 'now', hook_event_name: 'UserPromptSubmit' }),
    });
    const offeredPromptRecall: string[] = [];
    const filteredIds: string[] = [];
    const observer: DeliveryObserver = {
      ...rec,
      offer: (entries, isGlobal, pool) => {
        if (pool === 'prompt-recall') offeredPromptRecall.push(...entries.map((entry) => entry.id));
        rec.offer(entries, isGlobal, pool);
      },
      filtered: (id) => {
        filteredIds.push(id);
        rec.filtered(id);
      },
    };
    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      currentSessionId: 'now',
      ownHandoffOnly: true,
      prompt: 'deploy review tag plan',
      budget: 2000,
      deliveryObserver: observer,
    });

    expect(ids(result)).not.toContain(digest.id);
    expect({ offeredPromptRecall, filteredIds }).toEqual({ offeredPromptRecall: [digest.id], filteredIds: [] });
    expect(rec.takeEvent()).toMatchObject({
      consideredCount: 1,
      filteredCount: 0,
      rejectedCount: 1,
      candidates: [
        {
          memoryId: digest.id,
          sourceStore: 'global',
          pool: 'prompt-recall',
          stage: 'eligible',
          outcome: 'rejected',
          reason: 'scope',
          rank: null,
          score: null,
          tokens: null,
        },
      ],
    });
  });
});

describe('global recall read order', () => {
  it('starts the global recall read before the task sections finish loading, with the same rows', async () => {
    promptRecallOn(local);
    seed(path.join(tmpRoot, 'global'), 'the postgres migration script needs a rollback plan before deploy');
    const opts: ContextOptions = {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'postgres migration rollback plan',
    };
    const plain = await contextGet(ctx, opts);
    const events: string[] = [];
    const baseWatched = withGlobalAmbient(ctx, (args) => {
      events.push(args[1].recall === undefined ? 'global pins' : 'global recall');
    });
    const watched: FullContext = {
      ...baseWatched,
      store: {
        ...ctx.store,
        continuity: async (...args: Parameters<typeof ctx.store.continuity>) => {
          await new Promise((settle) => setTimeout(settle, 30));
          events.push('sections');
          return ctx.store.continuity(...args);
        },
      },
    };
    const early = await contextGet(watched, opts);

    expect({ events, ids: ids(early) }).toEqual({ events: ['global recall', 'sections'], ids: ids(plain) });
  });
});

describe("the prompt's vector, started ahead of the store reads", () => {
  const PROMPT = 'how should the postgres migration rollback plan work';
  const VECTOR = [1, 0];

  /** What the hook sends, and in which order it started, took and embedded the vector and read the task sections. */
  async function sent(take: EmbeddingProvider['startQuery'] | 'none', loadModelBy: number) {
    promptRecallOn(local);
    const near = seed(local, 'Always take a database snapshot before altering tables in production');
    const worded = seed(local, 'the postgres migration script needs a rollback plan before deploy');
    await sqliteStore(local).vectorWrites.writeVectors({
      tenantId: near.tenantId,
      model: embeddingIndexIdentity(DEFAULT_EMBEDDING_MODEL),
      replaceIndex: false,
      rows: [{ memoryId: near.id, vector: VECTOR }],
    });
    const events: string[] = [];
    const provider: EmbeddingProvider = {
      kind: 'local',
      id: DEFAULT_EMBEDDING_MODEL,
      model: DEFAULT_EMBEDDING_MODEL,
      isAvailable: () => true,
      weightsOnDisk: () => true,
      embed: async (texts) => {
        events.push('embedded');
        return texts.map(() => VECTOR);
      },
    };
    if (take !== 'none') {
      provider.startQuery = (text, loadBy) => {
        events.push(text === PROMPT && loadBy === loadModelBy ? 'started' : 'started on something else');
        return take?.(text, loadBy);
      };
    }
    const watched: FullContext = {
      ...ctx,
      infra: { ...ctx.infra, embedderFor: () => provider },
      store: {
        ...ctx.store,
        continuity: async (...args: Parameters<typeof ctx.store.continuity>) => {
          events.push('sections');
          return ctx.store.continuity(...args);
        },
      },
    };
    const result = await contextGet(watched, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: PROMPT,
      loadModelBy,
    });
    const names = new Map([
      [near.id, 'near'],
      [worded.id, 'worded'],
    ]);
    return { events, rows: ids(result).map((id) => names.get(id)) };
  }

  const failing = (late: () => void) => () => ({
    take: async (): Promise<number[]> => {
      late();
      throw new Error('the thread failed');
    },
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    return () => vi.useRealTimers();
  });

  it.each<[string, EmbeddingProvider['startQuery'] | 'none', string[], string[]]>([
    ['is taken as it comes', () => ({ take: async () => VECTOR }), ['started', 'sections'], ['near', 'worded']],
    ['cannot start', () => undefined, ['started', 'sections', 'embedded'], ['near', 'worded']],
    ['has no way to start', 'none', ['sections', 'embedded'], ['near', 'worded']],
    ['fails in time', failing(() => {}), ['started', 'sections', 'embedded'], ['near', 'worded']],
    ['fails too late', failing(() => vi.setSystemTime(Date.now() + 2000)), ['started', 'sections'], ['worded']],
  ])('%s', async (_name, take, events, rows) => {
    expect(await sent(take, Date.now() + 1000)).toEqual({ events, rows });
  });
});

describe('the recent-context floor', () => {
  it("holds a row hippo wrote to the automatic check and a person's row to the older, looser floor", async () => {
    const cut = [
      'Found local migration files to be',
      'Found the flaky retry test in the deploy suite to be',
      'Checked the staging logs and found the worker to be',
      'bump build 78 for testflight deploy',
    ];
    const kept = [
      'Keep test schema setup outside production migrations because production applies every sorted migration.',
      'The nightly job keeps the cache warm for the deploy pipeline',
    ];
    const dropped = ['to keep the cache warm', 'chore: bump version to 1.72.0 for the release'];
    const writers = {
      hippo: { source: 'capture', confidence: 'observed' },
      person: { source: 'cli', confidence: 'verified' },
    } as const;
    const startMs = Date.now() - 3_600_000;
    let run = 0;
    const other = <T>(texts: readonly T[], i: number, step: number): T => texts[(i + step) % texts.length]!;
    await forAll(0x6808, 4, both(int(0, 3), both(int(1, 3), int(0, 1))), async ([split, [apart, side]]) => {
      const fresh = path.join(tmpRoot, `run-${run}`, '.hippo');
      fs.mkdirSync(fresh, { recursive: true });
      initTestStore(fresh);
      ctx = apiCtx(fresh, 'default', { subject: 'cli', role: 'admin' });
      recallOff(fresh);
      const rows = [
        [cut[split]!, 'hippo', false],
        [other(cut, split, apart), 'person', true],
        [kept[side]!, 'hippo', true],
        [other(kept, side, 1), 'person', true],
        [dropped[side]!, 'hippo', false],
        [other(dropped, side, 1), 'person', false],
      ] as const;
      const at = startMs + run++ * 60_000;
      const seeded = rows.map(([text, writer], i) => {
        const stamp = new Date(at + i * 1000).toISOString();
        return seed(fresh, text, { ...writers[writer], created: stamp, lastRetrieved: stamp });
      });
      const result = await contextGet(ctx, {
        pinnedOnly: true,
        currentProject: PROJECT,
        includeRecent: 6,
        budget: 4000,
      });
      const shown = new Set(ids(result));
      expect(rows.map(([text, writer], i) => [text, writer, shown.has(seeded[i]!.id)])).toEqual(
        rows.map(([text, writer, surfaces]) => [text, writer, surfaces]),
      );
    });
  });
});
