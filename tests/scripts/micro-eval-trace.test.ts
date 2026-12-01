import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import {
  buildInputs,
  closureOf,
  microEvalTrace,
  stepsOf,
  type MicroEvalTrace,
} from '../../scripts/ci/micro-eval-trace.mjs';
import { parseNameStatus, retrievalReasons, type Change } from '../../scripts/ci/retrieval-paths.mjs';

const change = (status: string, path: string, from = path): Change => ({ status, path, from });

describe('stepsOf', () => {
  it('reads the commands of the micro-eval job in ci.yml and no other job', () => {
    const steps = stepsOf(readFileSync('.github/workflows/ci.yml', 'utf8')).map(({ kind, files }) => ({ kind, files }));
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
    expect(stepsOf(text.join('\n'))).toMatchObject([{ kind: 'vitest', files: ['tests/a.test.ts'] }]);
    expect(() => stepsOf('jobs:\n  other:\n')).toThrow('has no job named micro-eval');
  });

  it('reads each command of a run: | body, with continuations, env prefixes, && and CRLF line ends', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: |',
      '          npm ci',
      '          FOO=1 npx vitest run tests/a.test.ts \\',
      '            tests/b.test.ts && python3 -u bench/run.py',
      '          node scripts/y.mjs --flag',
      '        name: after the body',
      '      - run: npm run build',
      '  next:',
      '',
    ].join('\r\n');
    expect(stepsOf(text).map(({ kind, files }) => ({ kind, files }))).toEqual([
      { kind: 'vitest', files: ['tests/a.test.ts', 'tests/b.test.ts'] },
      { kind: 'python', files: ['bench/run.py'] },
      { kind: 'node', files: ['scripts/y.mjs'] },
    ]);
  });

  it('reads the run value from the YAML parser: a header comment, a folded scalar and a quoted string', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: | # retrieval check',
      '          npx vitest run tests/a.test.ts',
      '      - run: >-',
      '          python3',
      '          bench/run.py',
      '      - run: "node scripts/y.mjs"',
      '',
    ];
    expect(stepsOf(text.join('\n')).map(({ kind, files }) => ({ kind, files }))).toEqual([
      { kind: 'vitest', files: ['tests/a.test.ts'] },
      { kind: 'python', files: ['bench/run.py'] },
      { kind: 'node', files: ['scripts/y.mjs'] },
    ]);
  });

  it('skips the value of a flag that takes one and keeps the entry file behind it', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: node --import ./preload.mjs --conditions dev app.mjs',
      '      - run: node --env-file=.env -r tracer.cjs app.mjs',
      '      - run: npx vitest run --reporter dot --config vitest.x.ts tests/a.test.ts',
      '      - run: node -e "process.exit(0)"',
      '',
    ];
    expect(stepsOf(text.join('\n')).map(({ kind, files }) => ({ kind, files }))).toEqual([
      { kind: 'node', files: ['preload.mjs', 'app.mjs'] },
      { kind: 'node', files: ['.env', 'tracer.cjs', 'app.mjs'] },
      { kind: 'vitest', files: ['vitest.x.ts', 'tests/a.test.ts'] },
      { kind: 'untraced', files: [] },
    ]);
  });

  it('resolves each path against the working-directory of its step, else of the job', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    defaults:',
      '      run:',
      '        working-directory: bench',
      '    steps:',
      '      - run: python3 run.py',
      '      - working-directory: tools/x',
      '        run: node ../y.mjs',
      '      - working-directory: .',
      '        run: npx vitest run tests/a.test.ts',
      '',
    ];
    expect(stepsOf(text.join('\n')).map(({ kind, files }) => ({ kind, files }))).toEqual([
      { kind: 'python', files: ['bench/run.py'] },
      { kind: 'node', files: ['tools/y.mjs'] },
      { kind: 'vitest', files: ['tests/a.test.ts'] },
    ]);
  });

  it('keeps a command it cannot read as an untraced step', () => {
    const text = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: |',
      '          npm ci',
      '          bash x.sh',
      '',
    ];
    expect(stepsOf(text.join('\n'))).toMatchObject([{ kind: 'untraced', command: 'bash x.sh' }]);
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

  it('follows a dist path into src, unless the caller asks for no built output, and stops where it is told', () => {
    const entry = ['tests/a.process.test.ts'];
    expect(closureOf(root, entry)).toEqual(['src/infra/embedder.ts', 'src/lazy.ts', 'tests/a.process.test.ts']);
    expect(closureOf(root, entry, { dist: false })).toEqual(['src/lazy.ts', 'tests/a.process.test.ts']);
    expect(closureOf(root, ['bin/hippo.js'], { into: () => false })).toEqual(['bin/hippo.js']);
  });

  it('reports a command it cannot trace, and a test file the checkout lacks', () => {
    const ci = join(root, '.github/workflows/ci.yml');
    const before = readFileSync(ci, 'utf8');
    try {
      writeFileSync(
        ci,
        `${before.split('  other:')[0]}      - run: bash scripts/more.sh\n      - run: npx vitest run tests/missing.test.ts\n`,
      );
      expect(microEvalTrace(root).untraced).toEqual(['bash scripts/more.sh', 'npx vitest run tests/missing.test.ts']);
      expect(microEvalTrace(root).files).toContain('bench/run.py');
    } finally {
      writeFileSync(ci, before);
    }
    expect(microEvalTrace(root).untraced).toEqual([]);
  });
});

