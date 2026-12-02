import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fakeBenchRepo } from '../_helpers/fake-hook-bench.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const PAIRS = resolve('benchmarks/speed/http-prompt-hook-pairs.mjs');
const SLOW_IMPORT = 'await new Promise((done) => setTimeout(done, 1500));\nthrow new Error("fake build");\n';

function slowBuild(root: string, name: string): string {
  return fakeBenchRepo(root, name, { firstImportTail: SLOW_IMPORT });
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
      [PAIRS, slowBuild(root, 'base'), slowBuild(root, 'head'), join(root, 'stores'), '1', '1'],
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
