import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const PAIRS = resolve('benchmarks/speed/http-prompt-hook-pairs.mjs');
const SLOW_IMPORT = 'await new Promise((done) => setTimeout(done, 1500));\nthrow new Error("fake build");\n';
const FAKE_DIST = {
  'api/index.js': `export const authCreateHookKey = 0;\n${SLOW_IMPORT}`,
  'base/rank/prompt-recall.js': 'export const promptSearchTerms = 0;\n',
  'surface/cli/api-context.js': 'export const cliApiContext = 0;\n',
  'host/workspace-registry.js': 'export const registerWorkspace = 0;\n',
} satisfies Record<string, string>;

function fakeRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, 'benchmarks', 'speed'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
  for (const [file, text] of Object.entries(FAKE_DIST)) {
    mkdirSync(join(repo, 'dist', file, '..'), { recursive: true });
    writeFileSync(join(repo, 'dist', file), text);
  }
  return repo;
}

function typeperfThatExitsAtOnce(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, 'typeperf.exe'));
  return bin;
}

describe.skipIf(process.platform !== 'win32')('http-prompt-hook-pairs CPU meter', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-pairs');
  });
  afterEach(() => {
    removeDir(root);
  });

  it('reports a failed run when typeperf exited before the run ended, instead of waiting for an exit that already happened', () => {
    const bin = typeperfThatExitsAtOnce(root);
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const ran = spawnSync(
      process.execPath,
      [PAIRS, fakeRepo(root, 'base'), fakeRepo(root, 'head'), join(root, 'stores'), '1', '1'],
      {
        env: { ...process.env, [pathKey]: `${bin};${process.env[pathKey] ?? ''}` },
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
      },
    );
    expect(ran.stderr).toContain('fake build');
    expect(ran.status).toBe(1);
  });
});
