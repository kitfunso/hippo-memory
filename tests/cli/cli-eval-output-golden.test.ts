// Pins `hippo eval` stdout, stderr and exit code across corpus, compare, bootstrap and suite modes, in process,
// so a split of evaluateCorpus that changes a byte or an exit path fails here. Timings and timestamps are masked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { PACKAGE_VERSION } from '../../src/base/util/version.js';
import { handleEval } from '../../src/surface/cli/eval.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';

let root = '';
let store = '';

function seeded(content: string, id: string): MemoryEntry {
  return { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), id, strength: 1 };
}

beforeEach(() => {
  root = makeRoot('eval-golden', { init: false });
  store = join(root, 'local');
  vi.stubEnv('HIPPO_HOME', join(root, 'global'));
  vi.stubEnv('HIPPO_TENANT', '');
  initTestStore(store);
  writeEntry(store, seeded('the deploy pipeline uses blue green rollout for the api', 'mem_eval_deploy'));
  writeEntry(store, seeded('billing service freezes deploys every friday afternoon', 'mem_eval_billing'));
  writeEntry(store, seeded('lunch options near the office include a noodle bar', 'mem_eval_lunch'));
});

afterEach(() => {
  removeDir(root);
});

function mask(text: string): string {
  return text
    .split(root)
    .join('<root>')
    .replace(/\\/g, '/')
    .replace(/\b\d+ms\b/g, '<n>ms')
    .replace(/"durationMs": \d+/g, '"durationMs": <n>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<ts>')
    .split(PACKAGE_VERSION)
    .join('<version>');
}

type Flags = Record<string, string | boolean | string[]>;

