import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { EVAL_TESTS } from '../../scripts/lib/test-classes.mjs';

interface Owner {
  readonly file: string;
  readonly reason: string;
}

const owners: Owner[] = JSON.parse(readFileSync('scripts/ci/windows-owners.json', 'utf8'));

describe('the Windows lane test list', () => {
  it('lists test files that exist, once each', () => {
    const files = owners.map((o) => o.file);
    for (const file of files) expect(existsSync(file), file).toBe(true);
    expect(new Set(files).size).toBe(files.length);
  });

  it('lists only test files a PR run reaches', () => {
    for (const { file } of owners) {
      expect(file, file).toMatch(/^tests\/.+\.test\.(?:ts|mjs)$/);
      expect(EVAL_TESTS, file).not.toContain(file);
    }
  });

  it('gives each file a one-word reason, with every owner kind present', () => {
    for (const { file, reason } of owners) expect(reason, file).toMatch(/^[a-z]+$/);
    const kinds = new Set(owners.map((o) => o.reason));
    for (const kind of ['host', 'hooks', 'acl', 'junction', 'process', 'timing']) expect(kinds, kind).toContain(kind);
  });

  it('lists the codex wrapper test, whose Windows-only cases cover the .cmd shim install and repair', () => {
    expect(owners).toContainEqual({ file: 'tests/hooks/codex-wrapper.process.test.ts', reason: 'hooks' });
  });

  it('lists the tests whose Windows run broke master or never ran on a PR', () => {
    const files = owners.map((o) => o.file);
    for (const file of [
      'tests/server/server-sleep-route.process.test.ts',
      'tests/hooks/copilot-setup.test.ts',
      'tests/hooks/mcp-config-hosts.test.ts',
    ]) {
      expect(files, file).toContain(file);
    }
  });

  it('lists the test whose Windows run broke its limit', () => {
    expect(owners).toContainEqual({ file: 'tests/store/summaries-batch-children.test.ts', reason: 'timing' });
  });

  it('ci.yml runs every part of the lane, so each listed file runs on a PR', () => {
    const parts = [
      ...readFileSync('.github/workflows/ci.yml', 'utf8').matchAll(/windows-tests\.mjs (\d+)\/(\d+)/g),
    ].map(([, part, of]) => `${part}/${of}`);
    const count = Number(parts[0]?.split('/')[1]);
    expect(count).toBeGreaterThan(0);
    expect(parts.sort()).toEqual(Array.from({ length: count }, (_, at) => `${at + 1}/${count}`).sort());
  });

  it('lists the hook bench pairs test, whose CPU meter cases run only on Windows', () => {
    expect(owners).toContainEqual({ file: 'tests/scripts/http-prompt-hook-pairs.process.test.ts', reason: 'process' });
  });
});
