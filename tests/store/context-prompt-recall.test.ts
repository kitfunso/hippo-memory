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
import type { EmbedderFor } from '../../src/base/ports/embedder.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { DEFAULT_EMBEDDING_MODEL } from '../../src/base/embeddings/local.js';
import { mergedText } from '../../src/base/util/same-text.js';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { modelWeightsOnDisk } from '../../src/infra/local-embedder.js';
import * as contextApi from '../../src/api/context/context.js';
import { printedTokens } from '../../src/api/context/context-render.js';
import { cutLongRow } from '../../src/domain/context/select-policy.js';
import { UNTRUSTED_ORIGIN_TAG } from '../../src/domain/trust/instruction-detect.js';
import { estimateTokens } from '../../src/base/util/token-text.js';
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

describe('the task snapshot in the prompt hook', () => {
  const shownAt = async (minutesLater: number, source: string) => {
    const snapshot = { task: 'Add retry to the upload', summary: 's', nextStep: 'n', source, sessionId: 's1' };
    await sqliteStore(local).sessions.save('default', 'snapshot', snapshot, null);
    const clock = () => new Date(Date.now() + minutesLater * 60_000);
    const later = { ...ctx, infra: { ...ctx.infra, clock } };
    return contextGet(later, { pinnedOnly: true, currentProject: PROJECT, currentSessionId: 's1' });
  };
  const taskAt = async (minutesLater: number, source: string) =>
    (await shownAt(minutesLater, source)).activeSnapshot?.task ?? null;

  it('leaves the prompts a quarter of an hour after its compaction, unless it was saved by hand', async () => {
    expect(await taskAt(5, 'pre-compact')).toBe('Add retry to the upload');
    expect(await taskAt(20, 'pre-compact')).toBeNull();
    expect(await taskAt(20, 'cli')).toBe('Add retry to the upload');
  });

  it('keeps a handoff written by hand when that task leaves, until it is finished', async () => {
    const at20 = async (save: { evidence?: { derivedFrom: 'transcript' }; outcome?: 'success' }) => {
      const handoff = { version: 1 as const, sessionId: 's1', summary: 'ask the dba', ...save };
      await sqliteStore(local).sessions.save('default', 'handoff', { handoff }, null);
      return (await shownAt(20, 'pre-compact')).sessionHandoff?.summary;
    };
    expect(await at20({})).toBe('ask the dba');
    expect(await at20({ evidence: { derivedFrom: 'transcript' } })).toBeUndefined();
    expect(await at20({ outcome: 'success' })).toBeUndefined();
  });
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

  it('finds a user-global note though other projects fill the window of the global store', async () => {
    enablePromptRecall(local, { promptRecallCandidates: 5, promptRecallThreshold: 0.01 });
    const globalRoot = path.join(tmpRoot, 'global');
    for (let i = 0; i < 8; i++) {
      seed(globalRoot, `deploy rollback runner case ${i}`, { originProject: 'proj-b' });
    }
    const mine = seed(
      globalRoot,
      'when a deploy fails on Friday call the rollback runner by hand from the bastion host',
      {
        originProject: '',
      },
    );
    const asked = { pinnedOnly: true, currentProject: PROJECT, prompt: 'deploy rollback runner' };
    expect(ids(await contextGet(ctx, asked))).toEqual([mine.id]);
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

  it('cuts a framed note full of » inside its frame and keeps the printed block in budget', async () => {
    const rule = 'LAST RULE: run the rollback on a copy first.';
    const long = `postgres migration rollback plan. ${'the owner wrote » and » again. '.repeat(150)}${rule}`;
    seedCli(long, { tags: [UNTRUSTED_ORIGIN_TAG] });
    const payload = JSON.stringify({ session_id: 'sess-cut', prompt: 'postgres migration rollback plan' });

    const out = await runHippo(
      ['context', '--pinned-only', '--budget', '600', '--format', 'additional-context'],
      payload,
    );

    const context: string = JSON.parse(out).hookSpecificOutput.additionalContext;
    expect(context).toMatch(/\[untrusted: [^\]]+\] «\[start cut\] /);
    expect(context).toContain(`${rule}`);
    expect(context.slice(context.indexOf(rule))).toContain('»');
    expect(printedTokens(context)).toBeLessThanOrEqual(600);
  });

  it('malformed stdin still works exactly as today (no crash, graceful fallback)', async () => {
    seedCli('PINNED: this must still render on malformed stdin', { pinned: true });

    const out = await runHippo(['context', '--pinned-only', '--format', 'additional-context'], 'not json');
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.additionalContext).toContain('PINNED: this must still render on malformed stdin');
  });
});