describe('hippo eval output (in process)', () => {
  it('prints the same bytes and exit codes in every mode', async () => {
    const transcript: string[] = [];
    const step = async (label: string, corpus: string | null, flags: Flags = {}): Promise<void> => {
      const r = await runInProcess(() =>
        handleEval({ hippoRoot: store, tenantId: 'default', args: corpus === null ? [] : [corpus], flags }),
      );
      transcript.push(`$ eval ${label} -> ${r.status}\n--- stdout\n${mask(r.stdout)}--- stderr\n${mask(r.stderr)}`);
    };
    const corpus = join(root, 'corpus.json');
    writeFileSync(
      corpus,
      JSON.stringify({
        cases: [
          { id: 'deploy', query: 'deploy pipeline rollout', expectedIds: ['mem_eval_deploy'] },
          { id: 'billing', query: 'billing friday', expectedIds: ['mem_eval_billing', 'mem_eval_missing'] },
          { id: 'miss', query: 'quantum chromodynamics', expectedIds: ['mem_eval_lunch'] },
        ],
      }),
    );
    const badCorpus = join(root, 'bad.json');
    writeFileSync(badCorpus, '{"cases": 3}');
    const baseline = join(root, 'baseline.json');
    const baselineRun = await runInProcess(() =>
      handleEval({ hippoRoot: store, tenantId: 'default', args: [corpus], flags: { json: true } }),
    );
    // SAFETY: `eval --json` prints the EvalSummary, whose cases each carry a numeric ndcgAt10.
    const prior = JSON.parse(baselineRun.stdout) as { cases: Array<{ ndcgAt10: number }> };
    prior.cases[0].ndcgAt10 = 0.5;
    prior.cases[1].ndcgAt10 = 1;
    writeFileSync(baseline, JSON.stringify(prior));

    await step('(no corpus)', null);
    await step('(missing corpus)', join(root, 'nope.json'));
    await step('(bad corpus)', badCorpus);
    await step('corpus', corpus);
    await step('corpus --show-cases', corpus, { 'show-cases': true, 'no-mmr': true });
    await step('corpus --json', corpus, { json: true, 'equal-sources': true });
    await step('corpus --min-mrr 2', corpus, { 'min-mrr': '2' });
    await step('corpus --compare', corpus, { compare: baseline, 'local-bump': '1.5' });
    await step('corpus --compare --json', corpus, {
      compare: baseline,
      json: true,
      'mmr-lambda': '0.5',
      'embedding-weight': '0.2',
    });
    await step('corpus --compare (missing)', corpus, { compare: join(root, 'nope.json') });
    writeFileSync(join(root, 'corpus.txt'), 'not json');
    await step('corpus --compare (unparseable)', corpus, { compare: join(root, 'corpus.txt') });
    await step('--bootstrap', null, { bootstrap: true, 'max-cases': '2' });
    const out = join(root, 'out', 'boot.json');
    await step('--bootstrap --out', null, { bootstrap: true, out });
    transcript.push(`boot.json:\n${readFileSync(out, 'utf8')}`);
    await step('--suite', null, { suite: true, 'save-baseline': true, baseline: join(root, 'suite', 'base.json') });
    await step('--suite (with baseline) --json', null, {
      suite: true,
      json: true,
      baseline: join(root, 'suite', 'base.json'),
    });
    writeFileSync(join(root, 'suite', 'base.json'), 'garbage');
    await step('--suite (unreadable baseline)', null, { suite: true, baseline: join(root, 'suite', 'base.json') });

    expect(transcript.join('\n')).toMatchSnapshot();
  });

  it('makes no test question from a replaced memory', async () => {
    writeEntry(store, { ...seeded('The staging database listens on port 5432', 'mem_old'), supersededBy: 'mem_new' });
    writeEntry(store, seeded('The staging database listens on port 6432', 'mem_new'));
    const flags = { bootstrap: true, 'max-cases': '100' };

    const { stdout } = await runInProcess(() => handleEval({ hippoRoot: store, tenantId: 'default', args: [], flags }));

    expect(stdout).toContain('mem_new');
    expect(stdout).not.toContain('mem_old');
  });

  const suite = (flags: Flags) =>
    runInProcess(() =>
      handleEval({ hippoRoot: store, tenantId: 'default', args: [], flags: { suite: true, ...flags } }),
    );

  it('--suite --json --save-baseline prints JSON alone on stdout', async () => {
    const res = await suite({ json: true, 'save-baseline': true, baseline: join(root, 'json-base.json') });
    expect(JSON.parse(res.stdout)).toHaveProperty('overall');
    expect(res.stderr).toContain('Baseline saved to');
  });

  it('--suite fails below --min-mrr, and on a regression whether or not --min-mrr is met', async () => {
    const below = await suite({ 'min-mrr': '2' });
    expect(below.status).toBe(1);
    expect(below.stderr).toMatch(/MRR 0\.\d+ below threshold 2/);
    expect((await suite({ 'min-mrr': '0.1' })).status).toBe(0);

    const baseline = join(root, 'better.json');
    await suite({ 'save-baseline': true, baseline });
    // SAFETY: `--save-baseline` wrote this file just above.
    const better = JSON.parse(readFileSync(baseline, 'utf8')) as { features: Record<string, { mrr: number }> };
    for (const f of Object.values(better.features)) f.mrr = 2;
    writeFileSync(baseline, JSON.stringify(better));
    expect((await suite({ baseline, 'min-mrr': '0.1' })).status).toBe(1);
  });

  it('names the file and the missing field when the corpus or baseline has the wrong shape', async () => {
    const run = (corpus: string, flags: Flags = {}) =>
      runInProcess(() => handleEval({ hippoRoot: store, tenantId: 'default', args: [corpus], flags }));
    const noQuery = join(root, 'no-query.json');
    writeFileSync(noQuery, JSON.stringify([{ id: 'a', expectedIds: ['m1'] }]));
    const corpusReply = await run(noQuery);
    expect(corpusReply.status).toBe(1);
    expect(corpusReply.stderr).toContain(`${noQuery}: case 0 is missing "query (string)"`);

    const good = join(root, 'good-corpus.json');
    writeFileSync(good, JSON.stringify([{ id: 'a', query: 'deploy', expectedIds: ['m1'] }]));
    const noMeans = join(root, 'no-means.json');
    writeFileSync(noMeans, JSON.stringify({ cases: [] }));
    const baselineReply = await run(good, { compare: noMeans });
    expect(baselineReply.status).toBe(1);
    expect(baselineReply.stderr).toContain(`${noMeans}: missing "meanMrr" (number)`);
  });
});
