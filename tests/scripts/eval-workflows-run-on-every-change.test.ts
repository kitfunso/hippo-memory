import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const WORKFLOWS = '.github/workflows';

interface EvalStep {
  name?: string;
  if?: unknown;
}
interface EvalJob {
  if?: unknown;
  needs?: string | string[];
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
  readonly step?: string;
  readonly condition: unknown;
}

const EVAL_WORKFLOWS: { file: string; only?: string; allowed: Exception[] }[] = [
  { file: 'ci.yml', only: 'micro-eval', allowed: [] },
  {
    file: 'token-eval.yml',
    allowed: [
      { job: 'token-eval', step: 'Temp dir on tmpfs', condition: "runner.os == 'Linux'" },
      { job: 'token-eval', step: 'Temp dir on the D drive', condition: "runner.os == 'Windows'" },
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

function unreviewed(jobs: Record<string, EvalJob>, only: string | undefined, allowed: Exception[]): string[] {
  const names = only ? reachable(jobs, only) : Object.keys(jobs);
  return names.flatMap((job) => {
    const places: { step?: string; owner: EvalJob | EvalStep }[] = [
      { owner: jobs[job] ?? {} },
      ...(jobs[job]?.steps ?? []).map((step) => ({ step: step.name, owner: step })),
    ];
    return places
      .filter(
        ({ step, owner }) =>
          Object.hasOwn(owner, 'if') &&
          !allowed.some((a) => a.job === job && a.step === step && Object.is(a.condition, owner.if)),
      )
      .map(({ step, owner }) => `${job}${step === undefined ? '' : ` / ${step}`}: ${JSON.stringify(owner.if)}`);
  });
}

describe('the micro-eval job and both token-eval workflows', () => {
  it('starts on every change: no paths or paths-ignore filter under pull_request or push', () => {
    for (const { file } of EVAL_WORKFLOWS) {
      const { on } = load(file);
      for (const event of ['pull_request', 'push'] as const) {
        const filters = Object.keys(on[event] ?? {}).filter((key) => key === 'paths' || key === 'paths-ignore');
        expect(filters, `${file} ${event}`).toEqual([]);
      }
    }
  });

  it('runs every job on every change: each if of a job, a step or a job it needs is on the allowed list', () => {
    for (const { file, only, allowed } of EVAL_WORKFLOWS) {
      const { jobs } = load(file);
      if (only) expect(Object.keys(jobs), file).toContain(only);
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
  const jobsOf = (text: string): Record<string, EvalJob> => {
    const workflow: EvalWorkflow = parse(text);
    return workflow.jobs;
  };
  const LINUX: Exception = { job: 'top', step: 'Temp', condition: "runner.os == 'Linux'" };

  it('flags if: false, and any other value that is not a string, on a job or a step', () => {
    const jobs = jobsOf(
      [
        'jobs:',
        '  a:',
        '    if: false',
        '    runs-on: u',
        '  b:',
        '    runs-on: u',
        '    steps:',
        '      - if: 0',
        '        run: x',
      ].join('\n'),
    );
    expect(unreviewed(jobs, undefined, [])).toEqual(['a: false', 'b: 0']);
  });

  it('flags a condition on a job two hops up the needs chain of the job it starts from', () => {
    const jobs = jobsOf(
      [
        'jobs:',
        '  top:',
        '    needs: mid',
        '  mid:',
        '    needs: [base]',
        '  base:',
        '    if: needs.x.outputs.run',
      ].join('\n'),
    );
    expect(unreviewed(jobs, 'top', [])).toEqual(['base: "needs.x.outputs.run"']);
  });

  it('accepts a condition only at its exact job, step and text', () => {
    const jobs = jobsOf(
      ['jobs:', '  top:', '    steps:', '      - name: Temp', "        if: runner.os == 'Linux'"].join('\n'),
    );
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([]);
    expect(unreviewed(jobs, 'top', [{ ...LINUX, condition: "runner.os == 'linux'" }])).toEqual([
      'top / Temp: "runner.os == \'Linux\'"',
    ]);
  });

  it('rejects the text of an exception on another step, another job or the job itself', () => {
    const jobs = jobsOf(
      [
        'jobs:',
        '  top:',
        "    if: runner.os == 'Linux'",
        '    steps:',
        '      - name: Temp',
        "        if: runner.os == 'Linux'",
        '      - name: Vitest',
        "        if: runner.os == 'Linux'",
        '  other:',
        '    steps:',
        '      - name: Temp',
        "        if: runner.os == 'Linux'",
      ].join('\n'),
    );
    expect(unreviewed(jobs, undefined, [LINUX])).toEqual([
      'top: "runner.os == \'Linux\'"',
      'top / Vitest: "runner.os == \'Linux\'"',
      'other / Temp: "runner.os == \'Linux\'"',
    ]);
  });
});