describe('prompt recall by meaning', () => {
  const PROMPT = 'how should the postgres migration rollback plan work';
  const WORDS = 'the postgres migration script needs a rollback plan before deploy';
  const NEAR = 'Always take a database snapshot before altering tables in production';
  const API_ID = 'openai:text-embedding-3-large';
  const QUERY = [1, 0, 0];
  const at = (cosine: number): number[] => [cosine, Math.sqrt(1 - cosine * cosine), 0];

  let embedded: string[];
  let onDisk: boolean;

  // The prompt always embeds to QUERY, so a row's stored vector sets its cosine.
  const embedderFor: EmbedderFor = (embeddings) => {
    const kind = embeddings.provider ?? 'local';
    if (kind !== 'local' && kind !== 'openai') return resolveEmbeddingProvider(embeddings);
    const id = kind === 'local' ? DEFAULT_EMBEDDING_MODEL : API_ID;
    return {
      kind,
      id,
      model: id,
      isAvailable: () => true,
      weightsOnDisk: () => onDisk,
      embed: (texts) => {
        embedded.push(kind);
        return Promise.resolve(texts.map(() => QUERY));
      },
    };
  };

  const useStandIn = () => {
    ctx = { ...ctx, infra: { ...ctx.infra, embedderFor } };
  };

  beforeEach(() => {
    embedded = [];
    onDisk = true;
    enablePromptRecall(local);
    useStandIn();
  });

  const globalRoot = () => path.join(tmpRoot, 'global');

  async function vectorize(root: string, entry: MemoryEntry, cosine: number, id = DEFAULT_EMBEDDING_MODEL) {
    await sqliteStore(root).vectorWrites.writeVectors({
      tenantId: entry.tenantId,
      model: embeddingIndexIdentity(id),
      replaceIndex: false,
      rows: [{ memoryId: entry.id, vector: at(cosine) }],
    });
  }

  async function near(root: string, content: string, cosine: number, extra: Partial<MemoryEntry> = {}) {
    const entry = seed(root, content, extra);
    await vectorize(root, entry, cosine);
    return entry;
  }

  const recall = (extra: Partial<ContextOptions> = {}) =>
    contextGet(ctx, {
      pinnedOnly: true,
      currentProject: PROJECT,
      prompt: PROMPT,
      loadModelBy: Date.now() + 60_000,
      ...extra,
    });
  const sent = async (extra: Partial<ContextOptions> = {}) => ids(await recall(extra));

  it.each(['local', 'global'])('sends a related %s note that shares no word with the prompt', async (side) => {
    const row = await near(side === 'local' ? local : globalRoot(), NEAR, 0.6);

    expect(await sent()).toEqual([row.id]);
    expect(embedded).toEqual(['local']);
  });

  it('leaves out an unrelated note that passes the word gate on two words', async () => {
    enablePromptRecall(local, { promptRecallMinShared: 2 });
    await near(local, 'the migration of the office printer has a lunch plan', 0.1);

    expect(await sent()).toEqual([]);
  });

  it('with no stored vector prints the same entries as the word gate alone, and loads no model', async () => {
    seed(local, WORDS);
    seed(local, 'a rollback plan for the postgres migration is in the wiki');
    seed(globalRoot(), 'postgres rollback drills run every quarter');
    seed(local, 'pinned rule that always prints', { pinned: true });

    const withStep = await recall();
    const without = await recall({ loadModelBy: undefined });

    expect(JSON.stringify(withStep.entries)).toBe(JSON.stringify(without.entries));
    expect(embedded).toEqual([]);
  });

  it.each(['local', 'global'])('never hands the prompt to the API provider of the %s store', async (side) => {
    const root = side === 'local' ? local : globalRoot();
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embeddings: { provider: 'openai' } }));
    ctx = apiCtx(local, 'default', { subject: 'cli', role: 'admin' });
    useStandIn();
    await vectorize(root, seed(root, NEAR), 0.9, API_ID);
    await near(side === 'local' ? globalRoot() : local, WORDS, 0.9);

    await recall();

    expect(embedded).toEqual(['local']);
  });

  it('loads no model when its files are not on disk', async () => {
    await near(local, NEAR, 0.9);
    onDisk = false;

    expect(await sent()).toEqual([]);
    expect(embedded).toEqual([]);
  });

  it('counts a model cache that lacks its config or tokenizer as not on disk', () => {
    const model = path.join(tmpRoot, 'cache', ...DEFAULT_EMBEDDING_MODEL.split('/'));
    fs.mkdirSync(path.join(model, 'onnx'), { recursive: true });
    vi.stubEnv('HIPPO_MODEL_CACHE', path.join(tmpRoot, 'cache'));
    fs.writeFileSync(path.join(model, 'onnx', 'model.onnx'), 'weights');
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
      expect(modelWeightsOnDisk(DEFAULT_EMBEDDING_MODEL)).toBe(false);
      fs.writeFileSync(path.join(model, file), '{}');
    }
    expect(modelWeightsOnDisk(DEFAULT_EMBEDDING_MODEL)).toBe(true);
  });

  it.each([
    ['past', () => Date.now() - 1],
    ['absent', () => undefined],
  ])('loads no model when the load time is %s', async (_name, loadModelBy) => {
    await near(local, NEAR, 0.9);

    expect(await sent({ loadModelBy: loadModelBy() })).toEqual([]);
    expect(embedded).toEqual([]);
  });

  it('never sends a nearest row that admission or the quality floor refuses', async () => {
    enablePromptRecall(local, { excludeTags: ['noisy'] });
    const refused = [
      await near(local, `${NEAR} for another tenant`, 1, { tenantId: 'other' }),
      await near(local, `${NEAR} in a private channel`, 1, { scope: 'slack:private:C1' }),
      await near(local, `${NEAR} in another project`, 1, { originProject: 'proj-b' }),
      await near(local, `${NEAR} with a flagged tag`, 1, { tags: ['secret'], originProject: '' }),
      await near(local, `${NEAR} but superseded`, 1, { supersededBy: 'some-newer-id' }),
      await near(local, `${NEAR} and excluded`, 1, { tags: ['noisy'] }),
      await near(local, 'ok then', 1),
    ];
    const good = await near(local, NEAR, 0.6);

    expect(refused).toHaveLength(7);
    expect(await sent()).toEqual([good.id]);
  });

  it('keeps a good row in reach behind 60 nearer pins and 60 nearer rows of another project', async () => {
    for (let i = 0; i < 60; i++) {
      await near(local, `pinned standing rule number ${i} for the team`, 0.99, { pinned: true });
      await near(local, `another project keeps its own note number ${i}`, 0.98, { originProject: 'proj-b' });
    }
    const good = await near(local, NEAR, 0.6);

    expect(await sent({ budget: 4000 })).toContain(good.id);
  });

  it('scores a word-gated row with no vector 0.40, between a nearer row and a farther one', async () => {
    const bare = seed(local, WORDS);
    const close = await near(local, NEAR, 0.5);
    await near(local, 'postgres migration rollback drills are on the calendar', 0.25);

    const result = await recall();

    expect(result.entries.map((e) => [e.entry.id, e.score])).toEqual([
      [close.id, expect.closeTo(0.5)],
      [bare.id, 0.4],
    ]);
  });

  it('sends one row for an id both stores hold, with the local row and its score', async () => {
    const row = await near(local, NEAR, 0.6);
    writeEntry(globalRoot(), row);
    await vectorize(globalRoot(), row, 0.9);

    const result = await recall();

    expect(result.entries.map((e) => [e.entry.id, e.isGlobal, e.score])).toEqual([
      [row.id, false, expect.closeTo(0.6)],
    ]);
  });

  it('never gives a local row with no vector the score of its global copy', async () => {
    const row = seed(local, WORDS);
    writeEntry(globalRoot(), row);
    await vectorize(globalRoot(), row, 0.9);

    const result = await recall();

    expect(result.entries.map((e) => [e.entry.id, e.isGlobal, e.score])).toEqual([[row.id, false, 0.4]]);
  });

  it('keeps the word gate when the project turns embeddings off and the global store has vectors', async () => {
    const pinnedInject = { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 };
    writeConfig(local, JSON.stringify({ pinnedInject, embeddings: { enabled: false } }));
    const word = seed(local, WORDS);
    await near(globalRoot(), NEAR, 0.9);

    expect(await sent()).toEqual([word.id]);
    expect(embedded).toEqual([]);
  });

  it('sends the 5 nearest rows of 9 by default', async () => {
    const rows = [];
    for (let i = 0; i < 9; i++) rows.push(await near(local, `${NEAR}, team ${'abcdefghi'[i]} only`, 0.9 - i / 100));

    expect(await sent({ budget: 9000 })).toEqual(rows.slice(0, 5).map((r) => r.id));
  });

  it('logs the score the selection used', async () => {
    const kept = await near(local, WORDS, 0.6);
    const dropped = await near(local, NEAR, 0.2);
    const rec = createDeliveryRecorder({
      now: evalNow(),
      ledger: sqliteStore(local).ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({ session_id: 's1', prompt: PROMPT, hook_event_name: 'UserPromptSubmit' }),
    });

    await recall({ deliveryObserver: rec });

    const logged = new Map((rec.takeEvent()?.candidates ?? []).map((c) => [c.memoryId, c]));
    expect(logged.get(kept.id)?.score).toBeCloseTo(0.7);
    expect(logged.get(dropped.id)?.score).toBeCloseTo(0.2);
    expect(logged.get(dropped.id)?.reason).toBe('gate-below-threshold');
  });

  it('sends an old rule together with its later change', async () => {
    const old = await near(local, 'postgres migration rollback plan: run the down script by hand', 0.5);
    const change = await near(local, 'Since March the deploy tool reverses schema changes itself', 0.7);

    expect((await sent()).sort()).toEqual([old.id, change.id].sort());
  });

  it.each([
    ['global', { hasGlobal: false, hasLocal: true }],
    ['local', { hasGlobal: true, hasLocal: false }],
  ])('sends the related note with no %s store', async (missing, has) => {
    const row = await near(missing === 'local' ? globalRoot() : local, NEAR, 0.9);
    const reach = ctx.reach!;
    ctx = { ...ctx, reach: { ...reach, hasLocal: has.hasLocal, global: has.hasGlobal ? reach.global : undefined } };

    expect(await sent()).toEqual([row.id]);
  });

  it('sends a source note when the merged row that holds it ranks higher but does not fit', async () => {
    const source = await near(local, NEAR, 0.6);
    const filler = 'the release calendar lists every freeze window and owner '.repeat(20);
    await near(local, mergedText('Merged notes:', [NEAR, filler]), 0.9, { source: 'consolidation' });

    expect(await sent({ budget: 80 })).toEqual([source.id]);
  });

  describe('a note too long for the room left', () => {
    const RULE = 'LAST RULE: run the rollback on a copy first.';
    // About 1,000 tokens: more than a default block leaves to recall after its pins.
    const long = (head: string) =>
      `${head}. ${'the release calendar lists every freeze window and owner. '.repeat(70)}${RULE}`;

    const recorder = () =>
      createDeliveryRecorder({
        now: evalNow(),
        ledger: sqliteStore(local).ledger,
        storeHash: 'aaaaaaaaaaaaaaaa',
        writeStore: 'local',
        tenantId: 'default',
        stdinText: JSON.stringify({ session_id: 's1', prompt: PROMPT, hook_event_name: 'UserPromptSubmit' }),
      });

    it('sends the end of the first long note at its rank and keeps every other row', async () => {
      // 28 pins of 40 tokens fill the pin share of the default 1,500, which leaves 380.
      const pins = Array.from({ length: 28 }, (_, i) =>
        seed(local, `pinned standing rule ${i} `.padEnd(160, 'x'), { pinned: true }),
      );
      const note = await near(local, long('postgres migration rollback'), 0.9);
      const short = await near(local, NEAR, 0.5);
      const rec = recorder();

      const result = await recall({ deliveryObserver: rec });

      expect(ids(result).slice(0, 2)).toEqual([note.id, short.id]);
      expect(ids(result).slice(2).sort()).toEqual(pins.map((p) => p.id).sort());
      const cut = result.entries[0]!;
      expect(cut.entry.content.startsWith('[start cut] ')).toBe(true);
      expect(note.content.endsWith(cut.entry.content.slice('[start cut] '.length))).toBe(true);
      expect(cut.entry.content.endsWith(RULE)).toBe(true);
      expect(cut.tokens).toBe(estimateTokens(cut.entry.content));
      expect(result.tokens).toBeLessThanOrEqual(1500);
      expect(result.tokens).toBeGreaterThan(1495);
      const logged = (rec.takeEvent()?.candidates ?? []).filter((c) => c.memoryId === note.id);
      expect(logged.map((c) => [c.outcome, c.reason, c.tokens])).toEqual([['emitted', null, cut.tokens]]);
    });

    it('leaves out a second long note and logs it as over budget', async () => {
      const first = await near(local, long('postgres migration rollback'), 0.9);
      const second = await near(local, long('postgres schema change'), 0.6);
      const rec = recorder();

      expect(await sent({ budget: 500, deliveryObserver: rec })).toEqual([first.id]);
      const logged = (rec.takeEvent()?.candidates ?? []).find((c) => c.memoryId === second.id);
      expect(logged?.reason).toBe('budget');
    });

    it('leaves a long note out under 200 tokens of room', async () => {
      const note = await near(local, long('postgres migration rollback'), 0.9);

      expect(await sent({ budget: 199 })).toEqual([]);
      expect(await sent({ budget: 200 })).toEqual([note.id]);
    });

    it.each([
      ['a merged row', long('postgres migration rollback'), 'consolidation'],
      [
        'a shared copy of a bundle',
        mergedText('[Consolidated from 2 related memories, newest first]', [long('postgres'), 'x']),
        'shared:x',
      ],
    ])('cuts the next long note, never %s', async (_name, content, source) => {
      await near(local, content, 0.9, { source });
      const next = await near(local, long('postgres schema change'), 0.6);

      expect(await sent({ budget: 500 })).toEqual([next.id]);
    });

    it.each([
      ['a sent merged row', 'Merged notes:', 'consolidation'],
      ['a sent shared bundle', '[Consolidated from 2 related memories, newest first]', 'shared:x'],
    ])('does not cut in a note that %s holds', async (_name, header, source) => {
      const text = long('postgres migration rollback');
      await near(local, text, 0.6);
      const merged = await near(local, mergedText(header, [text, 'x']), 0.9, { source });
      const next = await near(local, long('postgres schema change'), 0.5);

      expect(await sent({ budget: 1400 })).toEqual([merged.id, next.id]);
    });

    it('puts the cut note between the short notes ranked above and below it', async () => {
      const first = await near(
        local,
        'Roll back the schema inside one transaction so a failure leaves no half state',
        0.95,
      );
      const cut = await near(local, long('postgres migration rollback'), 0.7);
      const last = await near(local, NEAR, 0.5);

      expect(await sent({ budget: 700 })).toEqual([first.id, cut.id, last.id]);
    });

    it('cuts nothing when the entry limit is already full', async () => {
      const pin = seed(local, 'pinned rule that always prints', { pinned: true });
      await near(local, long('postgres migration rollback'), 0.9);
      const short = await near(local, NEAR, 0.5);

      expect(await sent({ limit: 2, budget: 500 })).toEqual([short.id, pin.id]);
    });
  });

  it('keeps the pins and the word-gated rows when the provider name is unknown', async () => {
    const pin = seed(local, 'pinned rule that always prints', { pinned: true });
    const row = seed(local, WORDS);
    writeConfig(local, JSON.stringify({ pinnedInject: { promptRecall: true }, embeddings: { provider: 'nope' } }));

    expect((await sent()).sort()).toEqual([pin.id, row.id].sort());
  });

  it('gives only the CLI prompt hook a time to load the model by', async () => {
    const env = { ...process.env, HIPPO_HOME: globalRoot() };
    const cwd = path.dirname(local);
    const spy = vi.spyOn(contextApi, 'contextGet');
    const lastOpts = () => spy.mock.calls.at(-1)?.[1];
    const stdin = JSON.stringify({ session_id: 'sess-meaning', prompt: PROMPT });

    await runCliOut(['context', '--pinned-only', '--format', 'additional-context'], { env, cwd, input: stdin });
    expect(lastOpts()?.loadModelBy).toBe(performance.timeOrigin + 1000);

    await runCliOut(['context'], { env, cwd, input: '' });
    expect(lastOpts()?.pinnedOnly).toBe(false);
    expect(lastOpts()?.loadModelBy).toBeUndefined();
    spy.mockRestore();
  });
});

