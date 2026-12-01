import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { jobGraph, missingJobs } from '../../scripts/ci/job-graph.mjs';

const WORKFLOWS = '.github/workflows';

interface WorkflowFile {
  on?: unknown;
  jobs?: Record<string, { 'runs-on'?: unknown; uses?: unknown }>;
}

const STEADY = [
  'checks',
  'test (1)',
  'test (2)',
  'test (3)',
  'test (4)',
  'coverage',
  'open-core',
  'server-json',
  'port-only',
];
const TAIL = ['ui', 'python'];
const WIN_HERMES = 'hermes-provider (windows-latest, 3.14)';
const HERMES_LINUX = ['hermes-provider (ubuntu-latest, 3.11)', 'hermes-provider (ubuntu-latest, 3.14)'];
const FLOOR = ['node-floor (1)', 'node-floor (2)', 'node-floor (3)'];
const SUITE = ['windows-latest', 'macos-latest'].flatMap((os) => [1, 2, 3].map((shard) => `suite (${os}, ${shard}/3)`));
const PR_CI = [...STEADY, 'micro-eval', 'windows-pr', ...TAIL, ...HERMES_LINUX];
const FULL_CI = [...STEADY, 'micro-eval', ...FLOOR, ...SUITE, ...TAIL, ...HERMES_LINUX, WIN_HERMES];
const TOKEN_PARTS = ['harness 1/3', 'harness 2/3', 'harness 3/3', 'codex 1/4', 'codex 2/4', 'codex 3/4', 'codex 4/4'];
const tokenEval = (oses: string[]) => oses.flatMap((os) => TOKEN_PARTS.map((part) => `token-eval (${os}, ${part})`));
const FULL_TOKEN_EVAL = tokenEval(['ubuntu-latest', 'windows-latest']);
const called = (caller: string, names: string[]) => names.map((name) => `${caller} / ${name}`);

describe('jobGraph on this repo', () => {
  const graph = jobGraph('.');

  it('gives a PR the Linux jobs, the micro-eval and one Windows lane', () => {
    expect(graph.pull_request['ci.yml']).toEqual(PR_CI);
    expect(graph.pull_request['token-eval.yml']).toEqual(tokenEval(['ubuntu-latest']));
    expect(graph.pull_request['token-eval-hooks-windows.yml']).toEqual(['harness']);
    for (const name of PR_CI) expect(name).not.toMatch(/macos|node-floor|suite/);
  });

  it('gives a push to master every job', () => {
    expect(graph.push_master['ci.yml']).toEqual(FULL_CI);
    expect(graph.push_master['token-eval.yml']).toEqual(FULL_TOKEN_EVAL);
  });

  it('gives a release tag every job of ci.yml and token-eval.yml, then the publish jobs', () => {
    expect(graph.tag['npm-publish.yml']).toEqual([
      ...called('ci', FULL_CI),
      ...called('token-eval', FULL_TOKEN_EVAL),
      'publish',
      'mcp-registry / publish',
      'vscode / publish?',
      'release-dispatch?',
    ]);
  });

  it('gives a rehearse tag the same full set and no publish job', () => {
    expect(graph.tag['release-rehearsal.yml']).toEqual([
      ...called('ci', FULL_CI),
      ...called('token-eval', FULL_TOKEN_EVAL),
      'rehearse',
    ]);
  });

  it('gives the nightly schedule the full set and an issue notice only when a job failed', () => {
    expect(graph.schedule['nightly.yml']).toEqual([
      ...called('ci', FULL_CI),
      ...called('token-eval', FULL_TOKEN_EVAL),
      'notify?',
    ]);
  });

  it('gives a called workflow whose caller names no event the full set', () => {
    expect(graph.workflow_call['ci.yml']).toEqual(FULL_CI);
    expect(graph.workflow_call['token-eval.yml']).toEqual(FULL_TOKEN_EVAL);
  });

  it('leaves out of a PR only jobs that a non-PR event runs, plus the PR-only lane', () => {
    const pr = PR_CI.map((name) => name.replace(/\?$/, ''));
    expect(pr.filter((name) => !FULL_CI.includes(name))).toEqual(['windows-pr']);
  });
});

