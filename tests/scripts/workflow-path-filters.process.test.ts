import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { buildInputs, closureOf, microEvalTrace } from '../../scripts/ci/micro-eval-trace.mjs';
import { SKIP_PATHS, ignoredBy, isSkipped } from '../../scripts/ci/skip-paths.mjs';
import { distModulesLoaded } from '../../scripts/lib/cli-load-trace.mjs';
import { EVAL_TESTS } from '../../scripts/lib/test-classes.mjs';

interface Workflow {
  readonly on: {
    readonly pull_request: { readonly paths?: readonly string[]; readonly 'paths-ignore'?: readonly string[] };
  };
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly { readonly run?: string }[] }>>;
}
interface Manifest {
  readonly scripts: Readonly<Record<string, string>>;
}
interface HarnessCase {
  readonly file: string;
}
interface CliRun {
  readonly name: string;
  readonly args: readonly string[];
}

const FILTERED = ['token-eval.yml', 'token-eval-hooks-windows.yml'];
const EVAL_CONFIG = 'vitest.eval.config.ts';
const HARNESS = 'scripts/ci/hook-harness.mjs';
const CLI = 'bin/hippo.js';
const FAKE_CLAUDE = 'tests/fixtures/fake-claude.mjs';
const BUILD = 'npm run build';
const CLI_RUNS: readonly CliRun[] = [
  { name: 'init', args: ['init', '--no-schedule'] },
  { name: 'import', args: ['import', '--agents'] },
  { name: 'context', args: ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'] },
];

const CODEX_FILES = [
  'shared/aliased-type.ts',
  'ui/package.json',
  'bench/shared.json',
  'bench/shared/index.js',
  'tests/scripts/second.test.mjs',
  'VERSION',
];
const SKIPPED_FILES = [
  'docs/plans/2026-12-01-plan.md',
  'docs/decisions/nested/a-decision.md',
  'changelog.d/ci-neon-coverage.md',
  'README.md',
  'CHANGELOG.md',
  'website/src/index.html',
];

const workflowOf = (name: string): Workflow => parse(readFileSync(`.github/workflows/${name}`, 'utf8'));

const ignoreListOf = (workflow: Workflow): readonly string[] => workflow.on.pull_request['paths-ignore'] ?? [];

const ignoredFilesOf = (workflow: Workflow, files: readonly string[]): string[] =>
  files.filter((file) => ignoredBy(ignoreListOf(workflow), file));

const commandsOf = (workflow: Workflow): string[] =>
  Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .flatMap((step) => (step.run ?? '').split('\n'))
    .map((line) => line.trim())
    .filter(Boolean);

function entriesOf(commands: readonly string[]): string[] {
  const manifest: Manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const harnessCases: HarnessCase[] = JSON.parse(readFileSync('scripts/ci/hook-harness-cases.json', 'utf8'));
  const entries = new Set<string>();
  for (const command of commands) {
    const script = /^npm run (\S+)/.exec(command);
    const text = script ? (manifest.scripts[script[1] ?? ''] ?? '') : command;
    const file = /^node (?:--\S+ )*(\S+\.mjs)\b/.exec(text)?.[1];
    const config = /--config (\S+)/.exec(text)?.[1];
    if (file) entries.add(file);
    if (config) entries.add(config);
  }
  if (commands.includes(BUILD)) buildInputs('.').files.forEach((file) => entries.add(file));
  if (entries.has(EVAL_CONFIG)) EVAL_TESTS.forEach((test) => entries.add(test));
  if (entries.has(HARNESS)) harnessCases.forEach((c) => entries.add(c.file));
  if (entries.has(EVAL_CONFIG) || entries.has(HARNESS)) entries.add(FAKE_CLAUDE);
  return [...entries];
}

const loadedFiles = (entries: readonly string[]): string[] =>
  closureOf('.', entries, { dist: true, into: (file) => file !== CLI });

const sourceOf = (distFile: string): string => `src/${distFile.slice('dist/'.length).replace(/\.js$/, '.ts')}`;

function cliEnv(home: string): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('HIPPO_'));
  return {
    ...Object.fromEntries(inherited),
    HOME: home,
    USERPROFILE: home,
    HIPPO_SKIP_SCHEDULE: '1',
    HIPPO_SKIP_EMBEDDER_INSTALL: '1',
  };
}

