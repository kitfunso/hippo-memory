import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'checks', 'check-switch-exhaustive.mjs');
const TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2022', strict: true, noEmit: true, noLib: true },
  include: ['src'],
});
const MISSED = [
  "type Kind = 'a' | 'b';",
  'export function label(kind: Kind) {',
  '  switch (kind) {',
  "    case 'a':",
  "      return 'A';",
  '  }',
  '}',
].join('\n');
const COMPLETE = MISSED.replace("return 'A';", "return 'A';\n    case 'b':\n      return 'B';");
const NO_UNION = 'export function label(text: string) {\n  switch (text) {\n    default:\n      return text;\n  }\n}\n';

describe('check-switch-exhaustive command', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'switch-exhaustive-cli-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function project(body: string): void {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'tsconfig.json'), TSCONFIG, 'utf8');
    writeFileSync(join(dir, 'src', 'entry.ts'), body, 'utf8');
  }

  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf-8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('exits 1 and prints one line for each missed member', () => {
    project(MISSED);
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("src/entry.ts:3 kind has no case for 'b'");
  });

  it('prints the same line with --report and exits 0', () => {
    project(MISSED);
    const r = run('--report');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("src/entry.ts:3 kind has no case for 'b'");
  });

  it('exits 0 when every member has a case', () => {
    project(COMPLETE);
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 closed-union switches');
  });

  it('exits non-zero with its error when tsconfig.json is missing', () => {
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('cannot read tsconfig.json');
  });

  it('exits non-zero, not 0, when src holds no closed-union switch to read', () => {
    project(NO_UNION);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('0 closed-union switches');
  });

  it('exits non-zero on a flag it does not know', () => {
    project(COMPLETE);
    const r = run('--fix');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('unknown argument --fix');
  });
});
