import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { microEvalTrace, stepsOf, type MicroEvalTrace } from '../../scripts/ci/micro-eval-trace.mjs';
import { parseNameStatus, retrievalReasons, type Change } from '../../scripts/ci/retrieval-paths.mjs';

const change = (status: string, path: string, from = path): Change => ({ status, path, from });

describe('stepsOf', () => {
  it('reads the commands of the micro-eval job in ci.yml and no other job', () => {
    const steps = stepsOf(readFileSync('.github/workflows/ci.yml', 'utf8'));
    expect(steps).toEqual([
      { kind: 'vitest', files: ['tests/rerankers/cross-encoder.slow.test.ts'] },
      { kind: 'python', files: ['benchmarks/micro/run.py'] },
      {
        kind: 'vitest',
        files: ['tests/store/lifecycle-stress.slow.test.ts', 'tests/api/global-row-embeddings.process.test.ts'],
      },
      { kind: 'vitest', files: ['tests/embeddings/local-cache.process.test.ts'] },
    ]);
  });

  it('drops flags, and fails loudly when the job is gone', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: npx vitest run --reporter=dot tests/a.test.ts',
      '  next:',
    ];
    expect(stepsOf(text.join('\n'))).toEqual([{ kind: 'vitest', files: ['tests/a.test.ts'] }]);
    expect(() => stepsOf('jobs:\n  other:\n')).toThrow('has no job named micro-eval');
  });
});

describe('microEvalTrace on a small tree', () => {
  let root: string;
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'micro-trace-'));
    put(
      '.github/workflows/ci.yml',
      [
        'jobs:',
        '  micro-eval:',
        '    steps:',
        '      - run: npx vitest run tests/a.process.test.ts',
        '      - run: python3 bench/run.py',
        '  other:',
        '    steps:',
        '      - run: npx vitest run tests/never.test.ts',
      ].join('\n'),
    );
    put('bin/hippo.js', "const { runCli } = await import('../dist/cli.js');\n");
    put('src/cli.ts', "export const lazy = () => import('./lazy.js');\n// import './commented.js'\n");
    put('src/lazy.ts', 'export const x = 1;\n');
    put('src/unused.ts', 'export const y = 1;\n');
    put('src/commented.ts', 'export const z = 1;\n');
    put('src/infra/embedder.ts', 'export const e = 1;\n');
    put('tests/a.process.test.ts', "import { x } from '../src/lazy.js';\nconst built = 'dist/infra/embedder.js';\n");
    put('tests/never.test.ts', "import { y } from '../src/unused.js';\n");
    put('bench/run.py', 'print(1)\n');
    put('bench/fixtures/f.json', '{}\n');
    put('package.json', '{}\n');
    put('vitest.config.ts', 'export default {};\n');
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('follows imports, dynamic imports and dist paths, and adds the CLI to a test that builds it', () => {
    const { files, folders } = microEvalTrace(root);
    expect(files).toEqual([
      'bench/fixtures/f.json',
      'bench/run.py',
      'bin/hippo.js',
      'package.json',
      'src/cli.ts',
      'src/infra/embedder.ts',
      'src/lazy.ts',
      'tests/a.process.test.ts',
      'vitest.config.ts',
    ]);
    expect(folders).toEqual(['bench', 'bench/fixtures', 'bin', 'src', 'src/infra', 'tests']);
  });
});

