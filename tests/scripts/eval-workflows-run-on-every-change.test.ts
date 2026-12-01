import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const WORKFLOWS = '.github/workflows';

interface EvalJob {
  if?: unknown;
  needs?: string | string[];
  steps?: { if?: unknown }[];
}
interface Trigger {
  paths?: string[];
  'paths-ignore'?: string[];
}
interface EvalWorkflow {
  on: { pull_request?: Trigger | null; push?: Trigger | null };
  jobs: Record<string, EvalJob>;
}

const EVAL_WORKFLOWS: { file: string; only?: string; allowed: unknown[] }[] = [
  { file: 'ci.yml', only: 'micro-eval', allowed: [] },
  { file: 'token-eval.yml', allowed: ["runner.os == 'Linux'", "runner.os == 'Windows'"] },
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

function unreviewed(jobs: Record<string, EvalJob>, only: string | undefined, allowed: unknown[]): string[] {
  const names = only ? reachable(jobs, only) : Object.keys(jobs);
  return names.flatMap((name) =>
    [jobs[name], ...(jobs[name]?.steps ?? [])]
      .filter((owner) => owner !== undefined && Object.hasOwn(owner, 'if') && !allowed.includes(owner.if))
      .map((owner) => `${name}: ${JSON.stringify(owner?.if)}`),
  );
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

  it('accepts only the exact value on the list, and a job outside the needs chain is not read', () => {
    const jobs = jobsOf(['jobs:', '  top:', "    if: runner.os == 'Linux'", '  other:', '    if: false'].join('\n'));
    expect(unreviewed(jobs, 'top', ["runner.os == 'Linux'"])).toEqual([]);
    expect(unreviewed(jobs, 'top', ["runner.os == 'linux'"])).toEqual(['top: "runner.os == \'Linux\'"']);
  });
});
