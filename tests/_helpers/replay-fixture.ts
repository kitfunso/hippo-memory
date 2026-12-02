import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';
import { formatJson, type DefectRow, type Ledger, type PlantEntry } from '../../scripts/defects/ledger.mjs';

export const ROOT = join(import.meta.dirname, '..', '..');
export const REPLAY = join(ROOT, 'scripts', 'defects', 'replay.mjs');
export const MODULES = join(ROOT, 'node_modules');
export const ASSERTION = 'reads the good value';
export const FAILURE = "to be 'good'";
export const OWNER_FILE = 'tests/property/fixture-owner.test.ts';
export const PIN_TEXT = JSON.stringify(`expected 'bad' ${FAILURE}`);

export const OWNER_TEST = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim()).toBe('good');
});
`;

export const ownerBeside = (other: string): string => `${OWNER_TEST}
${other}
`;

export const ownerWith = (
  hooks: string[],
  setupCode: string,
  body = "expect(value()).not.toBe('');",
): string => `import { readFileSync } from 'node:fs';
import { ${[...hooks, 'expect', 'it'].join(', ')} } from 'vitest';

const value = () => readFileSync(new URL('../../src/value.txt', import.meta.url), 'utf8').trim();
const refuse = (message: string): void => {
  if (value() !== 'good') throw new Error(message);
};

${setupCode}

it('${ASSERTION}', () => {
  ${body}
});
`;

export const PINNED_SKIPPED = `import { it } from 'vitest';

it('${ASSERTION}', (ctx) => {
  ctx.skip();
});
`;

export const FLIP_VALUE = `diff --git a/src/value.txt b/src/value.txt
--- a/src/value.txt
+++ b/src/value.txt
@@ -1 +1 @@
-good
+bad
`;

const folders: string[] = [];

export function dropFixtures(): void {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

export interface Fixture {
  readonly patch: string;
  readonly files: string[];
  readonly build?: PlantEntry['build'];
  readonly scripts?: Record<string, string>;
  readonly ownerTest?: string;
  readonly ownerFile?: string;
  readonly inside?: string;
  readonly failure?: string;
  readonly rawEntry?: (entry: PlantEntry) => object;
  readonly extra?: Record<string, string>;
}

export function fixture({
  patch,
  files,
  build = 'none',
  scripts = {},
  ownerTest = OWNER_TEST,
  ownerFile = OWNER_FILE,
  inside,
  failure = FAILURE,
  rawEntry = (entry) => entry,
  extra = {},
}: Fixture): string {
  const root = mkdtempSync(join(inside ?? tmpdir(), 'replay-fixture-'));
  folders.push(root);
  const row: DefectRow = {
    id: 'D-9001',
    behaviour: 'the value is not good',
    sources: ['abc1234'],
    state: 'written',
    test: ownerFile,
  };
  const ledger: Ledger = { frozenAt: 'abc1234', rows: [row], intake: [] };
  const entry: PlantEntry = {
    id: 'D-9001',
    patch: 'tests/property/plants/D-9001.patch',
    files,
    owner: row.state === 'written' ? row.test : '',
    assertion: ASSERTION,
    failure,
    build,
  };
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  put('package.json', JSON.stringify({ type: 'module', scripts }));
  put('src/value.txt', 'good\n');
  put('src/other.txt', 'a\n');
  put(ownerFile, ownerTest);
  put('tests/property/defect-ledger.json', formatJson(ledger));
  put('tests/property/plants/index.json', JSON.stringify([rawEntry(entry)]));
  put('tests/property/plants/D-9001.patch', patch);
  for (const [file, text] of Object.entries(extra)) put(file, text);
  spawnSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

export interface Phase {
  readonly result: string;
  readonly kind?: string;
  readonly detail: string;
}

export interface Replayed {
  readonly status: number | null;
  readonly stdout: string;
  readonly report: {
    results: Array<{
      verdict: string;
      reason: string | null;
      clean: Phase;
      plant: Phase | null;
      restore: Phase | null;
    }>;
  };
}

export function replayWith(root: string, env: NodeJS.ProcessEnv, ...flags: string[]): Replayed {
  const done = spawnSync(process.execPath, [REPLAY, '--root', root, '--node-modules', MODULES, ...flags, 'D-9001'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const stdout = done.stdout ?? '';
  const report = flags.includes('--json') ? JSON.parse(stdout) : { results: [] };
  return { status: done.status, stdout, report };
}

export const replay = (root: string, ...flags: string[]): Replayed => replayWith(root, {}, ...flags);

export const ledgerText = (root: string): string =>
  readFileSync(join(root, 'tests/property/defect-ledger.json'), 'utf8');

export function fakeModules(script: string): string {
  const fake = scratchDir('replay-fake-');
  mkdirSync(join(fake, 'vitest'));
  writeFileSync(join(fake, 'vitest', 'vitest.mjs'), script);
  symlinkSync(join(MODULES, 'typescript'), join(fake, 'typescript'), 'junction');
  return fake;
}

export function unprovenOnPlant(done: Replayed, detail: string): void {
  const [result] = done.report.results;
  expect(done.status).toBe(2);
  expect(result?.verdict).toBe('unproven');
  expect(result?.clean.result).toBe('PASS');
  expect(result?.plant?.result).toBe('SETUP');
  expect(result?.plant?.detail).toContain(detail);
  expect(result?.reason).toContain(detail);
  expect(result?.restore).toBeNull();
}

export function unprovenOnClean(done: Replayed, detail: string): void {
  const [result] = done.report.results;
  expect(done.status).toBe(2);
  expect(result?.verdict).toBe('unproven');
  expect(result?.clean).toMatchObject({ result: 'SETUP', kind: 'setup' });
  expect(result?.clean.detail).toContain(detail);
  expect(result?.plant).toBeNull();
}
