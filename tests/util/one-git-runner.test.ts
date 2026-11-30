import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcRoot = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'src');
const IMPORTS_CHILD_PROCESS = new RegExp(String.raw`from '(?:node:)?child_` + "process'");
const BARE_START = /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\(\s*['"`](?:git|gh)\b/g;
const NAMES_GIT_OR_GH = /['"`](?:git|gh)(?:\.exe)?['"`]/;
const RUNNER = join('infra', 'git-runner.ts');

const sources = readdirSync(srcRoot, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => ({ file, text: readFileSync(join(srcRoot, file), 'utf8') }));

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

describe('one git runner', () => {
  it('finds the runner among the files that import the child process module', () => {
    const importers = sources.filter(({ text }) => IMPORTS_CHILD_PROCESS.test(text));
    expect(importers.map(({ file }) => file)).toContain(RUNNER);
  });

  it('no src file starts git or gh by its bare name', () => {
    const hits = sources.flatMap(({ file, text }) =>
      [...text.matchAll(BARE_START)].map((hit) => `${file}:${lineOf(text, hit.index)}`),
    );
    expect(hits).toEqual([]);
  });

  it('no src file but the runner names git or gh beside a child process import', () => {
    const files = sources
      .filter(({ file, text }) => file !== RUNNER && IMPORTS_CHILD_PROCESS.test(text) && NAMES_GIT_OR_GH.test(text))
      .map(({ file }) => file);
    expect(files).toEqual([]);
  });
});
