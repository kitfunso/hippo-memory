import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const WORKFLOWS = '.github/workflows';

interface EvalStep {
  id?: string;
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
interface Place {
  readonly job: string;
  readonly step?: { readonly index: number; readonly id?: string; readonly name?: string };
  readonly owner: EvalJob | EvalStep;
}

const EVAL_WORKFLOWS: { file: string; only?: string; allowed: Exception[] }[] = [
  { file: 'ci.yml', only: 'micro-eval', allowed: [] },
  {
    file: 'token-eval.yml',
    allowed: [
      { job: 'token-eval', step: 'temp-tmpfs', condition: "runner.os == 'Linux'" },
      { job: 'token-eval', step: 'temp-d-drive', condition: "runner.os == 'Windows'" },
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
  ...(jobs[job]?.steps ?? []).map((owner, index) => ({
    job,
    step: { index, id: owner.id, name: owner.name },
    owner,
  })),
];

const approves = (a: Exception, { job, step, owner }: Place): boolean =>
  a.job === job &&
  Object.is(a.condition, owner.if) &&
  (step === undefined ? a.step === undefined : a.step !== undefined && a.step === step.id);

const labelOf = ({ job, step }: Place): string =>
  step === undefined ? job : `${job} / step ${step.index + 1}${step.name === undefined ? '' : ` (${step.name})`}`;

function unreviewed(jobs: Record<string, EvalJob>, only: string | undefined, allowed: Exception[]): string[] {
  const names = only ? reachable(jobs, only) : Object.keys(jobs);
  return names
    .flatMap((job) => placesOf(jobs, job))
    .filter((place) => Object.hasOwn(place.owner, 'if') && !allowed.some((a) => approves(a, place)))
    .map((place) => `${labelOf(place)}: ${JSON.stringify(place.owner.if)}`);
}

function unanchored(jobs: Record<string, EvalJob>, allowed: Exception[]): string[] {
  return allowed.flatMap((a) => {
    if (jobs[a.job] === undefined) return [`${a.job}: no such job`];
    if (a.step === undefined) return [];
    const found = (jobs[a.job].steps ?? []).filter((step) => step.id === a.step).length;
    return found === 1 ? [] : [`${a.job} / id ${a.step}: found ${found} times, expected once`];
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
      expect(unanchored(jobs, allowed), `${file}: an allowed step id is missing or appears twice`).toEqual([]);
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
  const LINUX: Exception = { job: 'top', step: 'temp', condition: "runner.os == 'Linux'" };
  const JOB_LINUX: Exception = { job: 'top', condition: "runner.os == 'Linux'" };
  const IF_LINUX = "        if: runner.os == 'Linux'";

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

  it('accepts a condition only at its exact job, step id and text', () => {
    const jobs = jobsOf('jobs:', '  top:', '    steps:', '      - id: temp', '        name: Temp', IF_LINUX);
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([]);
    expect(unreviewed(jobs, 'top', [{ ...LINUX, condition: "runner.os == 'linux'" }])).toEqual([
      'top / step 1 (Temp): "runner.os == \'Linux\'"',
    ]);
  });

  it('rejects the text of an exception on another step, another job or the job itself', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      "    if: runner.os == 'Linux'",
      '    steps:',
      '      - id: temp',
      '        name: Temp',
      IF_LINUX,
      '      - id: vitest',
      '        name: Vitest',
      IF_LINUX,
      '  other:',
      '    steps:',
      '      - id: temp',
      '        name: Temp',
      IF_LINUX,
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
      '      - id: temp',
      '        name: Temp',
      IF_LINUX,
      '      - id: vitest',
      '        name: Temp',
      IF_LINUX,
      '      - name: Temp',
      IF_LINUX,
    );
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([
      'top / step 2 (Temp): "runner.os == \'Linux\'"',
      'top / step 3 (Temp): "runner.os == \'Linux\'"',
    ]);
  });

  it('does not let an exception for a job approve a step without an id, as in the unnamed steps of micro-eval', () => {
    const jobs = jobsOf(
      'jobs:',
      '  top:',
      "    if: runner.os == 'Linux'",
      '    steps:',
      '      - run: npm ci',
      IF_LINUX,
      '      - run: npm run build',
    );
    expect(unreviewed(jobs, 'top', [JOB_LINUX])).toEqual(['top / step 1: "runner.os == \'Linux\'"']);
    expect(unreviewed(jobs, 'top', [LINUX])).toEqual([
      'top: "runner.os == \'Linux\'"',
      'top / step 1: "runner.os == \'Linux\'"',
    ]);
  });

  it('fails when an approved step id is missing, appears twice or sits in a job that is not there', () => {
    const once = jobsOf('jobs:', '  top:', '    steps:', '      - id: temp');
    const twice = jobsOf('jobs:', '  top:', '    steps:', '      - id: temp', '      - id: temp');
    const none = jobsOf('jobs:', '  top:', '    steps:', '      - name: temp');
    expect(unanchored(once, [LINUX])).toEqual([]);
    expect(unanchored(twice, [LINUX])).toEqual(['top / id temp: found 2 times, expected once']);
    expect(unanchored(none, [LINUX])).toEqual(['top / id temp: found 0 times, expected once']);
    expect(unanchored(once, [{ ...LINUX, job: 'gone' }])).toEqual(['gone: no such job']);
  });
});
