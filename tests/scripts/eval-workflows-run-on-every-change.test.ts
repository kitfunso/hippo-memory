import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';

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
