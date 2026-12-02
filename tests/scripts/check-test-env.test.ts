import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { earlyUnstubs, misnamedTests, onceStubs, unscrubbedEnvReads } from '../../scripts/checks/check-test-env.mjs';

describe('onceStubs', () => {
  it('flags a stub made once at module scope, in a describe body or in beforeAll, whatever unstubs it later', () => {
    const text = [
      "vi.stubEnv('A', '1');",
      "describe('x', () => {",
      "  beforeAll(() => { vi.stubEnv('B', '1'); });",
      "  vi.stubEnv('C', '1');",
      '  afterEach(() => { vi.unstubAllEnvs(); });',
      '  afterAll(() => { vi.unstubAllEnvs(); });',
      '});',
    ].join('\n');
    expect(onceStubs(text).map((hit) => hit.line)).toEqual([1, 3, 4]);
  });

  it('passes a beforeEach stub, a stub in a helper, and a stub set and unstubbed inside one beforeAll', () => {
    const text = [
      "describe('a', () => {",
      "  beforeEach(() => { vi.stubEnv('A', '1'); });",
      '});',
      "describe('b', () => {",
      "  beforeAll(async () => { vi.stubEnv('B', '1'); await boot(); vi.unstubAllEnvs(); });",
      "  beforeAll(() => { try { vi.stubEnv('D', '1'); } finally { vi.unstubAllEnvs(); } });",
      '});',
      "function setup() { vi.stubEnv('C', '1'); }",
    ].join('\n');
    expect(onceStubs(text)).toEqual([]);
  });

  it('passes a once stub that restubBeforeEach names, spreads or follows, and nothing else', () => {
    const text = [
      "describe('a', () => {",
      "  beforeAll(() => { vi.stubEnv('A', '1'); vi.stubEnv('B', '1'); });",
      "  restubBeforeEach('A', 'B');",
      '});',
      "describe('b', () => {",
      "  beforeAll(() => { for (const k of NAMES) vi.stubEnv(k, ''); vi.stubEnv('C', '1'); });",
      "  restubBeforeEach(...NAMES, 'C');",
      '});',
      "describe('c', () => {",
      "  beforeAll(() => { vi.stubEnv('D', '1'); vi.stubEnv('E', '1'); });",
      "  restubBeforeEach('D');",
      '});',
    ].join('\n');
    expect(onceStubs(text).map((hit) => hit.line)).toEqual([10]);
  });

  it('flags a stub that restubBeforeEach is called before, since it would hold the unstubbed value', () => {
    const text = [
      "describe('a', () => {",
      "  restubBeforeEach('A');",
      "  beforeAll(() => { vi.stubEnv('A', '1'); });",
      '});',
    ].join('\n');
    expect(onceStubs(text).map((hit) => hit.line)).toEqual([3]);
  });
});

describe('earlyUnstubs', () => {
  it('flags an unstub that runs before a stop in afterEach, afterAll or finally', () => {
    const text = [
      'afterEach(async () => {',
      '  vi.unstubAllEnvs();',
      '  await handle.stop();',
      '});',
      'try { run(); } finally {',
      '  vi.unstubAllEnvs();',
      '  server.close();',
      '}',
    ].join('\n');
    expect(earlyUnstubs(text).map((hit) => hit.line)).toEqual([2, 6]);
  });

  it('passes an unstub that runs last, and one inside a test body', () => {
    const text = [
      'afterEach(async () => {',
      '  await handle.stop();',
      '  vi.unstubAllEnvs();',
      '});',
      "it('x', async () => {",
      '  vi.unstubAllEnvs();',
      '  await run();',
      '});',
    ].join('\n');
    expect(earlyUnstubs(text)).toEqual([]);
  });
});

// Built from pieces so this file's own text starts nothing and it stays a unit test.
const CHILD = `import { spawn } from 'node:${['child', 'process'].join('_')}';\n`;
const SERVER = `await ${['ser', 've'].join('')}({ port: 0 });\n`;