describe('scripts/ci/full-matrix.json', () => {
  const contract: Record<string, string[]> = JSON.parse(readFileSync('scripts/ci/full-matrix.json', 'utf8'));
  const rehearsal = contract['release-rehearsal.yml'] ?? [];

  it('lists each job of a rehearsal tag as a literal, with the Windows suites and the Windows token-eval shards', () => {
    expect(rehearsal).toEqual([...called('ci', FULL_CI), ...called('token-eval', FULL_TOKEN_EVAL), 'rehearse']);
    expect(rehearsal).toHaveLength(39);
    for (const name of SUITE) expect(rehearsal).toContain(`ci / ${name}`);
    expect(rehearsal).toContain(`ci / ${WIN_HERMES}`);
  });

  it('has no duplicate and no conditional name', () => {
    expect(new Set(rehearsal).size).toBe(rehearsal.length);
    for (const name of rehearsal) expect(name, name).not.toMatch(/\?$/);
  });

  it('agrees with what the workflow files resolve for a tag, so a change to either side fails here', () => {
    expect(jobGraph('.').tag['release-rehearsal.yml']).toEqual(rehearsal);
  });
});

describe('the micro-eval job and both token-eval workflows', () => {
  interface EvalJob {
    if?: string;
    needs?: string | string[];
    steps?: { if?: string }[];
  }
  interface Trigger {
    paths?: string[];
    'paths-ignore'?: string[];
  }
  interface EvalWorkflow {
    on: { pull_request?: Trigger | null; push?: Trigger | null };
    jobs: Record<string, EvalJob>;
  }
  const EVAL_WORKFLOWS: { file: string; only?: string }[] = [
    { file: 'ci.yml', only: 'micro-eval' },
    { file: 'token-eval.yml' },
    { file: 'token-eval-hooks-windows.yml' },
  ];
  const READS_CHANGES = /needs\.|steps\.|changed|diff|files|paths|retrieval/i;
  const load = (file: string): EvalWorkflow => parse(readFileSync(join(WORKFLOWS, file), 'utf8'));

  it('starts on every change: no paths or paths-ignore filter under pull_request or push', () => {
    for (const { file } of EVAL_WORKFLOWS) {
      const { on } = load(file);
      for (const event of ['pull_request', 'push'] as const) {
        const filters = Object.keys(on[event] ?? {}).filter((key) => key === 'paths' || key === 'paths-ignore');
        expect(filters, `${file} ${event}`).toEqual([]);
      }
    }
  });

  it('runs every job on every change: no job, step or needed job has an if that reads the changed files', () => {
    for (const { file, only } of EVAL_WORKFLOWS) {
      const { jobs } = load(file);
      if (only) expect(Object.keys(jobs), file).toContain(only);
      const names = only ? [only, ...[jobs[only]?.needs ?? []].flat()] : Object.keys(jobs);
      for (const name of names) {
        const conditions = [jobs[name]?.if, ...(jobs[name]?.steps ?? []).map((step) => step.if)];
        const reading = conditions.filter((condition) => condition !== undefined && READS_CHANGES.test(condition));
        expect(reading, `${file} ${name}`).toEqual([]);
      }
    }
  });
});

describe('every workflow file', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it.each(files)('%s parses as YAML and names its jobs and triggers', (file) => {
    const doc = parseDocument(readFileSync(join(WORKFLOWS, file), 'utf8'));
    expect(doc.errors.map((e) => e.message)).toEqual([]);
    const body: WorkflowFile = doc.toJS();
    expect(body.on).toBeDefined();
    for (const [id, job] of Object.entries(body.jobs ?? {})) {
      expect(job['runs-on'] ?? job.uses, `${file} job ${id} needs runs-on or uses`).toBeDefined();
    }
  });
});

