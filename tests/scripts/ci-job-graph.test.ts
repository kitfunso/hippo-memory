import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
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
  'paths',
];
const TAIL = ['ui', 'python'];
const WIN_HERMES = 'hermes-provider (windows-latest, 3.14)';
const HERMES_LINUX = ['hermes-provider (ubuntu-latest, 3.11)', 'hermes-provider (ubuntu-latest, 3.14)'];
const FLOOR = ['node-floor (1)', 'node-floor (2)', 'node-floor (3)'];
const SUITE = ['windows-latest', 'macos-latest'].flatMap((os) => [1, 2, 3].map((shard) => `suite (${os}, ${shard}/3)`));
const PR_CI = [...STEADY, 'micro-eval?', 'windows-pr', ...TAIL, ...HERMES_LINUX];
const FULL_CI = [...STEADY, 'micro-eval', ...FLOOR, ...SUITE, ...TAIL, ...HERMES_LINUX, WIN_HERMES];
const TOKEN_PARTS = ['harness 1/3', 'harness 2/3', 'harness 3/3', 'codex 1/4', 'codex 2/4', 'codex 3/4', 'codex 4/4'];
const tokenEval = (oses: string[]) => oses.flatMap((os) => TOKEN_PARTS.map((part) => `token-eval (${os}, ${part})`));
const FULL_TOKEN_EVAL = tokenEval(['ubuntu-latest', 'windows-latest']);
const called = (caller: string, names: string[]) => names.map((name) => `${caller} / ${name}`);

