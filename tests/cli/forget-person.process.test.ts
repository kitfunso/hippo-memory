// `hippo forget --person` as a person runs it: a real terminal, and stores that another program holds.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { runCli } from '../../src/cli.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { forgetPersonCommand } from '../../src/surface/cli/forget-person.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { childEnv } from '../_helpers/with-fake-home.js';

const NAME = 'Anouk Verhaeghe';
const NAMED = `${NAME} likes the Cedar plan`;
const FACT = 'the cedar plan is liked';
const SHARED = { source: 'shared:shop:2026-02-02T00:00:00.000Z', created: '2026-01-02T00:00:00.000Z' };

let home: string;
let shop: string;

beforeEach(() => {
  home = makeRoot('person-home');
  shop = makeStore('person-shop').root;
  vi.stubEnv('HIPPO_HOME', home);
  for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
  registerWorkspace(home, dirname(shop));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

const texts = (root: string) => loadAllEntries(root, 'default').map((row) => row.content);
const both = () => [texts(home), texts(shop)];

async function hippoForget(flags: Record<string, string | boolean>) {
  const terminal = { isPerson: () => true, ask: () => Promise.resolve(NAME) };
  const command = { hippoRoot: shop, tenantId: 'default', args: [], flags };
  return runInProcess(() => forgetPersonCommand(command, terminal));
}

/** Runs `job` while another program holds the write lock of the store. */
async function whileHeld<T>(root: string, job: () => Promise<T>): Promise<T> {
  const other = new DatabaseSync(join(root, 'hippo.db'));
  other.exec('BEGIN IMMEDIATE');
  try {
    return await job();
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
}

describe('a store that another program holds', () => {
  it('a busy project: nothing changed there, "Not finished", and the second run ends the work', async () => {
    add(home, NAMED);
    add(shop, `${NAMED} too`);

    const first = await whileHeld(shop, () => hippoForget({ person: NAME }));

    expect(first.status).toBe(1);
    expect(first.stdout).toContain('! Not finished. Done in 1 of 2 folders.');
    expect(first.stdout).toContain(`${dirname(shop)} is busy: nothing is changed there.`);
    expect(both()).toEqual([[], [`${NAMED} too`]]);
    expect((await hippoForget({ person: NAME })).status).toBe(0);
    expect(both()).toEqual([[], []]);
  });

  it('a busy global store that holds the copy of a fact with no name in it: no project changes; the second run takes the copy too', async () => {
    const note = add(shop, NAMED, { created: SHARED.created });
    add(shop, FACT, { extractedFrom: note.id, created: note.created });
    add(home, FACT, SHARED);

    const first = await whileHeld(home, () => hippoForget({ person: NAME }));

    expect(first.stdout).toContain('the global store is busy: nothing is changed there, and no project is changed.');
    expect(first.status).toBe(1);
    expect(both()).toEqual([[FACT], expect.arrayContaining([NAMED, FACT])]);
    expect((await hippoForget({ person: NAME })).status).toBe(0);
    expect(both()).toEqual([[], []]);
  });

  it('undo when one store is busy: that store is unchanged, the others are back, the same command ends it', async () => {
    add(home, NAMED);
    add(shop, `${NAMED} too`);
    await hippoForget({ person: NAME });

    const first = await whileHeld(home, () => hippoForget({ undo: true }));

    expect(first.status).toBe(1);
    expect(first.stdout).toContain('the global store is busy: nothing is changed there.');
    expect(both()).toEqual([[], [`${NAMED} too`]]);
    expect((await hippoForget({ undo: true })).status).toBe(0);
    expect(both()).toEqual([[NAMED], [`${NAMED} too`]]);
    expect(existsSync(join(home, 'undo'))).toBe(true);
  });
});

describe('the command line', () => {
  const env = () => childEnv({ ...process.env, HOME: home, USERPROFILE: home, HIPPO_SKIP_SCHEDULE: '1' });

  it('a pipe can look but not delete, and not undo', () => {
    add(shop, NAMED);

    const look = hippoRun(['forget', '--person', NAME], {
      cwd: dirname(shop),
      env: env(),
      input: `${NAME}\n`,
    });

    expect(look.status).toBe(1);
    expect(look.stdout).toContain('This name is in 1 place. Nothing is changed.');
    expect(look.stdout).toContain('This command has no terminal to ask in.');
    expect(texts(shop)).toEqual([NAMED]);
  });

  it('names the Git history of a project that shares its store', async () => {
    add(shop, NAMED);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: dirname(shop), env: env() });
    git('init');
    git('add', '--force', '.hippo');

    const { stdout } = await hippoForget({ person: NAME });

    expect(stdout).toContain(`Git history of ${dirname(shop)} (it shares .hippo),`);
  });

  it('reads each --also and each --keep, and gives them all in the command for a person', async () => {
    const [red, blue] = [add(shop, `${NAMED} in red`), add(shop, `${NAMED} in blue`)];
    add(shop, 'A. Vhg called');
    const flags = `--also "A. Vhg" --also user:anouk --keep ${red.id} --keep ${blue.id}`;
    const args = flags.split(/ (?=--)| (?=user|mem|")/).map((word) => word.replaceAll('"', ''));

    const { stdout } = await runInProcess(() => runCli(['node', 'hippo', 'forget', '--person', NAME, ...args]));

    expect(stdout).toContain('This name is in 1 place.');
    expect(stdout).toContain(`  hippo forget --person "${NAME}" ${flags}\n`);
  });

  it.runIf(process.platform === 'linux')('a real terminal made with `script`: type the name, the delete runs', () => {
    add(shop, NAMED);
    const command = `'${process.execPath}' '${HIPPO_BIN}' forget --person '${NAME}'`;

    const { status, stdout } = spawnSync('script', ['-qec', command, '/dev/null'], {
      cwd: dirname(shop),
      env: env(),
      input: `${NAME}\n`,
      encoding: 'utf8',
    });

    expect(stdout).toContain('1 note deleted');
    expect(status).toBe(0);
    expect(texts(shop)).toEqual([]);
  });
});
