// Z1: recall against the prompt, gated (docs/plans/2026-09-26-z1-prompt-recall.md).
// Real SQLite stores in tmp dirs, no mocks.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { type HippoConfig } from '../../src/base/config/config.js';
import { loadConfig } from '../../src/host/config-file.js';
import { contextGet, type ContextOptions } from '../../src/api/index.js';
import { createDeliveryRecorder } from '../../src/api/delivery/delivery-recorder.js';
import { shownText } from '../../src/base/memory/lead-in.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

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
