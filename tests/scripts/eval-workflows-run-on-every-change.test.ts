import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { LEGS } from '../../scripts/ci/ci-gate.mjs';

const WORKFLOWS = '.github/workflows';

interface EvalStep {
  id?: string;
  name?: string;
  if?: unknown;
  run?: string;
  shell?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface EvalJob {
  if?: unknown;
  needs?: string | string[];
  uses?: string;
  steps?: EvalStep[];
}
interface Trigger {
  paths?: string[];
  'paths-ignore'?: string[];
}
interface EvalWorkflow {
  on: { pull_request?: Trigger | null; push?: Trigger | null };
  jobs: Record<string, EvalJob>;
}
interface Exception {
  readonly job: string;
  readonly step: EvalStep & { id: string };
}
interface Place {
  readonly job: string;
  readonly step?: { readonly index: number; readonly name?: string };
  readonly owner: EvalJob | EvalStep;
}

const EVAL_WORKFLOWS: { file: string; only?: string; allowed: Exception[] }[] = [
  { file: 'ci.yml', only: 'micro-eval', allowed: [] },
  {
    file: 'token-eval.yml',
    allowed: [
      {
        job: 'token-eval',
        step: {
          id: 'temp-tmpfs',
          name: 'Temp dir on tmpfs',
          if: "runner.os == 'Linux'",
          run: 'echo "TMPDIR=/dev/shm" >> "$GITHUB_ENV"',
        },
      },
      {
        job: 'token-eval',
        step: {
          id: 'temp-d-drive',
          name: 'Temp dir on the D drive',
          if: "runner.os == 'Windows'",
          run: '"TEMP=$env:RUNNER_TEMP" >> $env:GITHUB_ENV\n"TMP=$env:RUNNER_TEMP" >> $env:GITHUB_ENV\n',
        },
      },
    ],
  },
  { file: 'token-eval-hooks-windows.yml', allowed: [] },
];
const load = (file: string): EvalWorkflow => parse(readFileSync(join(WORKFLOWS, file), 'utf8'));

function reachable(jobs: Record<string, EvalJob>, from: string): string[] {
  const seen = [from];
  for (const name of seen) {
    for (const need of [jobs[name]?.needs ?? []].flat()) if (!seen.includes(need)) seen.push(need);
  }
  return seen;
}

const placesOf = (jobs: Record<string, EvalJob>, job: string): Place[] => [
  { job, owner: jobs[job] ?? {} },
  ...(jobs[job]?.steps ?? []).map((owner, index) => ({ job, step: { index, name: owner.name }, owner })),
];

const approves = (a: Exception, { job, step, owner }: Place): boolean =>
  step !== undefined && a.job === job && isDeepStrictEqual(a.step, owner);

const labelOf = ({ job, step }: Place): string =>
  step === undefined ? job : `${job} / step ${step.index + 1}${step.name === undefined ? '' : ` (${step.name})`}`;

function unreviewed(jobs: Record<string, EvalJob>, only: string | undefined, allowed: Exception[]): string[] {
  const names = only ? reachable(jobs, only) : Object.keys(jobs);
  return names
    .flatMap((job) => placesOf(jobs, job))
    .filter((place) => Object.hasOwn(place.owner, 'if') && !allowed.some((a) => approves(a, place)))
    .map((place) => `${labelOf(place)}: ${JSON.stringify(place.owner.if)}`);
}

function unpinned(jobs: Record<string, EvalJob>, allowed: Exception[]): string[] {
  return allowed.flatMap(({ job, step }) => {
    if (jobs[job] === undefined) return [`${job}: no such job`];
    const found = (jobs[job].steps ?? []).filter((s) => s.id === step.id);
    if (found.length !== 1) return [`${job} / id ${step.id}: found ${found.length} times, expected once`];
    if (isDeepStrictEqual(found[0], step)) return [];
    return [
      `${job} / id ${step.id}: differs from the approved step; approved ${JSON.stringify(step)}, actual ${JSON.stringify(found[0])}`,
    ];
  });
}

describe('the micro-eval job and both token-eval workflows', () => {
  it('runs on every PR and before every release: an armed PR runs micro-eval, and each release and night calls all three', () => {
    expect(LEGS.pull_request).toContain('micro-eval');
    const gates = [
      ['npm-publish.yml', 'publish'],
      ['release-rehearsal.yml', 'rehearse'],
      ['nightly.yml', 'notify'],
    ];
    for (const [file, gate] of gates) {
      const { jobs } = load(file);
      const called = reachable(jobs, gate).map((job) => jobs[job]?.uses);
      for (const { file: evalFile } of EVAL_WORKFLOWS) {
        expect(called, `${file} ${gate}`).toContain(`./${WORKFLOWS}/${evalFile}`);
      }
    }
  });

  it('never skips a change by path: no paths or paths-ignore filter under pull_request or push', () => {
    for (const { file } of EVAL_WORKFLOWS) {
      const { on } = load(file);
      for (const event of ['pull_request', 'push'] as const) {
        const filters = Object.keys(on[event] ?? {}).filter((key) => key === 'paths' || key === 'paths-ignore');
        expect(filters, `${file} ${event}`).toEqual([]);
      }
    }
  });

  it('runs every job whenever it runs: each if of a job, a step or a job it needs is on the allowed list', () => {
    for (const { file, only, allowed } of EVAL_WORKFLOWS) {
      const { jobs } = load(file);
      if (only) expect(Object.keys(jobs), file).toContain(only);
      const changed = unpinned(jobs, allowed);
      if (changed.length > 0) {
        expect.fail(`${file}: an approved step is missing, twice or changed: ${changed.join('; ')}`);
      }
      const found = unreviewed(jobs, only, allowed);
      if (found.length > 0) {
        expect.fail(
          `${file}: the condition ${found.join('; ')} is not on the allowed list of this test and needs review`,
        );
      }
    }
  });
});

describe('the allowed list of if conditions', () => {
  const jobsOf = (...lines: string[]): Record<string, EvalJob> => {
    const workflow: EvalWorkflow = parse(lines.join('\n'));
    return workflow.jobs;
  };
  const APPROVED = { id: 'temp', name: 'Temp', if: "runner.os == 'Linux'", run: 'echo hi' };
  const LINUX: Exception = { job: 'top', step: APPROVED };
  const tempStep = (...extra: string[]): string[] => [
    '      - id: temp',
    '        name: Temp',
    "        if: runner.os == 'Linux'",
    '        run: echo hi',
    ...extra,
  ];

  it('flags if: false, and any other value that is not a string, on a job or a step', () => {
    const jobs = jobsOf(
      'jobs:',
      '  a:',
      '    if: false',
      '    runs-on: u',
      '  b:',
      '    runs-on: u',
      '    steps:',
      '      - if: 0',
      '        run: x',
    );
    expect(unreviewed(jobs, undefined, [])).toEqual(['a: false', 'b / step 1: 0']);
  });

  it('flags a condition on a job two hops up the needs chain of the job it starts from', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      '    needs: mid',
      '  mid:',
      '    needs: [base]',
      '  base:',
      '    if: needs.x.outputs.run',
    );
    expect(unreviewed(jobs, 'top', [])).toEqual(['base: "needs.x.outputs.run"']);
  });

