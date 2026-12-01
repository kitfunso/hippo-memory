import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const WORKFLOWS = '.github/workflows';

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

const EVAL_WORKFLOWS: { file: string; only?: string; allowed: string[] }[] = [
  { file: 'ci.yml', only: 'micro-eval', allowed: [] },
  { file: 'token-eval.yml', allowed: ["runner.os == 'Linux'", "runner.os == 'Windows'"] },
  { file: 'token-eval-hooks-windows.yml', allowed: [] },
];
const load = (file: string): EvalWorkflow => parse(readFileSync(join(WORKFLOWS, file), 'utf8'));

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

  it('runs every job on every change: each if of a job, a step or a needed job is on the allowed list', () => {
    for (const { file, only, allowed } of EVAL_WORKFLOWS) {
      const { jobs } = load(file);
      if (only) expect(Object.keys(jobs), file).toContain(only);
      const names = only ? [only, ...[jobs[only]?.needs ?? []].flat()] : Object.keys(jobs);
      for (const name of names) {
        const conditions = [jobs[name]?.if, ...(jobs[name]?.steps ?? []).map((step) => step.if)];
        for (const condition of conditions.filter((found) => found !== undefined)) {
          const why = `${file} ${name}: the condition \`${condition}\` is not on the allowed list of this test and needs review`;
          expect(allowed, why).toContain(condition);
        }
      }
    }
  });
});
