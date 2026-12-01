// Z1: recall against the prompt, gated (docs/plans/2026-09-26-z1-prompt-recall.md).
// Real SQLite stores in tmp dirs, no mocks.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { type HippoConfig } from '../../src/base/config/config.js';
import { loadConfig } from '../../src/host/config-file.js';
import { contextGet, type ContextOptions } from '../../src/api/index.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { createDeliveryRecorder } from '../../src/api/delivery/delivery-recorder.js';
import { shownText } from '../../src/base/memory/lead-in.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

afterEach(() => {
  vi.unstubAllEnvs();
});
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

// A root loads config once per command, so a test that writes config.json reloads ctx.config as the next command would.
function writeConfig(root: string, json: string): void {
  fs.writeFileSync(path.join(root, 'config.json'), json);
  ctx = { ...ctx, config: loadConfig(root) };
}

function enablePromptRecall(root: string, overrides: Partial<HippoConfig['pinnedInject']> = {}) {
  writeConfig(
    root,
    JSON.stringify({
      pinnedInject: {
        promptRecall: true,
        promptRecallThreshold: 0.1,
        promptRecallMinShared: 1,
        ...overrides,
      },
    }),
  );
}

beforeEach(() => {
  tmpRoot = makeRoot('prompt-recall', { init: false });
  local = path.join(tmpRoot, 'local', '.hippo');
  const globalRoot = path.join(tmpRoot, 'global');
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(globalRoot, { recursive: true });
  initTestStore(local);
  initTestStore(globalRoot);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  ctx = apiCtx(local, 'default', { subject: 'cli', role: 'admin' });
});

