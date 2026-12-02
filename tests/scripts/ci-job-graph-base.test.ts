import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobGraph } from '../../scripts/ci/job-graph.mjs';

describe('a matrix that names the base branch of a PR', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'job-graph-base-'));
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    const job = (id: string, base: string): string[] => [
      `  ${id}:`,
      '    runs-on: u',
      '    strategy:',
      '      matrix:',
      `        to: \${{ fromJSON(github.event_name == 'pull_request' && github.base_ref == '${base}' && '["${base}"]' || '["other"]') }}`,
    ];
    writeFileSync(
      join(root, '.github', 'workflows', 'gate.yml'),
      [
        'on:',
        '  pull_request:',
        '  push:',
        'jobs:',
        ...job('into-master', 'master'),
        ...job('into-next', 'next'),
        '',
      ].join('\n'),
    );
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads a PR as a PR into master, and every other event as not a PR', () => {
    expect(jobGraph(root).pull_request['gate.yml']).toEqual(['into-master (master)', 'into-next (other)']);
    expect(jobGraph(root).push_master['gate.yml']).toEqual(['into-master (other)', 'into-next (other)']);
  });
});