describe('cutLongRow', () => {
  const row = (content: string, extra: Partial<MemoryEntry> = {}) => ({
    entry: { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), ...extra },
    score: 1,
    tokens: estimateTokens(content),
  });
  const price = (r: ReturnType<typeof row>) => estimateTokens(shownText(r.entry));

  it('needs 200 tokens of room and costs 650 at most', () => {
    const rows = [row('a'.repeat(4000))];

    expect(cutLongRow(rows, [], 199, price)).toBeUndefined();
    expect(cutLongRow(rows, [], 200, price)?.tokens).toBe(200);
    expect(cutLongRow(rows, [], 1000, price)?.tokens).toBe(650);
  });

  it('keeps the end of the lead-in and content, and leaves the given row as it was', () => {
    const rows = [row('the content ends here', { leadIn: 'b'.repeat(4000) })];

    const cut = cutLongRow(rows, [], 200, price);

    expect(cut?.entry.content.endsWith('b\nthe content ends here')).toBe(true);
    expect(cut?.entry.leadIn).toBeUndefined();
    expect(rows[0]?.entry.content).toBe('the content ends here');
  });

  it.each([200, 201, 202, 203])('never starts inside a surrogate pair, at %i tokens of room', (room) => {
    for (const content of ['😀'.repeat(1000), `${'😀'.repeat(1000)}a`]) {
      const cut = cutLongRow([row(content)], [], room, price);

      expect(cut?.entry.content.codePointAt('[start cut] '.length)).toBe('😀'.codePointAt(0));
    }
  });
});
