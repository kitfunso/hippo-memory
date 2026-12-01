import { afterEach, expect, it, vi } from 'vitest';
import { realpathOfNearest } from '../../src/host/real-path.js';
import { entryHost } from '../../src/surface/entry-infra.js';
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