describe('microEvalTrace for a step with an odd entry file', () => {
  let root: string;
  const traceOf = (...steps: string[]) => {
    const lines = ['jobs:', '  micro-eval:', '    steps:', ...steps.map((s) => `      - run: ${s}`), ''];
    writeFileSync(join(root, '.github/workflows/ci.yml'), lines.join('\n'));
    return microEvalTrace(root);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'micro-trace-odd-'));
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts/retrieval.mjs'), 'export {};\n');
    writeFileSync(join(root, 'package.json'), '{}\n');
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('records a ./ or ../ entry path as the repo-relative path git diff reports', () => {
    const trace = traceOf('node ./scripts/retrieval.mjs', 'node scripts/../scripts/retrieval.mjs');
    expect(trace.untraced).toEqual([]);
    expect(trace.files).toContain('scripts/retrieval.mjs');
    expect(trace.files.filter((f) => f.includes('./'))).toEqual([]);
    expect(retrievalReasons([change('M', 'scripts/retrieval.mjs')], trace)).toEqual([
      'scripts/retrieval.mjs is in the micro-eval trace',
    ]);
  });

  it('traces both a preload and the entry file behind it, and a file of a step with a working-directory', () => {
    writeFileSync(join(root, 'scripts/preload.mjs'), 'export {};\n');
    const direct = traceOf('node --import ./scripts/preload.mjs scripts/retrieval.mjs');
    expect(direct.untraced).toEqual([]);
    expect(direct.files).toEqual(expect.arrayContaining(['scripts/preload.mjs', 'scripts/retrieval.mjs']));
    const lines = [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - working-directory: scripts',
      '        run: node retrieval.mjs',
      '',
    ];
    writeFileSync(join(root, '.github/workflows/ci.yml'), lines.join('\n'));
    const inFolder = microEvalTrace(root);
    expect(inFolder.untraced).toEqual([]);
    expect(inFolder.files).toContain('scripts/retrieval.mjs');
  });

  it('counts a node command with no entry file (node --test, node -e) as untraced', () => {
    expect(traceOf('node --test').untraced).toEqual(['node --test']);
    expect(traceOf('node -e "console.log(1)"').untraced).toEqual(['node -e "console.log(1)"']);
    expect(traceOf('node scripts/retrieval.mjs').untraced).toEqual([]);
  });

  it('keeps a command untraced when it finds its own tests, whatever preload or config it names', () => {
    writeFileSync(join(root, 'scripts/preload.mjs'), 'export {};\n');
    writeFileSync(join(root, 'vitest.custom.ts'), 'export default {};\n');
    for (const command of [
      'node --test',
      'node --import=./scripts/preload.mjs --test',
      'node --import ./scripts/preload.mjs --test',
      'npx vitest run',
      'npx vitest run --config=./vitest.custom.ts',
      'npx vitest run --config vitest.custom.ts',
    ]) {
      expect(traceOf(command).untraced, command).toEqual([command]);
    }
  });

  it('traces the test files a node --test or vitest command lists, and reads a --test flag after the script as its own', () => {
    writeFileSync(join(root, 'scripts/preload.mjs'), 'export {};\n');
    writeFileSync(join(root, 'scripts/second.mjs'), 'export {};\n');
    const listed = traceOf('node --import=./scripts/preload.mjs --test scripts/retrieval.mjs scripts/second.mjs');
    expect(listed.untraced).toEqual([]);
    expect(listed.files).toEqual(
      expect.arrayContaining(['scripts/preload.mjs', 'scripts/retrieval.mjs', 'scripts/second.mjs']),
    );
    const script = traceOf('node scripts/retrieval.mjs --test');
    expect(script.untraced).toEqual([]);
    expect(script.files).not.toContain('scripts/second.mjs');
  });

  describe('the Vitest config of a step', () => {
    const traceIn = (dir: string, run: string) => {
      const lines = [
        'jobs:',
        '  micro-eval:',
        '    steps:',
        `      - working-directory: ${dir}`,
        `        run: ${run}`,
        '',
      ];
      writeFileSync(join(root, '.github/workflows/ci.yml'), lines.join('\n'));
      return microEvalTrace(root);
    };
    beforeAll(() => {
      for (const file of [
        'bench/a.test.mjs',
        'bench/vitest.config.mjs',
        'tools/b.test.mjs',
        'tools/vite.config.ts',
        'lone/c.test.mjs',
        'vitest.config.ts',
      ]) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), 'export default {};\n');
      }
    });

    it('is the one in the working-directory, so a change to it runs the job and the one at the root does not', () => {
      const trace = traceIn('bench', 'npx vitest run a.test.mjs');
      expect(trace.untraced).toEqual([]);
      expect(trace.files).toEqual(expect.arrayContaining(['bench/a.test.mjs', 'bench/vitest.config.mjs']));
      expect(trace.files).not.toContain('vitest.config.ts');
      expect(retrievalReasons([change('M', 'bench/vitest.config.mjs')], trace)).not.toEqual([]);
      expect(retrievalReasons([change('M', 'vitest.config.ts')], trace)).toEqual([]);
    });

    it('falls back to vite.config, and is none when the working-directory has neither', () => {
      expect(traceIn('tools', 'npx vitest run b.test.mjs').files).toContain('tools/vite.config.ts');
      const none = traceIn('lone', 'npx vitest run c.test.mjs');
      expect(none.untraced).toEqual([]);
      expect(none.files.filter((file) => /config/.test(file))).toEqual([]);
    });

    it('is the one --config names, and the step stays untraced when --root moves the search', () => {
      const named = traceIn('.', 'npx vitest run --config bench/vitest.config.mjs bench/a.test.mjs');
      expect(named.files).toEqual(expect.arrayContaining(['bench/vitest.config.mjs', 'bench/a.test.mjs']));
      expect(named.files).not.toContain('vitest.config.ts');
      const command = 'npx vitest run --root bench a.test.mjs';
      expect(traceIn('.', command).untraced).toEqual([command]);
    });
  });
});

