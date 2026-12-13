// The star line after `hippo init`: once per machine, interactive terminals only.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maybeAskForStar } from '../../src/surface/cli/star-ask.js';

describe('maybeAskForStar', () => {
  let root: string;
  let out: string[];
  const noEnv: NodeJS.ProcessEnv = {};
  const tty = { isTTY: true, env: noEnv };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-star-'));
    out = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const shown = () =>
    out.filter((l) => l.includes('A star helps other developers find it: https://github.com/kitfunso/hippo-memory'))
      .length;

  it('prints once on a TTY and not on the second init', () => {
    maybeAskForStar(root, {}, tty);
    maybeAskForStar(root, {}, tty);
    expect(shown()).toBe(1);
    expect(fs.existsSync(path.join(root, '.star-ask-shown'))).toBe(true);
  });

  it('stays quiet when CI=1', () => {
    maybeAskForStar(root, {}, { isTTY: true, env: { CI: '1' } });
    expect(shown()).toBe(0);
  });

  it('stays quiet with --json', () => {
    maybeAskForStar(root, { json: true }, tty);
    expect(shown()).toBe(0);
  });

  it('stays quiet when stdout is not a TTY', () => {
    maybeAskForStar(root, {}, { isTTY: false, env: {} });
    expect(shown()).toBe(0);
  });
});
