import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

interface HarnessCase {
  readonly file: string;
  readonly title: string;
}
interface HooksWorkflow {
  on: { pull_request: { paths: string[] } };
  jobs: { harness: { steps: { run?: string }[] } };
}

const cases: HarnessCase[] = JSON.parse(readFileSync('scripts/ci/hook-harness-cases.json', 'utf8'));
const workflow: HooksWorkflow = parse(readFileSync('.github/workflows/token-eval-hooks-windows.yml', 'utf8'));

describe('the Windows hook lane of a PR', () => {
  it('runs a short list of cases, each named by a title that one test of its file carries', () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.length).toBeLessThanOrEqual(4);
    for (const { file, title } of cases) {
      const titles = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /^\s*it(?:\.\w+)?\(\s*['"`]/.test(line) && line.includes(title));
      expect(titles, `${file}: ${title}`).toHaveLength(1);
    }
  });

  it('starts the harness through the script that reads that list, and through no whole-project run', () => {
    const runs = workflow.jobs.harness.steps.map((step) => step.run ?? '');
    expect(runs).toContain('node scripts/ci/hook-harness.mjs');
    expect(runs.join('\n')).not.toMatch(/token-eval-shard|--project|vitest/);
  });

  it('starts on a change to each place the hooks are installed, to its runner and its case list', () => {
    const { paths } = workflow.on.pull_request;
    for (const path of [
      'src/surface/hooks-install/**',
      'src/surface/cli/init.ts',
      'src/surface/cli/hook.ts',
      'src/surface/cli/hook-runtime.ts',
      'src/surface/cli/hooks/**',
      'src/entry/json-hooks.ts',
      'scripts/ci/hook-harness.mjs',
      'scripts/ci/hook-harness-cases.json',
      '.github/workflows/token-eval-hooks-windows.yml',
    ]) {
      expect(paths, path).toContain(path);
    }
  });
});