describe('microEvalTrace on this repo', () => {
  let trace: MicroEvalTrace;
  beforeAll(() => {
    trace = microEvalTrace('.');
  });

  it('holds every file of each step, the CLI it runs, its fixtures and the files they load', () => {
    for (const file of [
      'tests/rerankers/cross-encoder.slow.test.ts',
      'tests/store/lifecycle-stress.slow.test.ts',
      'tests/api/global-row-embeddings.process.test.ts',
      'tests/embeddings/local-cache.process.test.ts',
      'benchmarks/micro/run.py',
      'benchmarks/micro/fixtures/recall_basic.json',
      'bin/hippo.js',
      'src/cli.ts',
      'src/infra/cross-encoder.ts',
      'src/infra/local-embedder.ts',
      'scripts/lifecycle-stress/inject.mjs',
      'package.json',
      'package-lock.json',
      'vitest.config.ts',
    ]) {
      expect(trace.files, file).toContain(file);
    }
  });

  it('names only files that exist, and each file folder', () => {
    for (const file of trace.files) expect(existsSync(file), file).toBe(true);
    expect(trace.folders).toEqual(expect.arrayContaining(['benchmarks/micro/fixtures', 'src/infra', 'tests/_helpers']));
  });

  it('leaves out what the job never loads', () => {
    for (const file of [
      'README.md',
      'ui/package.json',
      'website/package.json',
      'python/pyproject.toml',
      'tests/hooks/hooks.test.ts',
      'docs/ARCHITECTURE.md',
    ]) {
      expect(trace.files, file).not.toContain(file);
    }
    expect(trace.folders).not.toContain('docs');
    expect(trace.folders).not.toContain('ui');
  });
});

describe('parseNameStatus', () => {
  it('reads added, modified, deleted and renamed paths from git diff -z', () => {
    const text = ['M', 'src/a.ts', 'A', 'b.ts', 'R100', 'old.ts', 'new.ts', 'D', 'c.ts', ''].join('\0');
    expect(parseNameStatus(text)).toEqual([
      change('M', 'src/a.ts'),
      change('A', 'b.ts'),
      change('R', 'new.ts', 'old.ts'),
      change('D', 'c.ts'),
    ]);
    expect(parseNameStatus('')).toEqual([]);
  });
});

describe('retrievalReasons', () => {
  const trace = { files: ['src/a.ts', 'tests/_helpers/x.ts'], folders: ['src', 'tests/_helpers'] };
  const reasons = (...changes: Change[]) => retrievalReasons(changes, trace);

  it('is empty for a change outside the trace', () => {
    expect(reasons(change('M', 'docs/a.md'), change('M', 'src/other.ts'), change('A', 'docs/new.md'))).toEqual([]);
    expect(reasons(change('M', '.github/workflows/token-eval.yml'))).toEqual([]);
  });

  it('fires on a changed file in the trace', () => {
    expect(reasons(change('M', 'src/a.ts'))).toEqual(['src/a.ts is in the micro-eval trace']);
  });

  it('fires on a lockfile, a migration and ci.yml', () => {
    expect(reasons(change('M', 'package-lock.json'))).toEqual(['package-lock.json is a lockfile']);
    expect(reasons(change('M', 'python/uv.lock'))).toEqual(['python/uv.lock is a lockfile']);
    expect(reasons(change('A', 'src/db/migrations/v99.ts'))).toEqual(['src/db/migrations/v99.ts is a migration']);
    expect(reasons(change('M', '.github/workflows/ci.yml'))).toEqual(['.github/workflows/ci.yml defines the job']);
  });

  it('fires on a file added, deleted or renamed in a traced folder, but not on one edited there', () => {
    expect(reasons(change('A', 'src/new.ts'))).toEqual(['src/new.ts is added in a traced folder']);
    expect(reasons(change('D', 'tests/_helpers/gone.ts'))).toEqual([
      'tests/_helpers/gone.ts is deleted in a traced folder',
    ]);
    expect(reasons(change('R', 'docs/moved.ts', 'tests/_helpers/y.ts'))).toEqual([
      'tests/_helpers/y.ts is renamed or copied in a traced folder',
    ]);
    expect(reasons(change('M', 'src/other.ts'))).toEqual([]);
  });

  it('holds on this repo: a docs change skips the job and a CLI change runs it', () => {
    const real = microEvalTrace('.');
    expect(retrievalReasons([change('M', 'docs/ARCHITECTURE.md'), change('A', 'docs/new.md')], real)).toEqual([]);
    expect(retrievalReasons([change('M', 'src/cli.ts')], real)).not.toEqual([]);
    expect(retrievalReasons([change('M', 'benchmarks/micro/fixtures/recall_basic.json')], real)).not.toEqual([]);
  });
});