  it('accepts a step only when it equals the approved step, its job, id, condition and run text', () => {
    const jobs = jobsOf('jobs:', '  top:', '    steps:', ...tempStep());
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([]);
    expect(unpinned(jobs, [LINUX])).toEqual([]);
    const other = { ...LINUX, step: { ...APPROVED, if: "runner.os == 'linux'" } };
    expect(unreviewed(jobs, 'top', [other])).toEqual(['top / step 1 (Temp): "runner.os == \'Linux\'"']);
  });

  it('rejects the text of an exception on another step, another job or the job itself', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      "    if: runner.os == 'Linux'",
      '    steps:',
      ...tempStep(),
      '      - id: vitest',
      '        name: Vitest',
      "        if: runner.os == 'Linux'",
      '        run: echo hi',
      '  other:',
      '    steps:',
      ...tempStep(),
    );
    expect(unreviewed(jobs, undefined, [LINUX])).toEqual([
      'top: "runner.os == \'Linux\'"',
      'top / step 2 (Vitest): "runner.os == \'Linux\'"',
      'other / step 1 (Temp): "runner.os == \'Linux\'"',
    ]);
  });

  it('rejects a step that takes the name of an approved step, with or without an id of its own', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      '    steps:',
      ...tempStep(),
      '      - id: vitest',
      '        name: Temp',
      "        if: runner.os == 'Linux'",
      '        run: echo hi',
      '      - name: Temp',
      "        if: runner.os == 'Linux'",
      '        run: echo hi',
    );
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([
      'top / step 2 (Temp): "runner.os == \'Linux\'"',
      'top / step 3 (Temp): "runner.os == \'Linux\'"',
    ]);
  });

  it('approves no step without an id, as in the unnamed steps of micro-eval, and not the job itself', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      "    if: runner.os == 'Linux'",
      '    steps:',
      '      - run: npm ci',
      "        if: runner.os == 'Linux'",
      '      - run: npm run build',
    );
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([
      'top: "runner.os == \'Linux\'"',
      'top / step 1: "runner.os == \'Linux\'"',
    ]);
  });

  it.each([
    [
      'folds the test run into its run text',
      [...tempStep().slice(0, 3), '        run: |', '          echo hi', '          npm run test:eval'],
    ],
    ['gets a shell', tempStep('        shell: bash')],
    ['gets an env', tempStep('        env:', '          A: b')],
    ['is renamed', ['      - id: temp', '        name: Vitest', ...tempStep().slice(2)]],
    ['loses its condition', tempStep().filter((line) => !line.includes('if:'))],
  ])('names an approved step that %s, and fails the step it leaves unapproved', (_what, lines) => {
    const jobs = jobsOf('jobs:', '  top:', '    steps:', ...lines);
    expect(unpinned(jobs, [LINUX])).toEqual([expect.stringContaining('top / id temp: differs from the approved step')]);
    expect(unreviewed(jobs, 'top', [LINUX]).length).toBe(lines.some((line) => line.includes('if:')) ? 1 : 0);
  });

  it('shows the approved step and the actual step, each under its own label', () => {
    const jobs = jobsOf('jobs:', '  top:', '    steps:', ...tempStep('        shell: bash'));
    expect(unpinned(jobs, [LINUX])).toEqual([
      `top / id temp: differs from the approved step; approved ${JSON.stringify(APPROVED)}, actual ${JSON.stringify({ ...APPROVED, shell: 'bash' })}`,
    ]);
  });

  it('pins a step that uses an action to its with values', () => {
    const cache: Exception = {
      job: 'top',
      step: { id: 'c', if: "runner.os == 'Linux'", uses: 'actions/cache@abc', with: { path: 'a' } },
    };
    const lines = (path: string): string[] => [
      'jobs:',
      '  top:',
      '    steps:',
      '      - id: c',
      "        if: runner.os == 'Linux'",
      '        uses: actions/cache@abc',
      '        with:',
      `          path: ${path}`,
    ];
    expect(unpinned(jobsOf(...lines('a')), [cache])).toEqual([]);
    expect(unpinned(jobsOf(...lines('b')), [cache])).toEqual([
      expect.stringContaining('top / id c: differs from the approved step'),
    ]);
  });

  it('fails when an approved step id is missing, appears twice or sits in a job that is not there', () => {
    const once = jobsOf('jobs:', '  top:', '    steps:', ...tempStep());
    const twice = jobsOf('jobs:', '  top:', '    steps:', ...tempStep(), ...tempStep());
    const none = jobsOf('jobs:', '  top:', '    steps:', '      - name: temp');
    expect(unpinned(once, [LINUX])).toEqual([]);
    expect(unpinned(twice, [LINUX])).toEqual(['top / id temp: found 2 times, expected once']);
    expect(unpinned(none, [LINUX])).toEqual(['top / id temp: found 0 times, expected once']);
    expect(unpinned(once, [{ ...LINUX, job: 'gone' }])).toEqual(['gone: no such job']);
  });
});
