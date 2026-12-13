import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { LEGS } from '../../scripts/ci/ci-gate.mjs';
import { jobGraph } from '../../scripts/ci/job-graph.mjs';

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
  it('lists each leg of ci.yml that the job graph runs for certain in each event the ci-ok gate judges', () => {
    const graph = jobGraph('.');
    expect(LEGS.pull_request).toEqual(certain(graph.pull_request?.['ci.yml']));
    expect(LEGS.other).toEqual(certain(graph.push_master?.['ci.yml']));
    expect(LEGS.other).toEqual(certain(graph.workflow_call?.['ci.yml']));
  });
});

describe('package.json build:dist', () => {
  it('is npm run build without the CLI start check, so a CI job that skips the check tests the same dist', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(`${scripts['build:dist']} && node scripts/checks/check-cli-start.mjs`).toBe(scripts.build);
  });
});
