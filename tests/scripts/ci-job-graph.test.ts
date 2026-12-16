import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { LEGS } from '../../scripts/ci/ci-gate.mjs';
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
  it('lists the legs of ci.yml that run for certain in a pull_request, the event the lander runs it as', () => {
    expect(LEGS.pull_request).toEqual(certain(eventJobs('.', 'ci.yml', 'pull_request')));
  });

  it('lists the legs of ci.yml that run for certain when GitHub runs it, called or by hand, for the ci-ok gate', () => {
    expect(LEGS.other).toEqual(certain(jobGraph('.').workflow_call?.['ci.yml']));
    expect(LEGS.other).toEqual(certain(eventJobs('.', 'ci.yml', 'workflow_dispatch')));
  });
});

describe('the GitHub workflows', () => {
  it('run no job on a pull request or a push to master, since the lander tests each PR', () => {
    const graph = jobGraph('.');
    expect(graph.pull_request).toEqual({});
    expect(graph.push_master).toEqual({});
  });
});

describe('package.json build:dist', () => {
  it('is npm run build without the CLI start check, so a CI job that skips the check tests the same dist', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(`${scripts['build:dist']} && node scripts/checks/check-cli-start.mjs`).toBe(scripts.build);
  });
});
