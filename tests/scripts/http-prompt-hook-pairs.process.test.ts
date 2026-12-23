import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { benchStores, fakeBenchRepo } from '../_helpers/fake-hook-bench.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const PAIRS = resolve('benchmarks/speed/http-prompt-hook-pairs.mjs');
const RUN_MS = 180_000;
const OLD_RUNNER = 'http-prompt-hook.pairs-run.mjs';
const SLOW_TIME_STEP =
  'if (process.argv.includes("time")) {\n' +
  '  await new Promise((done) => setTimeout(done, 1500));\n' +
  '  throw new Error("fake build");\n' +
  '}\n';
const TIMING_BUDGET = { HIPPO_PROMPT_RECALL_MS: '2000' };
const NO_STATS = { median: null, min: null, max: null };

function slowBuild(root: string, name: string): string {
  return fakeBenchRepo(root, name, { working: true, firstImportTail: SLOW_TIME_STEP });
}

function searchTermsBuild(root: string, name: string, terms: string): string {
  const dist = { 'base/rank/prompt-recall.js': `export const promptSearchTerms = ${terms};\n` };
  return fakeBenchRepo(root, name, { working: true, dist });
}

function pairs(args: readonly string[], env: Readonly<Record<string, string>> = {}): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [PAIRS, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
}

function typeperfThatExitsAtOnce(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, 'typeperf.exe'));
  return bin;
}

describe.skipIf(process.platform !== 'win32')('http-prompt-hook-pairs CPU meter', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-pairs');
  });
  afterEach(() => {
    removeDir(root);
  });

  it(
    'reports a failed run when typeperf exited before the run ended, instead of waiting for an exit that already happened',
    { timeout: RUN_MS },
    () => {
      const bin = typeperfThatExitsAtOnce(root);
      const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
      const ran = spawnSync(
        process.execPath,
        [PAIRS, slowBuild(root, 'base'), slowBuild(root, 'head'), benchStores(root), '1', '1'],
        {
          env: { ...process.env, [pathKey]: `${bin};${process.env[pathKey] ?? ''}` },
          encoding: 'utf8',
          timeout: RUN_MS - 10_000,
          windowsHide: true,
        },
      );
      expect(ran.stderr).toContain('fake build');
      expect(ran.status).toBe(1);
    },
  );

  it('reports no CPU load when typeperf cannot start, and still finishes the pairs', { timeout: RUN_MS }, () => {
    const noTypeperf = join(root, 'no-typeperf');
    mkdirSync(noTypeperf);
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const base = fakeBenchRepo(root, 'base', { working: true });
    const head = fakeBenchRepo(root, 'head', { working: true });
    const ran = spawnSync(process.execPath, [PAIRS, base, head, benchStores(root), '1', '1'], {
      env: { ...process.env, [pathKey]: noTypeperf },
      encoding: 'utf8',
      timeout: RUN_MS,
      windowsHide: true,
    });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toContain('typeperf did not start');
    const report = JSON.parse(ran.stdout);
    expect([report.runs[0].base.load, report.runs[0].head.load]).toEqual([null, null]);
  });
});

