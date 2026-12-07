import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  addOlderPromptRows,
  benchStores,
  fakeBenchRepo,
  type FakeBuild,
  type OlderRow,
  type ServePlan,
} from '../_helpers/fake-hook-bench.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const RUN_MS = 120_000;
const RECALL_BUDGET_MS = 2000;
const TIMING_BUDGET = { HIPPO_PROMPT_RECALL_MS: String(RECALL_BUDGET_MS) };
const LATE_MS = RECALL_BUDGET_MS + 100;

const FAKE_PROMPTS = {
  first: 'first',
  steady: ['steady 0', 'steady 1'],
  fresh: Array.from({ length: 10 }, (_, i) => `fresh ${i}`),
  recallOff: ['recall off 0', 'recall off 1'],
};
type FakePrompts = typeof FAKE_PROMPTS;

const RECALL_TURNS = [
  'first:0',
  ...FAKE_PROMPTS.steady.map((_, i) => `steady:${i}`),
  ...FAKE_PROMPTS.fresh.map((_, i) => `fresh:${i}`),
];
const TURNS_FROM_STEADY_1 = FAKE_PROMPTS.steady.length - 1 + FAKE_PROMPTS.fresh.length;

const PINS_WITH_RECALL_TEXT = [
  ['the recall title inline', 'see ## Prompt-Relevant Memory here'],
  ['the full recall header line after a newline', 'see\n## Prompt-Relevant Memory (1 entries, 14 tokens)'],
  [
    'the full recall header line with an item line after it',
    'see\n## Prompt-Relevant Memory (1 entries, 14 tokens)\n- **[observed] more',
  ],
  [
    'the whole recall layout, blank lines and an item line included',
    'see\n\n## Prompt-Relevant Memory (1 entries, 14 tokens)\n\n- **[observed] more',
  ],
];

const PARITY_UNBOOKED =
  'parity failed: 1 answered turn(s) have no delivery ledger row after 5 s, ' +
  'so the ledger cannot tell which turns got a recall block';
const UNBOOKED_PARITY: readonly (readonly [string, ServePlan])[] = [
  ['a turn with no row', { noRow: [2] }],
  ['an earlier turn with no row', { noRow: [1] }],
];
const REPEATED_IN_SESSION: readonly (readonly [string, FakePrompts, string])[] = [
  [
    'steady',
    { ...FAKE_PROMPTS, steady: ['steady 0', 'steady 0'] },
    'prompt steady:1 repeats an earlier prompt in session bench-steady',
  ],
  [
    'recall-off',
    { ...FAKE_PROMPTS, recallOff: ['recall off 0', 'recall off 0'] },
    'prompt recall-off:1 repeats an earlier prompt in session bench-recall-off',
  ],
];
const REPEAT_CONTRACT = 'each turn in a session needs its own prompt so the ledger match is exact';
const BROKEN_LEDGERS: readonly (readonly [string, ServePlan, FakePrompts, string])[] = [
  ['a row no turn sent', { twice: [3] }, FAKE_PROMPTS, 'session bench-fresh-0 has prompt-submit rows no turn sent (1)'],
  ['one session in both stores', { globalRows: [2] }, FAKE_PROMPTS, 'session bench-steady has rows in both stores'],
];

const OLDER_ROWS: readonly OlderRow[] = [
  { store: 'project', session: 'bench-steady', prompt: 'steady 0' },
  { store: 'global', session: 'an earlier session', prompt: 'an earlier prompt' },
];
const LAST_PARITY_TURN = FAKE_PROMPTS.steady.length + FAKE_PROMPTS.fresh.length;
const LAST_TIMED_TURN = LAST_PARITY_TURN + FAKE_PROMPTS.recallOff.length;

const MEMORY_QUOTING_THE_RECALL_HEADER =
  'the http server tests once printed\n## Prompt-Relevant Memory (1 entries, 14 tokens)\nbefore the push';

interface Recorded {
  readonly ledger: Record<string, Record<string, unknown[][]>>;
  readonly turns: readonly { readonly phase: string; readonly recalled: boolean }[];
}

interface Verdict {
  readonly parity?: boolean;
  readonly recalledTurns?: readonly string[];
  readonly failedTurns: number;
  readonly recallMissing?: number | null;
  readonly recallFailed?: number;
  readonly ledgerLost?: number | null;
  readonly recallLate?: number;
  readonly recallBudgetMs?: number;
  readonly recallOff?: unknown;
  readonly void: boolean;
}

