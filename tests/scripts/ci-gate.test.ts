import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { SKIPPABLE, gateProblems } from '../../scripts/ci/ci-gate.mjs';
import { jobGraph } from '../../scripts/ci/job-graph.mjs';

interface CiJob {
  needs?: string | string[];
  if?: string;
}

const workflow: { jobs: Record<string, CiJob> } = parseDocument(
  readFileSync('.github/workflows/ci.yml', 'utf8'),
).toJS();
const jobs = workflow.jobs;
const others = Object.keys(jobs).filter((id) => id !== 'ci-ok');
const idOf = (name: string): string => name.replace(/\?$/, '').replace(/ \(.*\)$/, '');
const allPass = Object.fromEntries(others.map((id) => [id, { result: 'success' }]));

function notCertain(names: readonly string[]): string[] {
  const certain = new Set(names.filter((name) => !name.endsWith('?')).map(idOf));
  return others.filter((id) => !certain.has(id)).sort();
}

describe('ci-ok job', () => {
  it('needs every other ci.yml job and runs even when one fails', () => {
    expect([jobs['ci-ok']?.needs ?? []].flat().sort()).toEqual([...others].sort());
    expect(jobs['ci-ok']?.if).toBe('always()');
  });

  it('permits a skip only where the job graph says the job is absent or conditional', () => {
    const graph = jobGraph('.');
    expect([...SKIPPABLE.pull_request].sort()).toEqual(notCertain(graph.pull_request['ci.yml']));
    expect([...SKIPPABLE.other].sort()).toEqual(notCertain(graph.push_master['ci.yml']));
  });
});

describe('gateProblems', () => {
  it('passes when every job succeeded', () => {
    expect(gateProblems(allPass, 'pull_request')).toEqual([]);
    expect(gateProblems(allPass, 'push')).toEqual([]);
  });

  it('passes the skips each event permits', () => {
    const pr = {
      ...allPass,
      'micro-eval': { result: 'skipped' },
      'node-floor': { result: 'skipped' },
      suite: { result: 'skipped' },
    };
    expect(gateProblems(pr, 'pull_request')).toEqual([]);
    expect(gateProblems({ ...allPass, 'windows-pr': { result: 'skipped' } }, 'schedule')).toEqual([]);
  });

  it('fails a failed, cancelled, unknown or missing result', () => {
    const needs = {
      ...allPass,
      checks: { result: 'failure' },
      test: { result: 'cancelled' },
      coverage: { result: 'neutral' },
      ui: {},
    };
    expect(gateProblems(needs, 'pull_request')).toEqual([
      "checks ended failure; open that job's log",
      "test ended cancelled; open that job's log",
      "coverage ended neutral; open that job's log",
      "ui ended with no result; open that job's log",
    ]);
  });

  it('fails a skip the event does not permit', () => {
    expect(gateProblems({ ...allPass, test: { result: 'skipped' } }, 'pull_request')).toEqual([
      "test ended skipped; open that job's log",
    ]);
    expect(gateProblems({ ...allPass, suite: { result: 'skipped' } }, 'push')).toEqual([
      "suite ended skipped; open that job's log",
    ]);
    expect(gateProblems({ ...allPass, 'windows-pr': { result: 'skipped' } }, 'pull_request')).toEqual([
      "windows-pr ended skipped; open that job's log",
    ]);
  });

  it('fails when NEEDS holds no job', () => {
    expect(gateProblems({}, 'pull_request')).toEqual([
      'NEEDS holds no job; set NEEDS: ${{ toJSON(needs) }} on the ci-gate step',
    ]);
  });
});
