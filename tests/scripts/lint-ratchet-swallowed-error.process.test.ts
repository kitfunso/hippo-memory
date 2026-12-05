import { describe, it, expect } from 'vitest';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO = join(import.meta.dirname, '..', '..');
const RATCHET = join(REPO, 'scripts', 'checks', 'check-lint-ratchet.mjs');
const removeLink = process.platform === 'win32' ? rmdirSync : unlinkSync;
const stripTypes = process.features.typescript === false ? ['--experimental-strip-types'] : [];
const NODE_OPTIONS = [process.env.NODE_OPTIONS, ...stripTypes].filter(Boolean).join(' ');

function ratchetOn(source: string, file = 'case.ts') {
  const root = mkdtempSync(join(tmpdir(), 'hippo-lint-ratchet-'));
  const modules = join(root, 'node_modules');
  try {
    cpSync(join(REPO, '.oxlintrc.json'), join(root, '.oxlintrc.json'));
    cpSync(join(REPO, 'tools', 'oxlint'), join(root, 'tools', 'oxlint'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(root, '.oxlint-baseline.json'), '{}\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', file), source);
    symlinkSync(join(REPO, 'node_modules'), modules, 'junction');
    const r = spawnSync(process.execPath, [RATCHET], {
      cwd: root,
      encoding: 'utf-8',
      env: { ...process.env, NODE_OPTIONS },
    });
    const rose = r.stderr.split('\n').filter((line) => line.startsWith('  '));
    return { status: r.status, rose, output: r.stdout + r.stderr };
  } finally {
    if (lstatSync(modules, { throwIfNoEntry: false }) !== undefined) removeLink(modules);
    rmSync(root, { recursive: true, force: true });
  }
}

describe('check-lint-ratchet.mjs with no-swallowed-error', () => {
  it('fails on a new catch that does nothing, comments or not', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      'export function run(g: () => void): void {\n  try {\n    g();\n  } catch {\n    // ignore\n  }\n}\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([expect.stringMatching(/no-swallowed-error.*: 0 -> 1$/)]);
  });

  it('fails on a new rejection handler that does nothing', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      'export function run(p: Promise<number>, onValue: (n: number) => void): void {\n  p.then(onValue, () => undefined);\n}\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([expect.stringMatching(/no-swallowed-error.*: 0 -> 1$/)]);
  });

  it('fails on a new disable comment that hides a catch that does nothing', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      'export function run(g: () => void): void {\n  try {\n    g();\n  } catch {} // oxlint-disable-line anti-slop/no-swallowed-error\n}\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([expect.stringMatching(/disable-directive\(anti-slop\/no-swallowed-error\): 0 -> 1$/)]);
  });

  it('counts each rule a disable comment names, on every line of the comment', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      'export function run(g: () => void): void {\n  try {\n    g();\n  } catch {} /* oxlint-disable-line no-control-regex,\n    anti-slop/no-swallowed-error */\n}\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([
      expect.stringMatching(/disable-directive\(anti-slop\/no-swallowed-error\): 0 -> 1$/),
      expect.stringMatching(/disable-directive\(no-control-regex\): 0 -> 1$/),
    ]);
  });

  it('counts each file-wide disable comment, also a repeated one', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      '/* oxlint-disable anti-slop/no-swallowed-error */\n/* oxlint-disable anti-slop/no-swallowed-error */\nexport function run(g: () => void): void {\n  try {\n    g();\n  } catch {}\n}\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([expect.stringMatching(/disable-directive\(anti-slop\/no-swallowed-error\): 0 -> 2$/)]);
  });

  it('counts a disable comment under its rule when an enable comment closes it', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      '/* oxlint-disable anti-slop/no-swallowed-error */\nexport function run(g: () => void): void {\n  try {\n    g();\n  } catch {}\n}\n/* oxlint-enable anti-slop/no-swallowed-error */\n',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([expect.stringMatching(/disable-directive\(anti-slop\/no-swallowed-error\): 0 -> 1$/)]);
  });

  it('counts the disable comments of every script block in an Astro file', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      '---\ntry {\n  g();\n} catch {} // oxlint-disable-line anti-slop/no-swallowed-error\n---\n<script>\n  // oxlint-disable-next-line no-console\n  console.log(1);\n</script>\n',
      'case.astro',
    );
    expect(r.status, r.output).toBe(1);
    expect(r.rose).toEqual([
      expect.stringMatching(/disable-directive\(anti-slop\/no-swallowed-error\): 0 -> 1$/),
      expect.stringMatching(/disable-directive\(no-console\): 0 -> 1$/),
    ]);
  });

  it('passes when the catch rethrows with its cause', { timeout: 60_000 }, () => {
    const r = ratchetOn(
      "export function run(g: () => void): void {\n  try {\n    g();\n  } catch (err) {\n    throw new Error('run failed', { cause: err });\n  }\n}\n",
    );
    expect(r.status, r.output).toBe(0);
  });
});