type BenchRun = ReturnType<typeof spawnSync> & { readonly stdout: string; readonly stderr: string };

interface FakeBench {
  readonly repo: string;
  readonly bench: string;
  readonly stores: string;
}

function fakeBench(root: string, plan: ServePlan, dist?: FakeBuild['dist']): FakeBench {
  const repo = fakeBenchRepo(root, 'build', { working: true, plan, dist });
  const bench = join(repo, 'benchmarks', 'speed', 'http-prompt-hook.mjs');
  copyFileSync(BENCH, bench);
  return { repo, bench, stores: benchStores(root) };
}

function promptsFile(root: string, prompts: FakePrompts = FAKE_PROMPTS, name = 'prompts.json'): string {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify({ prompts }));
  return file;
}

function runFake(fake: FakeBench, env: Readonly<Record<string, string>>, args: readonly string[]): BenchRun {
  return spawnSync(process.execPath, [fake.bench, fake.stores, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
}

function fakeBuildBench(
  root: string,
  plan: ServePlan,
  env: Readonly<Record<string, string>>,
  args: (prompts: string) => readonly string[],
): BenchRun {
  return runFake(fakeBench(root, plan), env, args(promptsFile(root)));
}

function fakeParity(root: string, plan: ServePlan, prompts: FakePrompts = FAKE_PROMPTS): BenchRun {
  return runFake(fakeBench(root, plan), TIMING_BUDGET, [
    '2',
    '--step',
    'parity',
    '--prompts',
    promptsFile(root, prompts),
  ]);
}

function cliTextOf(stderr: string): string {
  const from = stderr.indexOf('--- CLI hook path\n');
  const to = stderr.indexOf('\n--- route\n');
  if (from < 0 || to < from) throw new Error(`no CLI text in: ${stderr}`);
  return stderr.slice(from + '--- CLI hook path\n'.length, to);
}

function parityFileOf(root: string, fake: FakeBench, prompts: string): string {
  const ran = runFake(fake, TIMING_BUDGET, ['2', '--step', 'parity', '--prompts', prompts]);
  if (ran.status !== 0) throw new Error(`parity step exited ${ran.status}: ${ran.stderr}`);
  const file = join(root, 'parity.json');
  writeFileSync(file, ran.stdout);
  return file;
}

function timedRun(
  root: string,
  plan: ServePlan,
  prompts: FakePrompts = FAKE_PROMPTS,
  env: Readonly<Record<string, string>> = TIMING_BUDGET,
): BenchRun {
  const fake = fakeBench(root, {});
  const file = promptsFile(root, prompts);
  const parity = parityFileOf(root, fake, file);
  writeFileSync(join(fake.repo, 'serve-plan.json'), JSON.stringify(plan));
  return runFake(fake, env, ['2', '--step', 'time', '--parity', parity, '--prompts', file]);
}

function fakeTiming(
  root: string,
  plan: ServePlan,
  prompts: FakePrompts = FAKE_PROMPTS,
  env: Readonly<Record<string, string>> = TIMING_BUDGET,
): Verdict {
  const ran = timedRun(root, plan, prompts, env);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
}

type RecallVerdict = Pick<
  Verdict,
  'parity' | 'recalledTurns' | 'failedTurns' | 'recallMissing' | 'recallFailed' | 'ledgerLost'
>;

function recallVerdictOn(root: string, older: readonly OlderRow[]): RecallVerdict {
  mkdirSync(root);
  const fake = fakeBench(root, {});
  addOlderPromptRows(fake.stores, older);
  const ran = runFake(fake, TIMING_BUDGET, ['2', '--prompts', promptsFile(root)]);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  const verdict: Verdict = JSON.parse(ran.stdout);
  const { parity, recalledTurns, failedTurns, recallMissing, recallFailed, ledgerLost } = verdict;
  return { parity, recalledTurns, failedTurns, recallMissing, recallFailed, ledgerLost };
}

function fakeBoth(root: string, plan: ServePlan, env: Readonly<Record<string, string>>): Verdict {
  const ran = fakeBuildBench(root, plan, env, (file) => ['2', '--prompts', file]);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
}

function fakeRuns(root: string): string[] {
  const file = join(root, 'build', 'runs.log');
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? [] : text.split('\n');
}

interface RecordedRun {
  readonly record: Recorded;
  readonly verdict: Verdict;
}

function recordedRun(stores: string, file: string): RecordedRun {
  const ran = spawnSync(process.execPath, [BENCH, stores, '1', '--record', file], {
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return { record: JSON.parse(readFileSync(file, 'utf8')), verdict: JSON.parse(ran.stdout) };
}

describe('http-prompt-hook bench', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-bench', { init: false });
  });
  afterEach(() => {
    removeDir(root);
  });

  it(
    'checks parity, finds the recall block the real build renders, then records the delivery events of each turn, the same on two runs of one build',
    { timeout: RUN_MS * 2 },
    () => {
      const stores = benchStores(root);
      const first = recordedRun(stores, join(root, 'first.json'));
      const second = recordedRun(stores, join(root, 'second.json'));
      expect(first.verdict).toMatchObject({ parity: true, failedTurns: 0, recallMissing: 0 });
      expect(first.verdict.recalledTurns).toContain('first:0');
      const events = Object.values(first.record.ledger).flatMap((db) => db['delivery_events'] ?? []);
      expect(events.length).toBeGreaterThan(0);
      expect(second.record.ledger).toEqual(first.record.ledger);
      const recalledBy = (phase: string) => first.record.turns.filter((t) => t.phase === phase).map((t) => t.recalled);
      expect(recalledBy('first')).toEqual([true]);
      expect(recalledBy('recall-off')).toEqual([false]);
    },
  );

  it(
    'counts a recall turn of the real build whose recalled memory quotes the recall header on its own line',
    { timeout: RUN_MS },
    () => {
      const stores = benchStores(root, [MEMORY_QUOTING_THE_RECALL_HEADER]);
      const ran = spawnSync(process.execPath, [BENCH, stores, '1', '--step', 'parity'], {
        encoding: 'utf8',
        timeout: RUN_MS,
        windowsHide: true,
      });
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout).recalledTurns).toContain('first:0');
    },
  );

  it('fails the parity step on a slow setup whose first reply is missing its recall block', { timeout: RUN_MS }, () => {
    const ran = fakeParity(root, { slow: [0], slowMs: 400, pinsAlone: [0] });
    expect(ran.stderr).toContain('parity failed');
    expect(ran.status).toBe(1);
  });

  it(
    'passes the parity step on a first recall slower than the timing budget, since the step lifts the recall deadline',
    { timeout: RUN_MS },
    () => {
      const ran = fakeParity(root, { late: [0], lateMs: LATE_MS });
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout)).toEqual({
        parity: true,
        contextChars: expect.any(Number),
        cliHookMs: expect.any(Number),
        workload: expect.any(String),
        recalledTurns: RECALL_TURNS,
      });
      expect(fakeRuns(root)).toEqual(['context', 'context', 'serve']);
    },
  );

  it.each(PINS_WITH_RECALL_TEXT)(
    'fails the parity step when a pin holds %s, since the installed hook cuts its recall part there',
    { timeout: RUN_MS },
    (_, pinText) => {
      const ran = fakeParity(root, { pinText });
      expect(ran.stderr).toContain('parity failed (status 200)');
      expect(ran.status).toBe(1);
    },
  );

  it(
    'compares the route with the text the installed hook sends when a pin quotes the recall title inline',
    { timeout: RUN_MS },
    () => {
      const ran = fakeParity(root, { pinText: 'see ## Prompt-Relevant Memory here' });
      const pin = '## Project Memory (1 entries, 12 tokens)\n\n- **[observed] see ## Prompt-Relevant Memory here**';
      const recall =
        '## Prompt-Relevant Memory (1 entries, 14 tokens)\n\n' +
        '- **[observed] run the tests for the http server with npm test before you push**';
      const fromFirstTitle = `## Prompt-Relevant Memory here**\n\n${recall}`;
      expect(cliTextOf(ran.stderr)).toBe(`${pin}\n\n${fromFirstTitle}`);
      expect(ran.status).toBe(1);
    },
  );

  it('counts a recall turn whose recalled memory quotes the recall header on its own line', { timeout: RUN_MS }, () => {
    const ran = fakeParity(root, { quotedRecall: [1] });
    expect(ran.status, ran.stderr).toBe(0);
    expect(JSON.parse(ran.stdout)).toMatchObject({ parity: true, recalledTurns: RECALL_TURNS });
  });

  it.each(BROKEN_LEDGERS)(
    'stops the parity step on a delivery ledger with %s',
    { timeout: RUN_MS },
    (_, plan, prompts, problem) => {
      const ran = fakeParity(root, plan, prompts);
      expect(ran.stderr).toContain(`delivery ledger: ${problem}`);
      expect(ran.status).toBe(1);
    },
  );

  it.each(UNBOOKED_PARITY)('fails the parity step on a delivery ledger with %s', { timeout: RUN_MS }, (_, plan) => {
    const ran = fakeParity(root, plan);
    expect(ran.stderr).toContain(PARITY_UNBOOKED);
    expect(ran.status).toBe(1);
  });

  it('voids the time step on a turn with no delivery ledger row', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, { noRow: [2] });
    expect(verdict).toMatchObject({ failedTurns: 0, ledgerLost: 1, recallMissing: 0, void: true });
  });

  it('keeps the row pointer on an unbooked turn so a later turn still matches', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, { noRow: [1], pinsAlone: [2] });
    expect(verdict).toMatchObject({ failedTurns: 0, ledgerLost: 1, recallMissing: 1, void: true });
  });

  it('removes its store copies when making the hook key fails', { timeout: RUN_MS }, () => {
    const temp = join(root, 'temp');
    mkdirSync(temp);
    const failingKey =
      "export const authCreateHookKey = async () => { throw new Error('fake key store is locked'); };\n";
    const fake = fakeBench(root, {}, { 'api/auth/hook-key.js': failingKey });
    const env = { ...TIMING_BUDGET, TEMP: temp, TMP: temp, TMPDIR: temp };
    const ran = runFake(fake, env, ['2', '--step', 'parity', '--prompts', promptsFile(root)]);
    expect(ran.stderr).toContain('fake key store is locked');
    expect(ran.status).toBe(1);
    expect(readdirSync(temp)).toEqual([]);
  });

  it(
    'rejects the parity baseline when the parity server logged a recall failure on a turn it answered',
    { timeout: RUN_MS },
    () => {
      const ran = fakeParity(root, { recallFails: [3] });
      expect(ran.stderr).toContain('parity failed: the server logged "prompt recall failed"');
      expect(ran.status).toBe(1);
    },
  );

  it('stops the parity step on a CLI failure before it starts any server', { timeout: RUN_MS }, () => {
    const ran = fakeParity(root, { cliFails: true });
    expect(ran.stderr).toContain('hippo context exited 1');
    expect(ran.stderr).not.toContain('hippo serve exited');
    expect(ran.status).toBe(1);
    expect(fakeRuns(root)).toEqual(['context']);
  });

  it(
    'passes the parity step under a request deadline shorter than its first reply, and keeps that deadline for the timed turns',
    { timeout: RUN_MS },
    () => {
      const shortRequest = { ...TIMING_BUDGET, HIPPO_REQUEST_DEADLINE_MS: '100' };
      const verdict = fakeBoth(root, { late: [0], lateMs: LATE_MS }, shortRequest);
      expect(verdict).toMatchObject({ parity: true, recalledTurns: RECALL_TURNS, failedTurns: 1, void: true });
    },
  );

  it(
    'voids a timing run whose store worker missed a deadline inside the recall budget and paused recall',
    { timeout: RUN_MS },
    () => {
      expect(fakeBoth(root, { workerMiss: 2 }, TIMING_BUDGET)).toMatchObject({
        parity: true,
        recalledTurns: RECALL_TURNS,
        failedTurns: 0,
        recallFailed: 0,
        recallLate: 0,
        recallMissing: TURNS_FROM_STEADY_1,
        void: true,
      });
    },
  );

  it.each(PINS_WITH_RECALL_TEXT)(
    'counts a pins-only reply as no recall when a pin holds %s',
    { timeout: RUN_MS },
    (_, pinText) => {
      expect(fakeTiming(root, { pinText, workerMiss: 2 })).toMatchObject({
        failedTurns: 0,
        recallMissing: TURNS_FROM_STEADY_1,
        void: true,
      });
    },
  );

  it('keeps a run with every recall block the parity step saw', { timeout: RUN_MS }, () => {
    expect(fakeTiming(root, {})).toMatchObject({ failedTurns: 0, recallMissing: 0, recallLate: 0, void: false });
  });

  it('voids a timing run whose server logged a recall failure', { timeout: RUN_MS }, () => {
    expect(fakeTiming(root, { recallFails: [3] })).toMatchObject({ recallFailed: 1, recallMissing: 1, void: true });
  });

  it('voids a timing run whose first request failed, with no ledger match to make', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, { failFirst: true });
    expect(verdict).toMatchObject({ failedTurns: 1, ledgerLost: null, recallMissing: null, void: true });
  });

  it.each(REPEATED_IN_SESSION)(
    'exits 2 before starting any server when the %s list repeats a prompt in one session',
    { timeout: RUN_MS },
    (_, prompts, header) => {
      const ran = runFake(fakeBench(root, {}), TIMING_BUDGET, ['2', '--prompts', promptsFile(root, prompts)]);
      expect(ran.status).toBe(2);
      expect(ran.stderr).toContain(`${header}; ${REPEAT_CONTRACT}`);
      expect(fakeRuns(root)).toEqual([]);
    },
  );

  it(
    'exits 2 before starting any server when two prompts in one session share a blockHash',
    { timeout: RUN_MS },
    () => {
      expect(blockHash('x\uD800')).toBe(blockHash('x\uFFFD'));
      const prompts = { ...FAKE_PROMPTS, steady: ['x\uD800', 'x\uFFFD'] };
      const ran = runFake(fakeBench(root, {}), TIMING_BUDGET, ['2', '--prompts', promptsFile(root, prompts)]);
      expect(ran.status).toBe(2);
      expect(ran.stderr).toContain(
        `prompt steady:1 repeats an earlier prompt in session bench-steady; ${REPEAT_CONTRACT}`,
      );
      expect(fakeRuns(root)).toEqual([]);
    },
  );

  it(
    'allows a first prompt that equals a steady prompt because they run in different sessions',
    { timeout: RUN_MS },
    () => {
      const prompts = { ...FAKE_PROMPTS, steady: [FAKE_PROMPTS.first, 'steady 1'] };
      const ran = runFake(fakeBench(root, {}), TIMING_BUDGET, ['2', '--prompts', promptsFile(root, prompts)]);
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        parity: true,
        failedTurns: 0,
        ledgerLost: 0,
        recallMissing: 0,
        void: false,
      });
    },
  );

  it(
    'refuses the parity and time steps with exit 2 when one session repeats a prompt, before starting any server',
    { timeout: RUN_MS },
    () => {
      const fake = fakeBench(root, {});
      const parity = join(root, 'parity.json');
      writeFileSync(parity, JSON.stringify({ workload: 'other', recalledTurns: [] }));
      const file = promptsFile(root, { ...FAKE_PROMPTS, steady: ['steady 0', 'steady 0'] });
      const expected = `prompt steady:1 repeats an earlier prompt in session bench-steady; ${REPEAT_CONTRACT}`;
      for (const args of [
        ['2', '--step', 'parity', '--prompts', file],
        ['2', '--step', 'time', '--parity', parity, '--prompts', file],
      ]) {
        const ran = runFake(fake, TIMING_BUDGET, args);
        expect(ran.status).toBe(2);
        expect(ran.stderr).toContain(expected);
      }
      expect(fakeRuns(root)).toEqual([]);
    },
  );

  it(
    'gives store copies that already hold prompt-submit rows, one in a bench session, the result of clean copies',
    { timeout: RUN_MS * 2 },
    () => {
      const clean = recallVerdictOn(join(root, 'clean'), []);
      expect(clean).toMatchObject({ parity: true, recalledTurns: RECALL_TURNS, failedTurns: 0, recallMissing: 0 });
      expect(recallVerdictOn(join(root, 'older'), OLDER_ROWS)).toEqual(clean);
    },
  );

  it.each([
    ['parity', LAST_PARITY_TURN],
    ['time', LAST_TIMED_TURN],
  ])(
    'waits in the %s step for the delivery row the server writes after its last reply',
    { timeout: RUN_MS },
    (step, last) => {
      const ran = step === 'parity' ? fakeParity(root, { lateRow: [last] }) : timedRun(root, { lateRow: [last] });
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout)).toMatchObject(
        step === 'parity' ? { recalledTurns: RECALL_TURNS } : { void: false },
      );
    },
  );

  it('voids a timing run when a delivery write left a turn with no row', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, { rowFails: [2] });
    expect(verdict).toMatchObject({ failedTurns: 0, ledgerLost: 1, recallMissing: 0, void: true });
  });

  it('fails the parity step when a delivery write left a turn with no row', { timeout: RUN_MS }, () => {
    const ran = fakeParity(root, { rowFails: [2] });
    expect(ran.stderr).toContain(PARITY_UNBOOKED);
    expect(ran.status).toBe(1);
  });

  it(
    'passes parity and keeps a timed run when the server only logged a prompt hook ledger warning',
    { timeout: RUN_MS },
    () => {
      const verdict = fakeBoth(root, { tokenWarn: [2] }, TIMING_BUDGET);
      expect(verdict).toMatchObject({
        parity: true,
        recalledTurns: RECALL_TURNS,
        failedTurns: 0,
        ledgerLost: 0,
        recallMissing: 0,
        void: false,
      });
    },
  );

  it('waits for a late delivery row even after a prompt hook ledger warning', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, { tokenWarn: [2], lateRow: [LAST_TIMED_TURN] });
    expect(verdict).toMatchObject({ failedTurns: 0, ledgerLost: 0, recallMissing: 0, void: false });
  });

  it(
    'voids a timing run whose first recall took the whole budget and sent the pins alone, with no server line to read',
    { timeout: RUN_MS },
    () => {
      const verdict = fakeTiming(root, { late: [0], lateMs: LATE_MS });
      expect(verdict).toMatchObject({
        failedTurns: 0,
        recallBudgetMs: RECALL_BUDGET_MS,
        recallLate: 1,
        recallMissing: 1,
        void: true,
      });
      expect(verdict.parity).toBeUndefined();
    },
  );

  it(
    'counts a recall turn that took the whole recall budget, and not a slow recall-off turn',
    { timeout: RUN_MS },
    () => {
      const lastRecallOffTurn = 1 + FAKE_PROMPTS.steady.length + FAKE_PROMPTS.fresh.length + 1;
      const plan = { late: [2], lateMs: LATE_MS, slow: [lastRecallOffTurn], slowMs: LATE_MS };
      expect(fakeTiming(root, plan)).toMatchObject({ failedTurns: 0, recallLate: 1, recallMissing: 1, void: true });
    },
  );

  it('gives an empty phase no median instead of failing the run', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, {}, { ...FAKE_PROMPTS, recallOff: [] });
    expect(verdict.recallOff).toEqual({ n: 0, median: null, p90: null });
  });

  it.each([
    ['another steady prompt', { ...FAKE_PROMPTS, steady: ['steady 0', 'steady changed'] }],
    ['one more steady turn', { ...FAKE_PROMPTS, steady: [...FAKE_PROMPTS.steady, 'steady 2'] }],
  ])('refuses a parity file made for another workload: %s', { timeout: RUN_MS }, (_, timed) => {
    const fake = fakeBench(root, {});
    const parity = parityFileOf(root, fake, promptsFile(root));
    const args = ['2', '--step', 'time', '--parity', parity, '--prompts', promptsFile(root, timed, 'timed.json')];
    const ran = runFake(fake, TIMING_BUDGET, args);
    expect(ran.stderr).toContain('was made for another workload');
    expect(ran.status).toBe(2);
  });

  it.each([
    [['2', '--record'], '--record needs a value'],
    [['2', '--prompts'], '--prompts needs a value'],
    [['2', '--step'], '--step needs a value'],
    [['2', '--parity'], '--parity needs a value'],
    [['2', '--record', '--prompts', 'prompts.json'], '--record needs a value'],
    [['2', '--step', 'both'], '--step takes parity or time'],
    [['2', '--step', 'time'], '--step time and --parity <file> go together'],
    [['2', '--parity', 'parity.json'], '--step time and --parity <file> go together'],
    [['0'], 'steady turns must be a positive integer'],
    [['2.5'], 'steady turns must be a positive integer'],
    [['ten'], 'steady turns must be a positive integer'],
  ])('refuses %j', { timeout: RUN_MS }, (args, problem) => {
    const ran = fakeBuildBench(root, {}, {}, () => args);
    expect(ran.stderr).toContain(problem);
    expect(ran.status).toBe(2);
  });
});