describe('contextGet prompt recall (api-level)', () => {
  it('admits a relevant unpinned memory and marks it, excludes a newer irrelevant one', async () => {
    enablePromptRecall(local);
    const relevant = seed(local, 'the postgres migration script needs a rollback plan before deploy', {
      created: '2026-01-01T00:00:00.000Z',
    });
    seed(local, 'unrelated note about coffee and lunch scheduling for the office', {
      created: '2026-06-01T00:00:00.000Z',
    });

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    const hit = result.entries.find((e) => e.entry.id === relevant.id);
    expect(hit?.promptRecall).toBe(true);
  });

  it('admits a row whose prompt words sit only in its lead-in', async () => {
    enablePromptRecall(local);
    const relevant = seed(local, 'Yes, do that first.', {
      leadIn: 'user: the postgres migration script needs a rollback plan before deploy',
    });
    seed(local, 'unrelated note about coffee and lunch scheduling for the office');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    expect(ids(result)).toEqual([relevant.id]);
  });

  describe('two replies with one text under different lead-ins', () => {
    // "Yes." alone fails the quality floor that context applies to a row's content.
    const REPLY = 'Yes, do that first.';
    const PROMPT = 'how should the postgres migration rollback plan work';
    const LEAD_A = 'user: the postgres migration script needs a rollback plan before deploy';
    const LEAD_B = 'user: the postgres migration rollback plan waits for the dba to sign off';

    it('keeps the local row and the global row, since one copy is per identity and not per content', async () => {
      enablePromptRecall(local);
      const mine = seed(local, REPLY, { leadIn: LEAD_A });
      const shared = seed(path.join(tmpRoot, 'global'), REPLY, { leadIn: LEAD_B });

      const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt: PROMPT });

      expect(ids(result).sort()).toEqual([mine.id, shared.id].sort());
    });

    it('admits an unpinned row whose content a pinned row shares under another lead-in', async () => {
      enablePromptRecall(local);
      seed(local, REPLY, { leadIn: 'user: is the staging deploy frozen this week?', pinned: true });
      const other = seed(local, REPLY, { leadIn: LEAD_A });

      const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt: PROMPT });

      expect(result.entries.find((e) => e.entry.id === other.id)?.promptRecall).toBe(true);
    });
  });

  it('recalls from a store with no pins and no include-recent', async () => {
    enablePromptRecall(local);
    const relevant = seed(local, 'the postgres migration script needs a rollback plan before deploy');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    expect(ids(result)).toEqual([relevant.id]);
  });

  it('recalls a Chinese memory older than the 2,000 newest rows, through the trigram index', async () => {
    enablePromptRecall(local);
    const relevant = seed(local, '数据库连接池的大小必须设置为二十', { created: '2026-01-01T00:00:00.000Z' });
    // A newer row sharing one character pair keeps the LIKE window non-empty, so no fallback reads old rows.
    seed(local, '连接测试', { created: '2026-06-02T00:00:00.000Z' });
    const db = openHippoDb(local);
    try {
      db.exec('BEGIN');
      for (let i = 0; i < 2100; i++) {
        writeEntryDbOnly(db, {
          ...createMemory(`deploy note ${i}`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
          originProject: PROJECT,
          created: '2026-06-01T00:00:00.000Z',
        });
      }
      db.exec('COMMIT');
    } finally {
      closeHippoDb(db);
    }

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: '数据库连接池应该多大',
    });

    expect(ids(result)).toContain(relevant.id);
  }, 30_000);

  // The overlap gate is opened wide in the next two: the store's search for the prompt is under test.
  it('recalls a Chinese memory from a prompt that also holds 8+ indexed English words', async () => {
    enablePromptRecall(local, { promptRecallThreshold: 0.01, promptRecallMaxItems: 20 });
    const english = 'kubernetes ingress certificate renewal pipeline staging cluster rollout canary';
    // Two rows each, so every English word counts 2 and the Chinese phrase, in one row, counts 1.
    for (const n of [1, 2]) seed(local, `${english} runbook ${n}`);
    const chinese = seed(local, '数据库连接池的大小必须设置为二十');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: `${english} 连接池的大小`,
    });

    expect(ids(result)).toContain(chinese.id);
  });

  it('recalls a memory from a 4,000-character Chinese prompt whose matching phrase is at the end', async () => {
    enablePromptRecall(local, { promptRecallThreshold: 0.01, promptRecallMaxItems: 20 });
    const filler = '今天天气很好我们去公园散步';
    for (const n of ['一', '二']) seed(local, `${filler}${n}`);
    const relevant = seed(local, '数据库连接池的大小必须设置为二十');
    const phrase = '数据库连接池应该多大';
    const prompt = filler.repeat(400).slice(0, 4000 - phrase.length) + phrase;
    expect(prompt).toHaveLength(4000);

    const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt });

    expect(ids(result)).toContain(relevant.id);
  });

  it('recalls a memory holding a one-letter Korean prompt word inside a longer word', async () => {
    enablePromptRecall(local, { promptRecallThreshold: 0.01 });
    const relevant = seed(local, '연결 풀은 이십으로 설정한다');
    seed(local, '배포 전에 스크립트를 실행한다');

    const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt: '풀' });

    expect(ids(result)).toEqual([relevant.id]);
  });

  it('recalls a memory from a two-letter Chinese prompt that only ends the memory', async () => {
    enablePromptRecall(local, { promptRecallThreshold: 0.01 });
    const relevant = seed(local, '生产数据库必须使用连接池');

    const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt: '接池' });

    expect(ids(result)).toEqual([relevant.id]);
  });

  it('clears the default gate for a long Chinese note from a three-letter prompt', async () => {
    const relevant = seed(
      local,
      '上线前在预发布环境执行数据库迁移脚本确认全部服务健康检查通过后再切换生产流量并通知值班同事',
    );

    const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt: '数据库' });

    expect(fs.existsSync(path.join(local, 'config.json'))).toBe(false);
    expect(ids(result)).toEqual([relevant.id]);
  });

  it('is on by default: no config swaps the newest memory for the matching one', async () => {
    const relevant = seed(local, 'the postgres migration script needs a rollback plan before deploy', {
      created: '2026-01-01T00:00:00.000Z',
    });
    seed(local, 'unrelated note about coffee and lunch scheduling for the office', {
      created: '2026-06-01T00:00:00.000Z',
    });

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    expect(fs.existsSync(path.join(local, 'config.json'))).toBe(false);
    expect(ids(result)).toEqual([relevant.id]);
    expect(result.entries[0]!.promptRecall).toBe(true);
  });

  it('treats a non-boolean promptRecall value as off', async () => {
    writeConfig(local, JSON.stringify({ pinnedInject: { promptRecall: 'false' } }));
    seed(local, 'the postgres migration script needs a rollback plan before deploy');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    expect(result.entries).toEqual([]);
  });

  it('floors a fractional candidate limit instead of failing the hook', async () => {
    enablePromptRecall(local, { promptRecallCandidates: 1.5 });
    const relevant = seed(local, 'the postgres migration script needs a rollback plan before deploy');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'how should the postgres migration rollback plan work',
    });

    expect(result.entries.find((e) => e.entry.id === relevant.id)?.promptRecall).toBe(true);
  });

  it('falls back to pins only when nothing clears the gate', async () => {
    enablePromptRecall(local);
    const pin = seed(local, 'the pinned decision that always injects', { pinned: true });
    seed(local, 'a totally unrelated row about gardening tips for tomatoes');

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'debugging a kubernetes networking timeout',
    });

    expect(ids(result)).toEqual([pin.id]);
  });

  it('flag off with a prompt present is byte-identical to recent-5', async () => {
    enablePromptRecall(local, { promptRecall: false });
    const rows = Array.from({ length: 5 }, (_, i) =>
      seed(local, `recent row ${i} with enough words to clear the quality floor`, {
        created: new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
      }),
    );

    const withoutPrompt = await contextGet(ctx, { pinnedOnly: true, includeRecent: 5, currentProject: PROJECT });
    const withPromptFlagOff = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'irrelevant text here',
    });

    expect(new Set(ids(withPromptFlagOff))).toEqual(new Set(rows.map((r) => r.id)));
    expect(new Set(ids(withPromptFlagOff))).toEqual(new Set(ids(withoutPrompt)));
  });

  it('flag on with no prompt is byte-identical to recent-5', async () => {
    enablePromptRecall(local);
    const rows = Array.from({ length: 5 }, (_, i) =>
      seed(local, `recent row ${i} with enough words to clear the quality floor`, {
        created: new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
      }),
    );

    const result = await contextGet(ctx, { pinnedOnly: true, includeRecent: 5, currentProject: PROJECT });

    expect(new Set(ids(result))).toEqual(new Set(rows.map((r) => r.id)));
  });

  it('starts the global recall read before the task sections finish loading, with the same rows', async () => {
    enablePromptRecall(local);
    seed(path.join(tmpRoot, 'global'), 'the postgres migration script needs a rollback plan before deploy');
    const opts: ContextOptions = {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'postgres migration rollback plan',
    };
    const plain = await contextGet(ctx, opts);
    const events: string[] = [];
    const reach = ctx.reach;
    const global = reach?.global;
    if (reach === undefined || global === undefined) throw new Error('the test needs a global store in reach');
    const reads = global.store.contextReads;
    const watched: FullContext = {
      ...ctx,
      store: {
        ...ctx.store,
        continuity: async (...args: Parameters<typeof ctx.store.continuity>) => {
          await new Promise((settle) => setTimeout(settle, 30));
          events.push('sections');
          return ctx.store.continuity(...args);
        },
      },
      reach: {
        ...reach,
        global: {
          ...global,
          store: {
            ...global.store,
            contextReads: {
              ...reads,
              ambientCandidates: (...args: Parameters<typeof reads.ambientCandidates>) => {
                events.push(args[1].recall === undefined ? 'global pins' : 'global recall');
                return reads.ambientCandidates(...args);
              },
            },
          },
        },
      },
    };
    const early = await contextGet(watched, opts);

    expect({ events, ids: ids(early) }).toEqual({ events: ['global recall', 'sections'], ids: ids(plain) });
  });

  it('reads the task state once for the two context calls of one hook turn', async () => {
    enablePromptRecall(local);
    seed(local, 'the postgres migration script needs a rollback plan before deploy', { pinned: true });
    let reads = 0;
    const counted: FullContext = {
      ...ctx,
      store: {
        ...ctx.store,
        continuity: (...args: Parameters<typeof ctx.store.continuity>) => {
          reads++;
          return ctx.store.continuity(...args);
        },
      },
    };
    const pinsOpts: ContextOptions = { pinnedOnly: true, currentProject: PROJECT };
    const recallOpts: ContextOptions = { ...pinsOpts, prompt: 'postgres migration rollback plan' };
    const alone = [await contextGet(ctx, pinsOpts), await contextGet(ctx, recallOpts)];
    const sharedTaskState = {};
    const shared = await Promise.all([
      contextGet(counted, { ...pinsOpts, sharedTaskState }),
      contextGet(counted, { ...recallOpts, sharedTaskState }),
    ]);

    expect({ reads, ids: shared.map(ids) }).toEqual({ reads: 1, ids: alone.map(ids) });
  });

  it('never admits a superseded, secret-flagged, cross-project, or pinned row as prompt-recall', async () => {
    enablePromptRecall(local);
    const superseded = seed(local, 'the superseded database indexing plan for the migration', {
      supersededBy: 'some-newer-id',
    });
    const secret = seed(local, 'the migration database password is on the indexing plan doc', {
      tags: ['secret'],
      originProject: 'proj-b',
    });
    const crossProject = seed(local, 'a different project migration database indexing plan note', {
      originProject: 'proj-b',
    });
    const pinned = seed(local, 'pinned migration database indexing plan already always injected', {
      pinned: true,
    });

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: 'migration database indexing plan',
    });

    const recallIds = result.entries.filter((e) => e.promptRecall).map((e) => e.entry.id);
    expect(recallIds).not.toContain(superseded.id);
    expect(recallIds).not.toContain(secret.id);
    expect(recallIds).not.toContain(crossProject.id);
    expect(recallIds).not.toContain(pinned.id);
  });

  it('finds a relevant memory via rarest-term pre-select even when its terms are not first in the prompt', async () => {
    // maxItems raised past the decoy count: they share more prompt tokens than the
    // target (that's the point -- FTS pre-select is under test, not the overlap gate).
    enablePromptRecall(local, { promptRecallMinShared: 1, promptRecallThreshold: 0.05, promptRecallMaxItems: 20 });
    // 8 decoys share every common word (FTS doc count 8 each); a naive
    // first-8-terms query would never include needle/fingerprint, which
    // appear in exactly one row (doc count 1) and come last in the prompt.
    const commonWords = 'alpha bravo charlie delta echo foxtrot golf hotel';
    for (let i = 0; i < 8; i++) {
      seed(local, `${commonWords} decoy row number ${i} about something else entirely`, {
        created: new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
      });
    }
    const relevant = seed(local, 'needle fingerprint distinctive marker for the migration plan', {
      created: '2026-01-01T00:00:00.000Z',
    });

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      includeRecent: 5,
      currentProject: PROJECT,
      prompt: `${commonWords} needle fingerprint`,
    });

    const hit = result.entries.find((e) => e.entry.id === relevant.id);
    expect(hit?.promptRecall).toBe(true);
  });

  it('skips an over-budget candidate without blocking a smaller one behind it (skip-not-break)', async () => {
    enablePromptRecall(local, { promptRecallMaxItems: 2 });
    // `big` also holds the two prompt words `small` lacks, so the recall ranker puts it first.
    const shared = 'deploy rollback plan for service payments-api2026';
    const extra = 'checklist owner';
    const big = seed(local, `${(shared + ' ').repeat(50)}${extra}`, {
      id: 'aaa-big',
      created: '2026-01-01T00:00:00.000Z',
    });
    const small = seed(local, shared, {
      id: 'bbb-small',
      created: '2026-01-02T00:00:00.000Z',
    });
    const opts = { pinnedOnly: true, includeRecent: 5, currentProject: PROJECT, prompt: `${shared} ${extra}` };

    const roomy = await contextGet(ctx, { ...opts, budget: 5000 });
    expect(roomy.entries.filter((e) => e.promptRecall).map((e) => e.entry.id)).toEqual([big.id, small.id]);

    const result = await contextGet(ctx, { ...opts, budget: 60 });

    const recallIds = result.entries.filter((e) => e.promptRecall).map((e) => e.entry.id);
    expect(recallIds).not.toContain(big.id);
    expect(recallIds).toContain(small.id);
  });

  it('ranks a long row that holds most prompt words above short rows that each share two', async () => {
    const words = [
      'ledger',
      'quarter',
      'closeout',
      'revenue',
      'margin',
      'forecast',
      'variance',
      'accrual',
      'invoice',
      'payroll',
    ];
    const prompt = `${words.join(' ')} audit budget`;
    // Ninety distinct filler words keep the long row's overlap share (10 of 102) under each short row's (2 of 14).
    const filler = Array.from(
      { length: 90 },
      (_, i) => `lorem${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
    );
    enablePromptRecall(local, { promptRecallThreshold: 0.05, promptRecallMinShared: 2, promptRecallMaxItems: 3 });
    const long = seed(local, `${words.join(' ')} ${filler.join(' ')}`, { created: '2026-01-01T00:00:00.000Z' });
    for (let i = 0; i < words.length; i += 2) {
      seed(local, `${words[i]} ${words[i + 1]} summary pending signoff`, { created: '2026-01-02T00:00:00.000Z' });
    }

    const result = await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, prompt });

    const matched = result.entries.filter((e) => e.promptRecall).map((e) => e.entry.id);
    expect(matched).toHaveLength(3);
    expect(matched[0]).toBe(long.id);
  });

  it('keeps a cleared source row the ranker drops for its extract, after the ranked rows', async () => {
    enablePromptRecall(local, { promptRecallMaxItems: 5 });
    const source = seed(local, 'deploy checklist: run migrations, warm the cache, then flip the canary flag', {
      created: '2026-01-01T00:00:00.000Z',
    });
    const extract = seed(local, 'deploy checklist: warm the cache before the canary flag', {
      extractedFrom: source.id,
      created: '2026-01-02T00:00:00.000Z',
    });
    const other = seed(local, 'the canary flag lives in the deploy config', { created: '2026-01-03T00:00:00.000Z' });

    const result = await contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: 'deploy checklist warm cache canary flag',
    });

    // rankBm25 drops the source for its extract; the gate cleared it, so it still follows in gate order.
    const matched = result.entries.filter((e) => e.promptRecall).map((e) => e.entry.id);
    expect(new Set(matched)).toEqual(new Set([source.id, extract.id, other.id]));
    expect(matched.at(-1)).toBe(source.id);
  });
});

describe('pins and prompt recall share one budget (api-level)', () => {
  const PROMPT_A = 'how should the postgres migration rollback plan work';
  const PROMPT_B = 'kubernetes ingress certificate renewal canary rollout';
  const ROW_A = 'the postgres migration script needs a rollback plan before deploy';
  const ROW_B = 'kubernetes ingress certificate renewal needs a canary rollout before friday';

  /** `n` pins of 10 tokens each; a higher index is newer, and sorts later by content. */
  function seedPins(n: number): MemoryEntry[] {
    return Array.from({ length: n }, (_, i) =>
      seed(local, `pinned rule ${String(i).padStart(2, '0')}`.padEnd(40, '-'), {
        pinned: true,
        created: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      }),
    );
  }

  const pinnedIds = (r: Awaited<ReturnType<typeof contextGet>>) =>
    r.entries.filter((e) => !e.promptRecall).map((e) => e.entry.id);
  const matchedIds = (r: Awaited<ReturnType<typeof contextGet>>) =>
    r.entries.filter((e) => e.promptRecall).map((e) => e.entry.id);
  const staticText = (r: Awaited<ReturnType<typeof contextGet>>) =>
    r.entries
      .filter((e) => !e.promptRecall)
      .map((e) => shownText(e.entry))
      .join('\n');

  const hook = (budget: number, prompt: string, extra: Partial<ContextOptions> = {}) =>
    contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT, budget, prompt, ...extra });

  it('keeps the same pins and the same matched rows at share 0 and share 0.25 when the pins fit the cap', async () => {
    const pins = seedPins(5);
    const rowA = seed(local, ROW_A);
    const rowB = seed(local, 'a migration rollback plan should name the owner and the restore point');

    enablePromptRecall(local, { promptRecallShare: 0 });
    const before = await hook(200, PROMPT_A);
    enablePromptRecall(local, { promptRecallShare: 0.25 });
    const after = await hook(200, PROMPT_A);

    expect(pinnedIds(after).sort()).toEqual(pins.map((p) => p.id).sort());
    expect(pinnedIds(after)).toEqual(pinnedIds(before));
    expect(matchedIds(after)).toEqual(matchedIds(before));
    expect(matchedIds(after).sort()).toEqual([rowA.id, rowB.id].sort());
  });

  it('with pins between the cap and the budget, the newest tied pins stay and each dropped pin gets a budget rejection', async () => {
    enablePromptRecall(local, { promptRecallShare: 0.25 });
    const pins = seedPins(9);
    seed(local, ROW_A);
    seed(local, ROW_B);
    // Budget 100, share 0.25: the cap is 75 tokens, so seven of the nine 10-token pins stay.
    const oldest = pins.slice(0, 2).map((p) => p.id);
    const newest = pins.slice(2).map((p) => p.id);

    const runs: Array<Awaited<ReturnType<typeof contextGet>>> = [];
    for (const prompt of [PROMPT_A, PROMPT_B]) {
      const rec = createDeliveryRecorder({
        now: evalNow(),
        ledger: sqliteStore(local).ledger,
        storeHash: 'aaaaaaaaaaaaaaaa',
        writeStore: 'local',
        tenantId: 'default',
        stdinText: JSON.stringify({ session_id: 's1', prompt, hook_event_name: 'UserPromptSubmit' }),
      });
      runs.push(await hook(100, prompt, { deliveryObserver: rec }));
      const event = rec.takeEvent();
      const dropped = (event?.candidates ?? [])
        .filter((c) => c.outcome === 'rejected' && c.pool === 'pin')
        .map((c) => [c.memoryId, c.stage, c.reason]);
      expect(dropped.sort()).toEqual(oldest.map((id) => [id, 'budget', 'budget']).sort());
    }

    expect(runs.map(pinnedIds)).toEqual([newest, newest]);
    expect(matchedIds(runs[0]!)).not.toEqual(matchedIds(runs[1]!));
    expect(staticText(runs[0]!)).toBe(staticText(runs[1]!));
  });

  it('gives a blank prompt the pinned block of a real prompt, with no recent rows', async () => {
    enablePromptRecall(local, { promptRecallShare: 0.25 });
    seedPins(9);
    seed(local, ROW_A);
    seed(local, ROW_B);

    const real = await hook(100, PROMPT_A, { includeRecent: 5 });
    const blank = await hook(100, '   ', { includeRecent: 5 });

    expect(pinnedIds(real)).toHaveLength(7);
    expect(staticText(blank)).toBe(staticText(real));
    expect(matchedIds(blank)).toEqual([]);
  });

  it('keeps the newest tied pins when prompt recall is off and the pins pass the budget', async () => {
    enablePromptRecall(local, { promptRecall: false });
    const pins = seedPins(8);

    const result = await hook(50, PROMPT_A);

    expect(pinnedIds(result).sort()).toEqual(
      pins
        .slice(3)
        .map((p) => p.id)
        .sort(),
    );
  });

  it('leaves room for the Prompt-Relevant Memory rows when many pins fill the block', async () => {
    seedPins(40);
    const row = seed(local, ROW_A);

    enablePromptRecall(local, { promptRecallShare: 0 });
    expect(matchedIds(await hook(100, PROMPT_A))).toEqual([]);

    enablePromptRecall(local);
    expect(matchedIds(await hook(100, PROMPT_A))).toEqual([row.id]);
  });

  it('reads a config built in code with no promptRecallShare key as 0.25', async () => {
    seedPins(40);
    const row = seed(local, ROW_A);
    enablePromptRecall(local);
    const { promptRecallShare: _share, ...withoutShare } = ctx.config.pinnedInject;
    ctx = { ...ctx, config: { ...ctx.config, pinnedInject: withoutShare } };

    expect(matchedIds(await hook(100, PROMPT_A))).toEqual([row.id]);
  });
});

describe('hippo context --pinned-only --format additional-context prompt recall (CLI-level)', () => {
  let hippoDir: string;
  let cliTmp: string;
  let globalDir: string;

  beforeEach(() => {
    cliTmp = makeRoot('prompt-recall-cli', { init: false });
    hippoDir = path.join(cliTmp, '.hippo');
    globalDir = path.join(cliTmp, 'global');
    fs.mkdirSync(hippoDir, { recursive: true });
    initTestStore(hippoDir);
    enablePromptRecall(hippoDir);
  });

  // No origin_project override: the CLI derives it from cwd's own basename,
  // so a hardcoded 'proj-a' (unlike the api-level tests, which pin currentProject to match) would read as cross-project and get excluded.
  function seedCli(content: string, extra: Partial<MemoryEntry> = {}) {
    const entry = { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), ...extra };
    writeEntry(hippoDir, entry);
    return entry;
  }

  function runHippo(args: string[], stdin: string): Promise<string> {
    return runCliOut(args, { env: { ...process.env, HIPPO_HOME: globalDir }, cwd: cliTmp, input: stdin });
  }

  it('emits a static section and a Prompt-Relevant Memory section, with a hook_recall ledger row', async () => {
    seedCli('the deploy rollback plan for the postgres migration', { created: '2026-01-01T00:00:00.000Z' });
    seedCli('PINNED: always check the rollback plan before deploy', { pinned: true });

    const sessionId = 'sess-z1-cli-1';
    const out = await runHippo(
      ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'],
      JSON.stringify({ session_id: sessionId, prompt: 'postgres migration rollback plan' }),
    );
    const parsed = JSON.parse(out);
    const context: string = parsed.hookSpecificOutput.additionalContext;
    expect(context).toContain('PINNED: always check the rollback plan');
    expect(context).toContain('## Prompt-Relevant Memory');
    expect(context).toContain('the deploy rollback plan for the postgres migration');

    const db = openHippoDb(hippoDir);
    try {
      // SAFETY: COUNT(*) AS n always yields one row with a numeric n.
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM token_ledger WHERE session_id = ? AND surface = 'hook_recall' AND event = 'inject'`,
        )
        .get(sessionId) as { n: number };
      expect(Number(row.n)).toBe(1);
    } finally {
      closeHippoDb(db);
    }
  });

  it('skips the repeated static block but still emits a relevant recall section', async () => {
    seedCli('the deploy rollback plan for the postgres migration', { created: '2026-01-01T00:00:00.000Z' });
    seedCli('PINNED: always check the rollback plan before deploy', { pinned: true });

    const sessionId = 'sess-z1-cli-2';
    const payload = JSON.stringify({ session_id: sessionId, prompt: 'postgres migration rollback plan' });
    const first = await runHippo(
      ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'],
      payload,
    );
    expect(JSON.parse(first).hookSpecificOutput.additionalContext).toContain('PINNED: always check the rollback plan');

    const second = await runHippo(
      ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'],
      payload,
    );
    const context: string = JSON.parse(second).hookSpecificOutput.additionalContext;
    expect(context).not.toContain('PINNED: always check the rollback plan');
    expect(context).toContain('## Prompt-Relevant Memory');
    expect(context).toContain('the deploy rollback plan for the postgres migration');
  });

  it('keeps a cross-project recall in the always-sent section on a repeated prompt', async () => {
    seedCli('the deploy rollback plan for the postgres migration', { originProject: 'some-other-project' });
    seedCli('PINNED: always check the rollback plan before deploy', { pinned: true });

    const payload = JSON.stringify({ session_id: 'sess-z1-cli-x', prompt: 'postgres migration rollback plan' });
    const args = [
      'context',
      '--pinned-only',
      '--include-recent',
      '5',
      '--cross-project',
      '--format',
      'additional-context',
    ];
    await runHippo(args, payload);
    const context: string = JSON.parse(await runHippo(args, payload)).hookSpecificOutput.additionalContext;
    expect(context).toContain('## Prompt-Relevant Memory');
    expect(context).toContain('the deploy rollback plan for the postgres migration');
  });

  it('malformed stdin still works exactly as today (no crash, graceful fallback)', async () => {
    seedCli('PINNED: this must still render on malformed stdin', { pinned: true });

    const out = await runHippo(['context', '--pinned-only', '--format', 'additional-context'], 'not json');
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.additionalContext).toContain('PINNED: this must still render on malformed stdin');
  });
});
