import { afterEach, expect, it, vi } from 'vitest';
import { realpathOfNearest } from '../../src/host/real-path.js';
import { entryHost } from '../../src/surface/entry-infra.js';
import { cliMachine } from '../../src/surface/cli/api-context.js';
import { runCliCommand } from '../../src/surface/cli/cli-runtime.js';
import { globalLink } from '../_helpers/moved-global.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('the entry host takes the folder a moved HIPPO_HOME link now points at', ({ skip }) => {
  const home = globalLink('entry-host');
  if (home === null) return skip('this machine cannot make a folder link');
  vi.stubEnv('HIPPO_HOME', home.link);
  expect(entryHost().isGlobalRoot(home.started)).toBe(true);
  home.move();
  const host = entryHost();
  expect([host.isGlobalRoot(home.moved), host.isGlobalRoot(home.started), host.globalRoot()]).toEqual([
    true,
    false,
    realpathOfNearest(home.moved),
  ]);
});

it('a CLI import machine keeps the folder the HIPPO_HOME link named when it was built', async ({ skip }) => {
  const home = globalLink('cli-machine');
  if (home === null) return skip('this machine cannot make a folder link');
  vi.stubEnv('HIPPO_HOME', home.link);
  await runCliCommand(async () => {
    const machine = cliMachine();
    home.move();
    expect([machine.globalRoot(), machine.isGlobalRoot(machine.globalRoot())]).toEqual([
      realpathOfNearest(home.started),
      true,
    ]);
  });
});
