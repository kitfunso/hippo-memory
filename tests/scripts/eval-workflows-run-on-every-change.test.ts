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

const EVAL_WORKFLOWS: { file: string; only?: string }[] = [
  { file: 'ci.yml', only: 'micro-eval' },
  { file: 'token-eval.yml' },
  { file: 'token-eval-hooks-windows.yml' },
];
const READS_CHANGES = /needs\.|steps\.|changed|diff|files|paths|retrieval/i;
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
