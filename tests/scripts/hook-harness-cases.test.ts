import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { ignoredBy } from '../../scripts/ci/skip-paths.mjs';

interface HarnessCase {
  readonly file: string;
  readonly title: string;
}
interface HooksWorkflow {
  on: { pull_request: { 'paths-ignore': string[] } };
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
        .filter((line) => /^\s*it(?:\.\w+(?:\([^)]*\))?)?\(\s*['"`]/.test(line) && line.includes(title));
      expect(titles, `${file}: ${title}`).toHaveLength(1);
    }
  });

  it('runs the two Windows-only cases of the homes test, which a Linux run skips', () => {
    const titles = cases.map((c) => c.title);
    expect(titles).toContain(
      'A2 on win32: drops repo pieces whatever the case of their names, as NTFS and Git for Windows read them',
    );
    expect(titles).toContain('hippo.cmd keeps its fake HOME to itself when called inside a longer cmd script');
  });

  it('starts the harness through the script that reads that list, and through no whole-project run', () => {
    const runs = workflow.jobs.harness.steps.map((step) => step.run ?? '');
    expect(runs).toContain('node scripts/ci/hook-harness.mjs');
    expect(runs.join('\n')).not.toMatch(/token-eval-shard|--project|vitest/);
  });

  it('starts on a change to src, which the built CLI loads, to its runner and its case list', () => {
    const ignored = workflow.on.pull_request['paths-ignore'];
    for (const path of [
      'src/surface/cli/init.ts',
      'scripts/ci/hook-harness.mjs',
      'scripts/ci/hook-harness-cases.json',
      '.github/workflows/token-eval-hooks-windows.yml',
    ]) {
      expect(ignoredBy(ignored, path), path).toBe(false);
    }
  });
});