describe('jobGraph on a small repo', () => {
  let root: string;
  const write = (name: string, text: string) => {
    mkdirSync(join(root, WORKFLOWS), { recursive: true });
    writeFileSync(join(root, WORKFLOWS, name), text);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'job-graph-'));
    write(
      'lib.yml',
      [
        'on: workflow_call',
        'jobs:',
        '  always-on:',
        '    runs-on: u',
        '  prs-only:',
        "    if: github.event_name == 'pull_request'",
        '    runs-on: u',
        '  after-prs-only:',
        '    needs: prs-only',
        '    runs-on: u',
        '  cleanup:',
        '    needs: prs-only',
        '    if: always()',
        '    runs-on: u',
        '  by-output:',
        '    needs: always-on',
        "    if: needs.always-on.outputs.go == 'yes'",
        '    runs-on: u',
        '  grid:',
        '    name: grid (${{ matrix.os }}, ${{ matrix.part.name }})',
        '    runs-on: u',
        '    strategy:',
        '      matrix:',
        '        os: ${{ fromJSON(github.event_name == \'pull_request\' && \'["a"]\' || \'["a","b"]\') }}',
        '        part: [{ name: x }, { name: y }]',
        '        exclude:',
        '          - { os: b, part: { name: y } }',
        '        include:',
        '          - { os: c, part: { name: z } }',
        '',
      ].join('\n'),
    );
    write(
      'main.yml',
      [
        'on:',
        '  pull_request:',
        '  push:',
        '    branches: [master, "next/**"]',
        '  schedule:',
        '    - cron: "0 0 * * *"',
        'jobs:',
        '  lib:',
        '    uses: ./.github/workflows/lib.yml',
        '  solo:',
        "    if: github.event_name != 'pull_request' || github.ref == 'refs/heads/x'",
        '    runs-on: u',
        '',
      ].join('\n'),
    );
    write('tags.yml', ['on:', '  push:', '    tags: ["v*"]', 'jobs:', '  one:', '    runs-on: u', ''].join('\n'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('skips a job that needs a skipped one, unless the job says always()', () => {
    const lib = jobGraph(root).push_master['main.yml'];
    expect(lib).toContain('lib / always-on');
    expect(lib).toContain('lib / cleanup');
    expect(lib).not.toContain('lib / prs-only');
    expect(lib).not.toContain('lib / after-prs-only');
    expect(jobGraph(root).pull_request['main.yml']).toContain('lib / after-prs-only');
  });

  it('marks a job conditional when its if reads something only the run knows', () => {
    expect(jobGraph(root).push_master['main.yml']).toContain('lib / by-output?');
    expect(jobGraph(root).pull_request['main.yml']).toContain('solo?');
    expect(jobGraph(root).schedule['main.yml']).toContain('solo');
  });

  it('expands a matrix after its fromJSON list, the excludes and the includes', () => {
    const grid = (names: string[]) => names.filter((n) => n.startsWith('lib / grid'));
    expect(grid(jobGraph(root).pull_request['main.yml'])).toEqual([
      'lib / grid (a, x)',
      'lib / grid (a, y)',
      'lib / grid (c, z)',
    ]);
    expect(grid(jobGraph(root).push_master['main.yml'])).toEqual([
      'lib / grid (a, x)',
      'lib / grid (a, y)',
      'lib / grid (b, x)',
      'lib / grid (c, z)',
    ]);
  });

  it('matches a push to master by branch filter and a tag by its tag filter', () => {
    const graph = jobGraph(root);
    expect(Object.keys(graph.push_master)).toEqual(['main.yml']);
    expect(graph.tag['tags.yml']).toEqual(['one']);
    expect(graph.tag['main.yml']).toBeUndefined();
  });
});

describe('missingJobs', () => {
  it('names a job the run lacks or skipped, and counts one still in progress as run', () => {
    const run = [
      { name: 'a', conclusion: 'success' },
      { name: 'b', conclusion: 'skipped' },
      { name: 'd', conclusion: null },
    ];
    expect(missingJobs(['a', 'b', 'c', 'd'], run)).toEqual(['b', 'c']);
  });
});