describe('jobGraph on this repo', () => {
  const graph = jobGraph('.');

  it('gives a PR the Linux jobs, the micro-eval on a retrieval change and one Windows lane', () => {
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
    expect(rehearsal).toHaveLength(40);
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
        '  keep-going:',
        '    needs: prs-only',
        '    if: ${{ !cancelled() }}',
        '    runs-on: u',
        '  on-failure:',
        '    needs: prs-only',
        '    if: failure()',
        '    runs-on: u',
        '  on-cancel:',
        '    needs: prs-only',
        '    if: ${{ cancelled() }}',
        '    runs-on: u',
        '  on-success:',
        '    needs: prs-only',
        '    if: success()',
        '    runs-on: u',
        '  push-cleanup:',
        '    needs: prs-only',
        "    if: always() && github.event_name == 'push'",
        '    runs-on: u',
        '  pr-keep-going:',
        '    needs: prs-only',
        "    if: ${{ !cancelled() && github.event_name == 'pull_request' }}",
        '    runs-on: u',
        '  failed-or-push:',
        '    needs: prs-only',
        "    if: failure() || github.event_name == 'push'",
        '    runs-on: u',
        '  quoted-always:',
        '    needs: prs-only',
        "    if: github.event_name != 'always()'",
        '    runs-on: u',
        '  plain-push:',
        '    needs: prs-only',
        "    if: github.event_name == 'push'",
        '    runs-on: u',
        '  after-live:',
        '    needs: [prs-only, always-on]',
        '    runs-on: u',
        '  on-failure-live:',
        '    needs: after-live',
        '    if: failure()',
        '    runs-on: u',
        '  on-failure-dead:',
        '    needs: after-prs-only',
        '    if: failure()',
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
        '  pr-call:',
        '    uses: ./.github/workflows/pr-lib.yml',
        '  notify:',
        '    needs: pr-call',
        '    if: failure()',
        '    runs-on: u',
        '  notify-mixed:',
        '    needs: [pr-call, solo]',
        '    if: failure()',
        '    runs-on: u',
        '  notify-not-ok:',
        '    needs: pr-call',
        '    if: failure() || !success()',
        '    runs-on: u',
        '  after-pr-call:',
        '    needs: pr-call',
        '    runs-on: u',
        '  empty-grid:',
        "    if: github.event_name == 'pull_request'",
        '    runs-on: u',
        '    strategy:',
        '      matrix:',
        '        os: []',
        '  report:',
        '    needs: empty-grid',
        '    if: failure()',
        '    runs-on: u',
        '  after-empty:',
        '    needs: empty-grid',
        '    runs-on: u',
        '',
      ].join('\n'),
    );
    write(
      'pr-lib.yml',
      [
        'on: workflow_call',
        'jobs:',
        '  only-pr:',
        "    if: github.event_name == 'pull_request'",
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

  describe('a job that needs a skipped one and holds a status function in its if', () => {
    const TESTED = [
      'cleanup',
      'keep-going',
      'on-failure',
      'on-cancel',
      'on-success',
      'push-cleanup',
      'pr-keep-going',
      'failed-or-push',
      'quoted-always',
      'plain-push',
      'after-live',
      'on-failure-live',
      'on-failure-dead',
    ];
    const bare = (name: string) => (name.endsWith('?') ? name.slice(0, -1) : name);
    const listed = (scenario: 'push_master' | 'pull_request') =>
      jobGraph(root)
        [scenario]['main.yml'].filter((name) => name.startsWith('lib / '))
        .map((name) => name.slice('lib / '.length))
        .filter((name) => TESTED.includes(bare(name)));

    it('on a push lists always() as certain, the run-dependent status functions with ?, and drops what the file decides false', () => {
      expect(listed('push_master')).toEqual([
        'cleanup',
        'keep-going?',
        'on-cancel?',
        'push-cleanup',
        'failed-or-push',
        'on-failure-live?',
      ]);
    });

    it('on a PR lists success() as certain once its need ran, and what depends on a failure or a cancel with ?', () => {
      expect(listed('pull_request')).toEqual([
        'cleanup',
        'keep-going?',
        'on-failure?',
        'on-cancel?',
        'on-success',
        'pr-keep-going?',
        'failed-or-push?',
        'quoted-always',
        'after-live',
        'on-failure-live?',
        'on-failure-dead?',
      ]);
    });

    it('drops a job after a skipped need whatever the suffix, when success() or failure() is false there', () => {
      const push = listed('push_master').map(bare);
      for (const name of [
        'on-failure',
        'on-success',
        'pr-keep-going',
        'quoted-always',
        'plain-push',
        'on-failure-dead',
      ]) {
        expect(push, name).not.toContain(name);
      }
      expect(listed('pull_request').map(bare)).not.toContain('push-cleanup');
      expect(listed('pull_request').map(bare)).not.toContain('plain-push');
    });

    it('keeps failure() unknown when an ancestor of a skipped need ran, and false when none did', () => {
      expect(listed('push_master')).toContain('on-failure-live?');
      expect(listed('push_master').map(bare)).not.toContain('on-failure-dead');
    });

    describe('after a called workflow whose jobs are all skipped on a push', () => {
      const HANDLERS = ['notify', 'notify-mixed', 'notify-not-ok', 'after-pr-call'];
      const bareName = (name: string) => (name.endsWith('?') ? name.slice(0, -1) : name);
      const handlers = (scenario: 'push_master' | 'pull_request') =>
        jobGraph(root)[scenario]['main.yml'].filter((name) => HANDLERS.includes(bareName(name)));

      it('drops a failure handler, lists !success() as certain, and skips a plain dependent', () => {
        expect(handlers('push_master')).toEqual(['notify-mixed?', 'notify-not-ok']);
      });

      it('lists the same jobs after the call as conditional or certain once its jobs run', () => {
        expect(handlers('pull_request')).toEqual(['notify?', 'notify-mixed?', 'notify-not-ok?', 'after-pr-call']);
      });
    });

    describe('after a job whose matrix expands to no combination', () => {
      const AFTER = ['empty-grid', 'report', 'after-empty'];
      const bareName = (name: string) => (name.endsWith('?') ? name.slice(0, -1) : name);
      const after = (scenario: 'push_master' | 'pull_request') =>
        jobGraph(root)[scenario]['main.yml'].filter((name) => AFTER.includes(bareName(name)));

      it('counts it as skipped, so a failure handler and a plain dependent drop out on a push', () => {
        expect(after('push_master')).toEqual([]);
      });

      it('counts it as skipped on a PR too, whatever its if says, since no job exists', () => {
        expect(after('pull_request')).toEqual([]);
      });
    });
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

describe('jobGraph on a called workflow', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'job-graph-called-'));
    mkdirSync(join(root, WORKFLOWS, 'sub'), { recursive: true });
    writeFileSync(
      join(root, WORKFLOWS, 'sub', 'inner.yml'),
      ['on: workflow_call', 'jobs:', '  deep:', '    runs-on: u', ''].join('\n'),
    );
    writeFileSync(
      join(root, WORKFLOWS, 'flat.yml'),
      ['on: workflow_call', 'jobs:', '  top:', '    runs-on: u', ''].join('\n'),
    );
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const caller = (uses: string) =>
    writeFileSync(
      join(root, WORKFLOWS, 'main.yml'),
      ['on: pull_request', 'jobs:', '  call:', `    uses: ${uses}`, ''].join('\n'),
    );

  it('lists the jobs of a workflow called from the workflows folder', () => {
    caller('./.github/workflows/flat.yml');
    expect(jobGraph(root).pull_request['main.yml']).toEqual(['call / top']);
  });

  it('stops on a workflow called from a subfolder, which GitHub does not run', () => {
    caller('./.github/workflows/sub/inner.yml');
    expect(() => jobGraph(root)).toThrow(/main\.yml job call calls \.\/\.github\/workflows\/sub\/inner\.yml/);
  });

  it('stops on a local workflow outside the workflows folder', () => {
    caller('./ci/flat.yml');
    expect(() => jobGraph(root)).toThrow(/runs a local reusable workflow only from \.github\/workflows/);
  });
});
