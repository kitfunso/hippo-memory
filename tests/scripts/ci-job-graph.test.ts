import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { JOBS, LEGS, gateProblems } from '../../scripts/ci/ci-gate.mjs';
import { eventJobs, jobGraph } from '../../scripts/ci/job-graph.mjs';

const baseOf = (name: string): string => name.replace(/\?$/, '').replace(/ \([^()]*\)$/, '');
const certain = (names: readonly string[] = []): string[] =>
  names.filter((name) => !name.endsWith('?') && baseOf(name) !== 'ci-ok');

describe('scripts/ci/full-matrix.json', () => {
  const contract: Record<string, string[]> = JSON.parse(readFileSync('scripts/ci/full-matrix.json', 'utf8'));
  const rehearsal = contract['release-rehearsal.yml'] ?? [];

  it('agrees with what the workflow files resolve for a tag, so a change to either side fails here', () => {
    expect(jobGraph('.').tag['release-rehearsal.yml']).toEqual(rehearsal);
  });
});

describe('scripts/ci/ci-legs.json', () => {
  it('lists the legs of ci.yml that run for certain in a pull_request, for the ci-ok gate of a PR', () => {
    expect(LEGS.pull_request).toEqual(certain(eventJobs('.', 'ci.yml', 'pull_request')));
  });

  it('lists the legs of ci.yml that run for certain in any other event, called or by hand, for the ci-ok gate', () => {
    expect(LEGS.other).toEqual(certain(jobGraph('.').workflow_call?.['ci.yml']));
    expect(LEGS.other).toEqual(certain(eventJobs('.', 'ci.yml', 'workflow_dispatch')));
  });
});

describe('the GitHub workflows', () => {
  it('run the PR legs of ci.yml only on an armed pull request, and no job on a push to master', () => {
    const graph = jobGraph('.');
    expect(graph.pull_request).toEqual({ 'pr.yml': [...LEGS.pull_request, 'ci-ok'].map((leg) => `ci / ${leg}?`) });
    expect(graph.push_master).toEqual({});
  });
});

describe('the ci-ok gate', () => {
  const skipping = (id: string) =>
    Object.fromEntries(JOBS.map((job) => [job, { result: job === id ? 'skipped' : 'success' }]));
  const skipIsRefused = (id: string, event: string) => gateProblems(skipping(id), event).length === 1;

  it('refuses a skipped leg in the event that needs it and allows it in the other', () => {
    expect(JOBS.filter((id) => !skipIsRefused(id, 'pull_request'))).toEqual(['suite']);
    expect(JOBS.filter((id) => !skipIsRefused(id, 'push'))).toEqual([
      'windows-pr',
      'windows-pr-2',
      'website',
      'gitleaks',
    ]);
  });
});

describe('package.json build:dist', () => {
  it('is npm run build without the CLI start check, so a CI job that skips the check tests the same dist', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(`${scripts['build:dist']} && node scripts/checks/check-cli-start.mjs`).toBe(scripts.build);
  });
});