function misnamedIn(files: Record<string, string>): { file: string; has: string; want: string }[] {
  const root = mkdtempSync(join(tmpdir(), 'hippo-test-names-'));
  try {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, 'tests', p)), { recursive: true });
      writeFileSync(join(root, 'tests', p), text);
    }
    return misnamedTests(join(root, 'tests'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('misnamedTests', () => {
  it('flags a test whose name does not match the child, server or nothing it starts', () => {
    expect(
      misnamedIn({
        'a.test.ts': CHILD,
        'b.process.test.ts': "import { x } from '../../src/x.js';\n",
        'c/d.test.ts': SERVER,
        'e.server.test.ts': CHILD + SERVER,
      }),
    ).toEqual([
      { file: 'tests/a.test.ts', has: 'unit', want: 'process' },
      { file: 'tests/b.process.test.ts', has: 'process', want: 'unit' },
      { file: 'tests/c/d.test.ts', has: 'unit', want: 'server' },
      { file: 'tests/e.server.test.ts', has: 'server', want: 'process' },
    ]);
  });

  it('puts a unit test with a long timeout of its own in the slow project, and leaves the slow name alone', () => {
    const withTimeout = (ms: string): string => `it('x', () => {\n}, ${ms});\n`;
    const files = {
      'long.test.ts': withTimeout('90_000'),
      'ok.test.ts': withTimeout('30_000'),
      'named.slow.test.ts': "import { x } from '../../src/x.js';\n",
    };
    expect(misnamedIn(files)).toEqual([{ file: 'tests/long.test.ts', has: 'unit', want: 'slow' }]);
  });

  it('follows a _helpers module that starts a child, through a helper that imports it', () => {
    const files = {
      '_helpers/run.ts': CHILD,
      '_helpers/wrap.ts': "export { run } from './run.js';\n",
      'f.test.ts': "import { run } from './_helpers/wrap.js';\n",
    };
    expect(misnamedIn(files)).toEqual([{ file: 'tests/f.test.ts', has: 'unit', want: 'process' }]);
  });

  it('follows a literal import() call to a module that starts a child, and ignores a type-only import()', () => {
    const files = {
      'lib/lazy.ts': CHILD,
      'lazy.process.test.ts': "const m = await import('./lib/lazy.js');\nvoid m;\n",
      'typed.process.test.ts': "type Lazy = typeof import('./lib/lazy.js');\n",
      'budget.test.ts': "vi.setConfig({ testTimeout: 20_000 });\ntype Lazy = typeof import('./lib/lazy.js');\n",
    };
    expect(misnamedIn(files)).toEqual([{ file: 'tests/typed.process.test.ts', has: 'process', want: 'unit' }]);
  });

  it('passes matching names, a plain unit test and an eval test the eval config runs', () => {
    const files = {
      'g.process.test.ts': CHILD,
      'g.server.test.ts': SERVER,
      'g.test.ts': "import { x } from '../../src/x.js';\n",
      'eval/token-eval-ab-run.test.ts': CHILD,
    };
    expect(misnamedIn(files)).toEqual([]);
  });

  it('flags a secret-looking env.ts read missing from ENV_SCRUBBED_IN_TESTS', () => {
    const source = [
      "export const a = text('A_API_KEY');",
      "export const b = text('B_TOKEN');",
      "export const c = trimmedText('HIPPO_TLS_CERT');",
      "export const d = posInt('HIPPO_PORT_MS');",
      "export const e = raw('HIPPO_HOME');",
    ].join(String.fromCharCode(10));
    expect(unscrubbedEnvReads(source, ['A_API_KEY'])).toEqual(['B_TOKEN', 'HIPPO_TLS_CERT']);
  });

  it('passes the real env.ts', () => {
    expect(unscrubbedEnvReads(readFileSync('src/base/util/env.ts', 'utf8'))).toEqual([]);
  });
});