describe('microEvalTrace reading imports', () => {
  let root: string;
  const put = (file: string, lines: string[]) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${lines.join('\n')}\n`);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'micro-trace-read-'));
    put('.github/workflows/ci.yml', [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - run: npx vitest run tests/a.test.ts',
    ]);
    put('package.json', ['{}']);
    put('tests/a.test.ts', [
      "const open = '/*';",
      "import('../src/after-open.js');",
      "const close = '*/';",
      'const cdn = "//cdn.example/x"; import("../src/same-line.js");',
      'const note = `a // b`; import(`../src/after-template.js`);',
      "// import('../src/in-line-comment.js');",
      "/* import('../src/in-block-comment.js'); */",
    ]);
    for (const name of ['after-open', 'same-line', 'after-template', 'in-line-comment', 'in-block-comment']) {
      put(`src/${name}.ts`, ['export {};']);
    }
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds an import after a string that holds // or /*, and none inside a real comment', () => {
    const { files } = microEvalTrace(root);
    expect(files.filter((f) => f.startsWith('src/'))).toEqual([
      'src/after-open.ts',
      'src/after-template.ts',
      'src/same-line.ts',
    ]);
  });
});

describe('microEvalTrace reading a config written as CommonJS', () => {
  let root: string;
  const put = (file: string, lines: string[]) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${lines.join('\n')}\n`);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'micro-trace-cjs-'));
    put('.github/workflows/ci.yml', [
      'jobs:',
      '  micro-eval:',
      '    steps:',
      '      - working-directory: bench',
      '        run: npx vitest run a.test.mjs',
      '      - working-directory: tools',
      '        run: npx vitest run b.test.mjs',
    ]);
    put('package.json', ['{}']);
    put('bench/a.test.mjs', ['export {};']);
    put('bench/vitest.config.cjs', ["const shared = require('./shared');", 'module.exports = shared;']);
    put('bench/shared.cjs', ["module.exports = require('./deeper.cjs');"]);
    put('bench/deeper.cjs', ['module.exports = {};']);
    put('tools/b.test.mjs', ['export {};']);
    put('tools/vitest.config.cts', ["import shared = require('./shared.cjs');", 'export default shared;']);
    put('tools/shared.cts', ['export = {};']);
    put('tools/unrelated.cts', ['export = {};']);
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('follows a .cjs or .cts config through require, with or without the extension, to the files it loads', () => {
    const trace = microEvalTrace(root);
    expect(trace.untraced).toEqual([]);
    expect(trace.files).toEqual(
      expect.arrayContaining([
        'bench/vitest.config.cjs',
        'bench/shared.cjs',
        'bench/deeper.cjs',
        'tools/vitest.config.cts',
        'tools/shared.cts',
      ]),
    );
    expect(trace.files).not.toContain('tools/unrelated.cts');
    expect(retrievalReasons([change('M', 'bench/deeper.cjs')], trace)).toEqual([
      'bench/deeper.cjs is in the micro-eval trace',
    ]);
  });
});

describe('buildInputs', () => {
  let root: string;
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const inputsOf = (scripts: Record<string, string>) => {
    put('package.json', JSON.stringify({ scripts }));
    return buildInputs(root);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'build-inputs-'));
    put(
      'tsconfig.base.json',
      '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext","outDir":"dist"}}',
    );
    put('tsconfig.build.json', '{"extends":"./tsconfig.base.json","include":["src","plugin"]}');
    put('src/a.ts', 'export const a = 1;\n');
    put('plugin/index.ts', 'export const b = 2;\n');
    put('plugin/package.json', '{"type":"module"}');
    put('docs/note.ts', 'export const unbuilt = 3;\n');
    for (const name of ['clean', 'bundle', 'done']) put(`scripts/${name}.mjs`, 'export {};\n');
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('holds every script the build calls, each tsconfig it compiles with, and the package.json beside what it compiles', () => {
    const inputs = inputsOf({
      prebuild: 'node scripts/clean.mjs',
      build: 'tsc -p tsconfig.build.json && npm run bundle',
      bundle: 'node scripts/bundle.mjs',
      postbuild: 'node scripts/done.mjs',
      test: 'node scripts/unrelated.mjs',
    });
    expect(inputs.untraced).toEqual([]);
    expect(inputs.files).toEqual([
      'package.json',
      'plugin/index.ts',
      'plugin/package.json',
      'scripts/bundle.mjs',
      'scripts/clean.mjs',
      'scripts/done.mjs',
      'src/a.ts',
      'tsconfig.base.json',
      'tsconfig.build.json',
    ]);
  });

  it('reads a node -e script that names no file as traced, and one that names a file as untraced', () => {
    expect(inputsOf({ build: 'node -e "console.log(1)"' }).untraced).toEqual([]);
    const command = 'node -e "import(\'./scripts/x.mjs\')"';
    expect(inputsOf({ build: command }).untraced).toEqual([`node -e import('./scripts/x.mjs')`]);
  });

  it('marks a build step it cannot read as untraced, so the job runs', () => {
    for (const build of [
      'bash make.sh',
      'tsc -p missing.json',
      'tsc src/a.ts',
      'tsc -b',
      'node scripts/missing.mjs',
      'node --test',
      'npm run nope',
    ]) {
      expect(inputsOf({ build }).untraced, build).toEqual([build]);
    }
  });
});

describe('the paths job in ci.yml', () => {
  it('installs the packages the trace script imports before it runs that script', () => {
    const job = parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs.paths;
    const runs: string[] = job.steps.map((step: { run?: string }) => step.run ?? '');
    const install = runs.findIndex((run) => /^npm ci\b/.test(run));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(runs.indexOf('node scripts/ci/retrieval-paths.mjs'));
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

  it('runs the job for a CLI or fixture change and skips it for a docs change', () => {
    expect(trace.untraced).toEqual([]);
    expect(retrievalReasons([change('M', 'docs/ARCHITECTURE.md'), change('A', 'docs/new.md')], trace)).toEqual([]);
    expect(retrievalReasons([change('M', 'src/cli.ts')], trace)).not.toEqual([]);
    expect(retrievalReasons([change('M', 'benchmarks/micro/fixtures/recall_basic.json')], trace)).not.toEqual([]);
  });

  it('runs the job for a change to the start check the build runs and to the trace helper it loads', () => {
    for (const file of ['scripts/checks/check-cli-start.mjs', 'scripts/lib/cli-load-trace.mjs']) {
      expect(trace.files, file).toContain(file);
      expect(retrievalReasons([change('M', file)], trace), file).toEqual([`${file} is in the micro-eval trace`]);
    }
  });

  it('runs the job for a change to the package.json that sets how a compiled file is emitted', () => {
    expect(trace.files).toContain('extensions/openclaw-plugin/package.json');
    expect(retrievalReasons([change('M', 'extensions/openclaw-plugin/package.json')], trace)).not.toEqual([]);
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

  it('fires on a change to the scripts that decide whether the job runs', () => {
    for (const file of [
      'scripts/ci/retrieval-paths.mjs',
      'scripts/ci/micro-eval-trace.mjs',
      'scripts/lib/source-text.mjs',
    ]) {
      expect(reasons(change('M', file))).toEqual([`${file} decides whether the job runs`]);
    }
    expect(reasons(change('R', 'scripts/ci/retrieval-paths.mjs', 'scripts/ci/old-paths.mjs'))).toHaveLength(1);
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

  it('checks a deleted or renamed path against the trace of the base too', () => {
    const base = { files: [...trace.files, 'bench/fixtures/f.json'], folders: [...trace.folders, 'bench/fixtures'] };
    const against = (...changes: Change[]) => retrievalReasons(changes, trace, base);
    expect(against(change('D', 'bench/fixtures/f.json'))).toEqual([
      'bench/fixtures/f.json was in the micro-eval trace before this PR',
      'bench/fixtures/f.json is deleted in a traced folder',
    ]);
    expect(against(change('R', 'docs/f.json', 'bench/fixtures/f.json'))).toEqual([
      'bench/fixtures/f.json was in the micro-eval trace before this PR',
      'bench/fixtures/f.json is renamed or copied in a traced folder',
    ]);
    expect(retrievalReasons([change('D', 'bench/fixtures/f.json')], trace)).toEqual([]);
    expect(against(change('D', 'docs/old.md'))).toEqual([]);
  });

  it('fires with no change at all when the job runs a command the trace cannot follow', () => {
    expect(retrievalReasons([], { ...trace, untraced: ['bash x.sh'] })).toEqual([
      'micro-eval runs "bash x.sh", which the trace cannot follow',
    ]);
  });
});
