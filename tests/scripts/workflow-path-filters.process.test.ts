import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { parse } from 'yaml';
import { closureOf } from '../../scripts/ci/micro-eval-trace.mjs';
import { distModulesLoaded } from '../../scripts/lib/cli-load-trace.mjs';
import { EVAL_TESTS } from '../../scripts/lib/test-classes.mjs';

interface Workflow {
  readonly on: { readonly pull_request: { readonly paths: readonly string[] } };
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly { readonly run?: string }[] }>>;
}
interface Manifest {
  readonly scripts: Readonly<Record<string, string>>;
}
interface TsConfig {
  readonly extends?: string;
  readonly include?: readonly string[];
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

const WILD = '\u0001';
const globToRegExp = (glob: string): RegExp => {
  const body = glob
    .replaceAll('**', WILD)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll(WILD, '.*');
  return new RegExp(`^${body}$`);
};

const workflowOf = (name: string): Workflow => parse(readFileSync(`.github/workflows/${name}`, 'utf8'));

const unmatchedBy = (workflow: Workflow, files: readonly string[]): string[] => {
  const globs = workflow.on.pull_request.paths.map(globToRegExp);
  return files.filter((file) => !globs.some((glob) => glob.test(file)));
};

const commandsOf = (workflow: Workflow): string[] =>
  Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .flatMap((step) => (step.run ?? '').split('\n'))
    .map((line) => line.trim())
    .filter(Boolean);

const filesOf = (glob: string): string[] => {
  if (!glob.endsWith('/**/*')) return [glob];
  const dir = glob.slice(0, -'/**/*'.length);
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`)
    .filter((file) => statSync(file).isFile());
};

function compiledBy(config: string): string[] {
  const { extends: base, include = [] }: TsConfig = JSON.parse(readFileSync(config, 'utf8'));
  const own = include.filter((glob) => !glob.startsWith('src/')).flatMap(filesOf);
  return [config, ...own, ...(base ? compiledBy(posix.join(posix.dirname(config), base)) : [])];
}

function buildInputs(manifest: Manifest): string[] {
  const steps = (manifest.scripts.build ?? '').split('&&').map((step) => step.trim());
  const configs = steps.flatMap((step) => {
    const tsc = /^tsc(?: -p (\S+))?$/.exec(step);
    return tsc ? [tsc[1] ?? 'tsconfig.json'] : [];
  });
  const scripts = steps.flatMap((step) => /^node (\S+\.mjs)$/.exec(step)?.[1] ?? []);
  return ['package.json', ...configs.flatMap(compiledBy), ...scripts];
}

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
  if (commands.includes(BUILD)) [CLI, ...buildInputs(manifest)].forEach((file) => entries.add(file));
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

function sourcesLoadedBy(run: CliRun): string[] {
  const known = loadedByRun.get(run.name);
  if (known) return known;
  const scratch = mkdtempSync(join(tmpdir(), 'path-filters-'));
  try {
    const [home, repo] = [join(scratch, 'home'), join(scratch, 'repo')];
    mkdirSync(home);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const files = distModulesLoaded(run.args, { env: cliEnv(home), cwd: repo }).map(sourceOf);
    loadedByRun.set(run.name, files);
    return files;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe.each(FILTERED)('the paths of %s', (name) => {
  const workflow = workflowOf(name);
  const entries = entriesOf(commandsOf(workflow));
  const loaded = loadedFiles(entries);
  const unmatched = (files: readonly string[]) => unmatchedBy(workflow, files);

  it('start from the files the job runs: its scripts, its config, its test files and what its build reads', () => {
    expect(entries.length).toBeGreaterThan(1);
    expect(loaded.length).toBeGreaterThan(entries.length);
    expect(loaded).toContain('scripts/token-eval/arms.mjs');
    expect(loaded).toEqual(
      expect.arrayContaining([
        'package.json',
        'tsconfig.json',
        'tsconfig.benchmarks.json',
        'tsconfig.extensions.json',
        'scripts/checks/check-cli-start.mjs',
        'scripts/lib/cli-load-trace.mjs',
      ]),
    );
  });

  it('match every file those files load', () => {
    expect(unmatched(loaded)).toEqual([]);
  });

  it.each(CLI_RUNS)('match every src file that the built `hippo $name` loads', (run) => {
    const files = sourcesLoadedBy(run);
    expect(files).toContain('src/cli.ts');
    expect(files.filter((file) => !existsSync(file))).toEqual([]);
    expect(unmatched(files)).toEqual([]);
    if (run.name === 'init' || run.name === 'import') expect(files).toContain('src/base/util/agent-homes.ts');
  });
});

it('runs the Windows hooks workflow for a change to src/base/util/agent-homes.ts, which the built init and import load', () => {
  expect(unmatchedBy(workflowOf('token-eval-hooks-windows.yml'), ['src/base/util/agent-homes.ts'])).toEqual([]);
});
