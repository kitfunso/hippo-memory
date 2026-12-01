import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { closureOf } from '../../scripts/ci/micro-eval-trace.mjs';
import { EVAL_TESTS } from '../../scripts/lib/test-classes.mjs';

interface Workflow {
  readonly on: { readonly pull_request: { readonly paths: readonly string[] } };
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly { readonly run?: string }[] }>>;
}
interface Manifest {
  readonly scripts: Readonly<Record<string, string>>;
}
interface HarnessCase {
  readonly file: string;
}

const FILTERED = ['token-eval.yml', 'token-eval-hooks-windows.yml'];
const EVAL_CONFIG = 'vitest.eval.config.ts';
const HARNESS = 'scripts/ci/hook-harness.mjs';
const CLI = 'bin/hippo.js';
const FAKE_CLAUDE = 'tests/fixtures/fake-claude.mjs';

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
  if (commands.includes('npm run build')) entries.add(CLI);
  if (entries.has(EVAL_CONFIG)) EVAL_TESTS.forEach((test) => entries.add(test));
  if (entries.has(HARNESS)) harnessCases.forEach((c) => entries.add(c.file));
  if (entries.has(EVAL_CONFIG) || entries.has(HARNESS)) entries.add(FAKE_CLAUDE);
  return [...entries];
}

function loadedFiles(entries: readonly string[]): string[] {
  const outsideSrc = (file: string) => !file.startsWith('src/');
  const everything = closureOf('.', entries, { dist: false, into: outsideSrc });
  const direct = closureOf('.', entries, { dist: false, into: (file) => entries.includes(file) });
  return [...new Set([...everything.filter(outsideSrc), ...direct.filter((file) => !outsideSrc(file))])].sort();
}

describe.each(FILTERED)('the paths of %s', (name) => {
  const workflow: Workflow = parse(readFileSync(`.github/workflows/${name}`, 'utf8'));
  const entries = entriesOf(commandsOf(workflow));
  const loaded = loadedFiles(entries);

  it('start from the files the job runs: its scripts, its config and its test files', () => {
    expect(entries.length).toBeGreaterThan(1);
    expect(loaded.length).toBeGreaterThan(entries.length);
    expect(loaded).toContain('scripts/token-eval/arms.mjs');
  });

  it('match every file those files load, outside src, and each src file they import themselves', () => {
    const globs = workflow.on.pull_request.paths.map(globToRegExp);
    expect(loaded.filter((file) => !globs.some((glob) => glob.test(file)))).toEqual([]);
  });
});
