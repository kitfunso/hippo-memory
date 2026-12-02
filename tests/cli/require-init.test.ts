// requireInit stops its verb by throwing CliExit, so a caller or a test can catch it and runCli still sets the exit code.
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliGlobalRoot } from '../../src/surface/cli/cli-global.js';
import { CliExit } from '../../src/surface/cli/exit.js';
import { requireInit } from '../../src/surface/cli/shared.js';
import { makeRoot } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('requireInit', () => {
  it('throws CliExit with code 1 after printing the no-store message, without ending the process', () => {
    const root = makeRoot('require-init', { init: false });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit was called');
    });
    const errs = vi.spyOn(console, 'error').mockImplementation(() => {});

    let thrown: unknown;
    try {
      requireInit(root);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(CliExit);
    expect(thrown).toMatchObject({ code: 1 });
    expect(exit).not.toHaveBeenCalled();
    expect(String(errs.mock.calls[0]?.[0])).toMatch(/^No hippo store at .*\. Run `hippo init` first\.$/);
  });

  it('names the global store when HIPPO_HOME reaches a folder not made yet through a link', ({ skip }) => {
    const link = join(makeRoot('require-init-link', { init: false }), 'to');
    if (!trySymlink(makeRoot('require-init-real', { init: false }), link, 'junction')) {
      return skip('this machine cannot make a folder link');
    }
    vi.stubEnv('HIPPO_HOME', join(link, 'home'));
    const errs = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => requireInit(cliGlobalRoot())).toThrow(CliExit);

    expect(String(errs.mock.calls[0]?.[0])).toMatch(
      /^No global hippo store at .*\. Run `hippo init --global` first\.$/,
    );
  });

  it('returns for an initialised store', () => {
    const root = makeRoot('require-init-ok');
    const exit = vi.spyOn(process, 'exit');
    const errs = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(requireInit(root)).toBeUndefined();

    expect(errs).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});
