import { afterEach, expect, it, vi } from 'vitest';
import { openHippoDbReadOnly } from '../../src/db/open.js';
import { sqliteStore } from '../../src/entry/store-kit.js';
import { realpathOfNearest } from '../../src/host/real-path.js';
import { entryHost } from '../../src/surface/entry-infra.js';
import { cliMachine } from '../../src/surface/cli/api-context.js';
import { runCliCommand } from '../../src/surface/cli/cli-runtime.js';
import { globalLink } from '../_helpers/moved-global.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

function sessionRows(root: string, session: string): number {
  const db = openHippoDbReadOnly(root);
  try {
    return Number(db.prepare('SELECT count(*) AS n FROM token_ledger WHERE session_id = ?').get(session)?.['n']);
  } finally {
    db.close();
  }
}

it('a store-kit sqliteStore opened through the HIPPO_HOME link writes to the folder its global identity names after the link moves', async ({
  skip,
}) => {
  const home = globalLink('kit-store');
  if (home === null) return skip('this machine cannot make a folder link');
  vi.stubEnv('HIPPO_HOME', home.link);
  const store = sqliteStore(home.link);
  try {
    home.move();
    await store.ledger.pilotArm('default', 's-kit', 1, { write: true });
  } finally {
    await store.close();
  }
  expect([sessionRows(home.started, 's-kit'), sessionRows(home.moved, 's-kit')]).toEqual([1, 0]);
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
