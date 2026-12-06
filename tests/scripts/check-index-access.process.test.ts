import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeDir } from '../_helpers/remove-dir.js';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'checks', 'check-index-access.mjs');
const BASELINE = '.index-access-baseline.json';

const MINIMAL_LIB = [
  'interface Array<T> { length: number; [n: number]: T }',
  'interface Boolean {} interface Function {} interface NewableFunction {} interface CallableFunction {}',
  'interface IArguments {} interface Number {} interface Object {} interface RegExp {} interface String {}',
].join('\n');

type TsConfig = { compilerOptions: Record<string, boolean | string>; include: string[] };

const TSCONFIG: TsConfig = { compilerOptions: { strict: true, noLib: true, target: 'ES2022' }, include: ['src/**/*'] };
const TSCONFIG_WITH_OPTION_FAULT: TsConfig = {
  compilerOptions: { ...TSCONFIG.compilerOptions, declarationMap: true },
  include: TSCONFIG.include,
};

type Run = (...args: string[]) => { status: number | null; stdout: string; stderr: string };
type Baseline = Record<string, number>;

function withFixture(
  files: Record<string, string>,
  baseline: Baseline | null,
  body: (f: { run: Run; baseline: () => Baseline; baselineText: () => string }) => void,
  tsconfig: TsConfig = TSCONFIG,
) {
  const root = mkdtempSync(join(tmpdir(), 'hippo-index-access-'));
  const write = (p: string, text: string) => {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  };
  try {
    write('tsconfig.json', JSON.stringify(tsconfig));
    write('src/lib.d.ts', MINIMAL_LIB);
    for (const [p, text] of Object.entries(files)) write(p, text);
    if (baseline) write(BASELINE, JSON.stringify(baseline));
    const baselineText = () => readFileSync(join(root, BASELINE), 'utf-8');
    body({
      run: (...args) => {
        const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf-8' });
        return { status: r.status, stdout: r.stdout, stderr: r.stderr };
      },
      // SAFETY: the script only ever writes { path: count } to the baseline.
      baseline: () => JSON.parse(baselineText()) as Baseline,
      baselineText,
    });
  } finally {
    removeDir(root);
  }
}

const UNCHECKED = (name: string) => `export const ${name} = (a: number[]): number => a[0];\n`;
const ASSERTED = (name: string) => `export const ${name} = (a: number[]): number => a[0]!;\n`;
const CHECKED = (name: string) =>
  `export const ${name} = (a: number[]): number => {\n  const v = a[0];\n  return v === undefined ? 0 : v;\n};\n`;

describe('check-index-access.mjs', () => {
  it('passes when each file stays at its baseline, in a nested folder', () => {
    withFixture({ 'src/deep/a.ts': UNCHECKED('one') }, { 'src/deep/a.ts': 1 }, ({ run }) => {
      const r = run();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('1 reads');
    });
  });

  it('fails when a file gains an unchecked index read, naming the file and both counts', () => {
    withFixture({ 'src/deep/a.ts': UNCHECKED('one') + UNCHECKED('two') }, { 'src/deep/a.ts': 1 }, ({ run }) => {
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('src/deep/a.ts: 1 -> 2');
    });
  });

  it('fails on a new file with an unchecked read, and passes on a new file that checks it', () => {
    withFixture({ 'src/a.ts': UNCHECKED('one'), 'src/b.ts': UNCHECKED('two') }, { 'src/a.ts': 1 }, ({ run }) => {
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('src/b.ts: 0 -> 1');
    });
    withFixture({ 'src/a.ts': UNCHECKED('one'), 'src/b.ts': CHECKED('two') }, { 'src/a.ts': 1 }, ({ run }) => {
      expect(run().status).toBe(0);
    });
  });

  it('counts a non-null assertion on an element read, so it cannot hide a new read', () => {
    withFixture({ 'src/a.ts': UNCHECKED('one') + ASSERTED('two') }, { 'src/a.ts': 1 }, ({ run }) => {
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('src/a.ts: 1 -> 2');
    });
    withFixture({ 'src/b.ts': 'export const f = (a: number[]): number => (a[1])!;\n' }, {}, ({ run }) => {
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('src/b.ts: 0 -> 1');
    });
  });

  it('passes a lower count, and says so, before --update lowers the baseline and drops a file at 0', () => {
    const files = { 'src/a.ts': UNCHECKED('one'), 'src/b.ts': CHECKED('two') };
    withFixture(files, { 'src/a.ts': 3, 'src/b.ts': 1 }, ({ run, baseline }) => {
      const before = run();
      expect(before.status).toBe(0);
      expect(before.stdout).toContain('2 files fell below the baseline');
      expect(run('--update').status).toBe(0);
      expect(baseline()).toEqual({ 'src/a.ts': 1 });
      expect(run().stdout).not.toContain('fell below');
    });
  });

  it('--update refuses to raise any count and leaves the baseline as it was', () => {
    const files = { 'src/a.ts': UNCHECKED('one') + UNCHECKED('two'), 'src/b.ts': CHECKED('three') };
    withFixture(files, { 'src/a.ts': 1, 'src/b.ts': 4 }, ({ run, baselineText }) => {
      const before = baselineText();
      const r = run('--update');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('refusing to raise a number');
      expect(r.stderr).toContain('src/a.ts: 1 -> 2');
      expect(baselineText()).toBe(before);
    });
    withFixture({ 'src/a.ts': UNCHECKED('one') + ASSERTED('two') }, { 'src/a.ts': 1 }, ({ run, baselineText }) => {
      const before = baselineText();
      expect(run('--update').status).toBe(1);
      expect(baselineText()).toBe(before);
    });
  });

  it('fails on a tsc diagnostic with no file, and never counts it as zero', () => {
    withFixture(
      { 'src/a.ts': CHECKED('one') },
      {},
      ({ run }) => {
        const r = run();
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('tsc gave a diagnostic with no file');
        expect(r.stderr).toContain('declarationMap');
        expect(run('--update').status).toBe(1);
      },
      TSCONFIG_WITH_OPTION_FAULT,
    );
  });

  it('exits non-zero when the baseline is missing', () => {
    withFixture({ 'src/a.ts': CHECKED('one') }, null, ({ run }) => {
      const r = run();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(BASELINE);
    });
  });
});