describe('http-prompt-hook-pairs runs', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-pairs-runs', { init: false });
  });
  afterEach(() => {
    removeDir(root);
  });

  it(
    'sends both builds the same prompts, built once, whatever search terms each build reads',
    { timeout: RUN_MS },
    () => {
      const base = searchTermsBuild(root, 'base', '(prompt) => prompt.split(" ").slice(0, 4)');
      const head = searchTermsBuild(root, 'head', '(prompt) => prompt.split(" ")');
      const ran = pairs([base, head, benchStores(root), '1', '2']);
      expect(ran.status, String(ran.stderr)).toBe(0);
      const sent = (repo: string): string => readFileSync(join(repo, 'prompts.log'), 'utf8');
      expect(sent(base).split('\n').length).toBeGreaterThan(10);
      expect(sent(base)).toBe(sent(head));
    },
  );

  it('runs a checkout against itself, each side with its own runner file', { timeout: RUN_MS }, () => {
    const repo = searchTermsBuild(root, 'self', '(prompt) => prompt.split(" ")');
    const speed = join(repo, 'benchmarks', 'speed');
    const before = readdirSync(speed);
    const ran = pairs([repo, repo, benchStores(root), '1', '1']);
    expect(ran.status, String(ran.stderr)).toBe(0);
    expect(readdirSync(speed)).toEqual(before);
  });

  it(
    'voids a base run whose first timing turn took the whole recall budget with no server line, and keeps the comparison going',
    { timeout: RUN_MS },
    () => {
      const base = fakeBenchRepo(root, 'base', { working: true, plan: { late: [0], lateMs: 2000 } });
      const head = fakeBenchRepo(root, 'head', { working: true });
      const ran = pairs([base, head, benchStores(root), '1', '1'], TIMING_BUDGET);
      expect(ran.status, String(ran.stderr)).toBe(0);
      const report = JSON.parse(String(ran.stdout));
      expect(report.parity.base).toMatchObject({ parity: true });
      expect(report.runs[0].base).toMatchObject({ recallLate: 1, recallMissing: 1, void: true });
      expect(report.runs[0].head).toMatchObject({ recallLate: 0, recallMissing: 0, void: false });
      expect(report.voidRuns).toBe(1);
      expect(report.stats.first).toEqual({ pairs: 0, base: NO_STATS, head: NO_STATS, headOverBase: NO_STATS });
    },
  );

  it('voids a head run whose timing turn failed, and keeps the comparison going', { timeout: RUN_MS }, () => {
    const base = fakeBenchRepo(root, 'base', { working: true });
    const head = fakeBenchRepo(root, 'head', { working: true, plan: { slow: [1], slowMs: 3000 } });
    const ran = pairs([base, head, benchStores(root), '1', '1'], {
      ...TIMING_BUDGET,
      HIPPO_REQUEST_DEADLINE_MS: '1500',
    });
    expect(ran.status, String(ran.stderr)).toBe(0);
    const report = JSON.parse(String(ran.stdout));
    expect(report.runs[0].head).toMatchObject({ failedTurns: 1, recallMissing: null, void: true });
    expect(report.runs[0].base).toMatchObject({ failedTurns: 0, recallMissing: 0, void: false });
    expect(report.voidRuns).toBe(1);
  });

  it('stops before any timing run when a build fails the parity step', { timeout: RUN_MS }, () => {
    const base = fakeBenchRepo(root, 'base', { working: true });
    const head = fakeBenchRepo(root, 'head', { working: true, plan: { pinsAlone: [0] } });
    const ran = pairs([base, head, benchStores(root), '1', '1']);
    expect(ran.status).toBe(1);
    expect(String(ran.stderr)).toContain('parity failed');
    const sent = (repo: string): string[] => readFileSync(join(repo, 'prompts.log'), 'utf8').trim().split('\n');
    const firstSteadyAndFresh = 1 + 1 + 10;
    expect(sent(base)).toHaveLength(firstSteadyAndFresh);
    expect(sent(head)).toHaveLength(1);
  });

  it.each([
    [['0'], 'pairs must be a positive integer'],
    [['1.5'], 'pairs must be a positive integer'],
    [['1', '0'], 'steady turns must be a positive integer'],
    [['1', 'ten'], 'steady turns must be a positive integer'],
  ])('refuses the counts %j', { timeout: RUN_MS }, (counts, problem) => {
    const ran = pairs([join(root, 'base'), join(root, 'head'), join(root, 'stores'), ...counts]);
    expect(String(ran.stderr)).toContain(problem);
    expect(ran.status).toBe(2);
  });

  it(
    'stops with exit 2 before any run when its prompt list repeats a prompt in one session',
    { timeout: RUN_MS },
    () => {
      const runner = fakeBenchRepo(root, 'runner', { working: true });
      const speed = join(runner, 'benchmarks', 'speed');
      copyFileSync(PAIRS, join(speed, 'http-prompt-hook-pairs.mjs'));
      copyFileSync(resolve('benchmarks/speed/http-prompt-hook.mjs'), join(speed, 'http-prompt-hook.mjs'));
      writeFileSync(
        join(speed, 'http-prompt-hook-prompts.mjs'),
        "export function benchPrompts() { return { first: 'first', steady: ['s', 's'], fresh: [], recallOff: [] }; }\n",
      );
      const base = fakeBenchRepo(root, 'base', { working: true });
      const head = fakeBenchRepo(root, 'head', { working: true });
      const ran = spawnSync(
        process.execPath,
        [join(speed, 'http-prompt-hook-pairs.mjs'), base, head, benchStores(root), '1', '2'],
        { encoding: 'utf8', timeout: RUN_MS, windowsHide: true },
      );
      expect(ran.status).toBe(2);
      expect(String(ran.stderr)).toContain(
        'prompt steady:1 repeats an earlier prompt in session bench-steady; ' +
          'each turn in a session needs its own prompt so the ledger match is exact',
      );
      expect(existsSync(join(base, 'runs.log'))).toBe(false);
      expect(existsSync(join(head, 'runs.log'))).toBe(false);
    },
  );

  it(
    'stops at once with exit 2 without counting a void pair when an inner bench run exits 2',
    { timeout: RUN_MS },
    () => {
      const exitTwoOnTime =
        'if (process.argv.includes("time")) { process.stderr.write("inner repeat\\n"); process.exit(2); }\n';
      const base = fakeBenchRepo(root, 'base', { working: true });
      const head = fakeBenchRepo(root, 'head', { working: true, firstImportTail: exitTwoOnTime });
      const ran = pairs([base, head, benchStores(root), '1', '1']);
      expect(ran.status).toBe(2);
      expect(String(ran.stderr)).toContain('inner repeat');
      expect(String(ran.stdout)).toBe('');
      expect(readdirSync(join(base, 'benchmarks', 'speed'))).toEqual([]);
      expect(readdirSync(join(head, 'benchmarks', 'speed'))).toEqual([]);
    },
  );

  it('removes only the runner files it made, also when a copy fails part way', { timeout: RUN_MS }, () => {
    const base = fakeBenchRepo(root, 'base');
    const speed = join(base, 'benchmarks', 'speed');
    writeFileSync(join(speed, OLD_RUNNER), 'another run');
    const head = join(root, 'head-with-no-bench-folder');
    mkdirSync(head);
    const ran = pairs([base, head, join(root, 'stores'), '1', '1']);
    expect(ran.status).not.toBe(0);
    expect(readdirSync(speed)).toEqual([OLD_RUNNER]);
    expect(readFileSync(join(speed, OLD_RUNNER), 'utf8')).toBe('another run');
  });
});
