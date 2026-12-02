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
    const job = (id: string, event: string, base: string, label: string): string[] => [
      `  ${id}:`,
      '    runs-on: u',
      '    strategy:',
      '      matrix:',
      `        to: \${{ fromJSON(github.event_name == '${event}' && github.base_ref == '${base}' && '["${label}"]' || '["other"]') }}`,
    ];
    writeFileSync(
      join(root, '.github', 'workflows', 'gate.yml'),
      [
        'on:',
        '  pull_request:',
        '  push:',
        'jobs:',
        ...job('into-master', 'pull_request', 'master', 'master'),
        ...job('into-next', 'pull_request', 'next', 'next'),
        ...job('push-no-base', 'push', '', 'none'),
        ...job('push-master', 'push', 'master', 'master'),
        '',
      ].join('\n'),
    );
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads a PR as a PR into master, and every other event as one with no base branch', () => {
    expect(jobGraph(root).pull_request['gate.yml']).toEqual([
      'into-master (master)',
      'into-next (other)',
      'push-no-base (other)',
      'push-master (other)',
    ]);
    expect(jobGraph(root).push_master['gate.yml']).toEqual([
      'into-master (other)',
      'into-next (other)',
      'push-no-base (none)',
      'push-master (other)',
    ]);
  });
});