const loadedByRun = new Map<string, string[]>();

async function sourcesLoadedBy(run: CliRun): Promise<string[]> {
  const known = loadedByRun.get(run.name);
  if (known) return known;
  const scratch = mkdtempSync(join(tmpdir(), 'path-filters-'));
  try {
    const [home, repo] = [join(scratch, 'home'), join(scratch, 'repo')];
    mkdirSync(home);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const files = (await distModulesLoaded(run.args, { env: cliEnv(home), cwd: repo })).map(sourceOf);
    loadedByRun.set(run.name, files);
    return files;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe.each(FILTERED)('the filter of %s', (name) => {
  const workflow = workflowOf(name);
  const entries = entriesOf(commandsOf(workflow));
  const loaded = loadedFiles(entries);
  const ignored = (files: readonly string[]) => ignoredFilesOf(workflow, files);

  it('is the shared skip list, with no paths list beside it', () => {
    expect(workflow.on.pull_request.paths).toBeUndefined();
    expect(ignoreListOf(workflow)).toEqual(SKIP_PATHS);
  });

  it('starts from the files the job runs: its scripts, its config, its test files and what its build reads', () => {
    expect(entries.length).toBeGreaterThan(1);
    expect(loaded.length).toBeGreaterThan(entries.length);
    expect(loaded).toContain('scripts/token-eval/arms.mjs');
    expect(buildInputs('.').untraced).toEqual([]);
    expect(loaded).toEqual(
      expect.arrayContaining([
        'package.json',
        'tsconfig.json',
        'tsconfig.benchmarks.json',
        'tsconfig.extensions.json',
        'extensions/openclaw-plugin/package.json',
        'scripts/checks/check-cli-start.mjs',
        'scripts/lib/cli-load-trace.mjs',
        'bin/hippo.js',
      ]),
    );
  });

  it('ignores no file those files load', () => {
    expect(ignored(loaded)).toEqual([]);
  });

  it.each(CLI_RUNS)('ignores no src file that the built `hippo $name` loads', async (run) => {
    const files = await sourcesLoadedBy(run);
    expect(files).toContain('src/cli.ts');
    expect(files.filter((file) => !existsSync(file))).toEqual([]);
    expect(ignored(files)).toEqual([]);
    if (run.name === 'init' || run.name === 'import') expect(files).toContain('src/base/util/agent-homes.ts');
  });

  it('ignores a docs, changelog, root markdown or website change and runs for the files the build and the tests can read', () => {
    expect(ignored(SKIPPED_FILES)).toEqual(SKIPPED_FILES);
    expect(ignored(CODEX_FILES)).toEqual([]);
  });
});

describe('the micro-eval job', () => {
  const trace = microEvalTrace('.');

  it('reads only commands the trace follows, and files the skip list ignores none of', () => {
    expect(trace.untraced).toEqual([]);
    expect(trace.files).toEqual(
      expect.arrayContaining([
        'benchmarks/micro/run.py',
        'tests/embeddings/local-cache.process.test.ts',
        'package.json',
        'extensions/openclaw-plugin/package.json',
        'scripts/lib/cli-load-trace.mjs',
        'bin/hippo.js',
      ]),
    );
    expect(trace.files.filter(isSkipped)).toEqual([]);
  });

  it('runs for a change to each file the static trace cannot see and skips a docs change', () => {
    expect(CODEX_FILES.filter(isSkipped)).toEqual([]);
    expect(SKIPPED_FILES.filter((file) => !isSkipped(file))).toEqual([]);
  });
});

it('runs the Windows hooks workflow for a change to src/base/util/agent-homes.ts, which the built init and import load', () => {
  expect(ignoredFilesOf(workflowOf('token-eval-hooks-windows.yml'), ['src/base/util/agent-homes.ts'])).toEqual([]);
});
