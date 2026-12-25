import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stampOriginProjectForImport } from '../../src/store/sqlite/entries/entry-row.js';
import { createHost } from '../../src/host/host.js';
import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { getGlobalRoot } from '../../src/host/global-store.js';
import { shareMemory } from '../../src/domain/sharing/share.js';
import { syncGlobalToLocal } from '../../src/domain/sharing/global-sync.js';
import type { HippoStore } from '../../src/base/ports/store.js';
import { StoreNotPortedError } from '../../src/base/util/store-blocked.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { forAll, pick } from '../_helpers/property.js';
import {
  adminActor,
  autoShareToGlobal,
  sharePeers,
  shareToGlobal,
  sleepWholeStore,
  syncFromGlobal,
} from '../../src/api/index.js';
import { promote } from '../../src/api/memories/promote.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { originFromSource } from '../../src/host/project-identity.js';
import { projectNameRepairOnce } from '../../src/api/objects/projects.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import { sqliteReach, sqliteStore } from '../_helpers/env-global-opens.js';
import { saveCompaction } from '../../src/surface/capture/compaction-record.js';
import { COMPACTION_MEMORY_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { summaryWith } from '../_helpers/compaction-hooks.js';
import { sharedEntry, sharingStores } from '../_helpers/sharing-stores.js';
import { compactionFolder } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import {
  copyToGlobal,
  writeEntry,
  readEntry,
  loadAllEntries,
  batchWriteAndDeleteInFolder,
} from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { initTestStore } from '../_helpers/store-template.js';
import { TEST_ACTOR, TEST_DETACHED, TEST_RUN } from '../_helpers/test-run.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

let tmp: string;

beforeEach(() => {
  tmp = makeRoot('shared-origin', { init: false });
  vi.stubEnv('HIPPO_HOME', path.join(tmp, 'global'));
});

interface Layout {
  readonly store: string;
  readonly folderStamp: string;
}

/** a: a server folder with no project marker (stamps ''); b: a store inside a git checkout (stamps 'team'). */
function layouts(flagged: boolean): readonly Layout[] {
  const a = path.join(tmp, 'a', 'srv', 'hippo-team');
  const teamDir = path.join(tmp, 'b', 'team');
  fs.mkdirSync(path.join(teamDir, '.git'), { recursive: true });
  const b = path.join(teamDir, '.hippo');
  for (const store of [a, b]) {
    fs.mkdirSync(store, { recursive: true });
    initTestStore(store);
    if (flagged) fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ sharedStore: true }));
  }
  return [
    { store: a, folderStamp: '' },
    { store: b, folderStamp: 'team' },
  ];
}

/** A NULL-origin row with its own text per folder: a share of a text the global store holds writes nothing. */
function rowToShare(store: string): MemoryEntry {
  return { ...createMemory(`the runbook index lives in the wiki of ${path.basename(store)}`), originProject: null };
}

function originOf(store: string, id: string): string | null | undefined {
  return readEntry(store, id)?.originProject;
}

describe('shared store origin stamp', () => {
  it('writeEntry of a fresh memory stamps NULL on a flagged store', () => {
    for (const { store } of layouts(true)) {
      const entry = createMemory('the deploy window closes at five on fridays');
      writeEntry(store, entry);
      expect(originOf(store, entry.id)).toBeNull();
    }
  });

  it('an unflagged store keeps the folder stamp', () => {
    for (const { store, folderStamp } of layouts(false)) {
      const entry = createMemory('the deploy window closes at five on fridays');
      writeEntry(store, entry);
      expect(originOf(store, entry.id)).toBe(folderStamp);
    }
  });

  it('a flagged store keeps an explicit origin', () => {
    for (const { store } of layouts(true)) {
      const entry = { ...createMemory('the billing queue drains before a migration'), originProject: 'acme/app' };
      writeEntry(store, entry);
      expect(originOf(store, entry.id)).toBe('acme/app');
    }
  });

  it('the batch write path stamps NULL on a flagged store', () => {
    for (const { store } of layouts(true)) {
      batchWriteAndDeleteInFolder(store, [createMemory('a consolidated summary of the release notes')], []);
      const [entry] = loadAllEntries(store, 'default');
      expect(entry?.originProject).toBeNull();
    }
  });

  it('the import stamp gives NULL with no source evidence and keeps the source evidence', () => {
    for (const { store } of layouts(true)) {
      expect(
        stampOriginProjectForImport(createHost(hippoHomeDir()), store, createMemory('an imported row')).originProject,
      ).toBeNull();
      const shared = createMemory('an imported shared row', { source: 'shared:proj:2026-01-01T00:00:00Z' });
      expect(stampOriginProjectForImport(createHost(hippoHomeDir()), store, shared).originProject).toBe('proj');
    }
  });

  it('a promote on a store with no folderFiles answers not-ported whatever its reach', async () => {
    for (const { store } of layouts(false)) {
      const entry = createMemory('the ferry timetable changes in october');
      writeEntry(store, entry);
      const ctx = apiCtx(store, 'default', adminActor('test'));
      const unported: HippoStore = { ...ctx.store, folderFiles: undefined };
      const bare = { ...ctx, reach: undefined, store: unported };
      await expect(promote(bare, entry.id)).rejects.toBeInstanceOf(StoreNotPortedError);
    }
  });

  it('a promote on a flagged store copies nothing, and a share of a NULL row stays NULL in the global copy, labelled shared::', async () => {
    for (const { store } of layouts(true)) {
      const entry = { ...createMemory('the handbook lives in the wiki under ops'), originProject: null };
      writeEntry(store, entry);
      const globalDb = path.join(getGlobalRoot(), 'hippo.db');
      const globalRows = (): number =>
        fs.existsSync(globalDb) ? loadAllEntries(getGlobalRoot(), 'default').length : 0;
      const before = globalRows();
      const promoted = await promote(apiCtx(store, 'default', adminActor('test')), entry.id);
      expect(promoted.globalId).toBe(entry.id);
      expect(globalRows()).toBe(before);
      const toShare = rowToShare(store);
      writeEntry(store, toShare);
      const shared = sharedEntry(
        await shareMemory(...sharingStores(store), toShare.id, {
          actor: TEST_ACTOR,
          embed: TEST_RUN,
          detached: TEST_DETACHED,
          tenantId: 'default',
          force: true,
          skipEmbed: true,
        }),
      );
      expect(shared.source.startsWith('shared::')).toBe(true);
      expect(originFromSource(shared.source)).toBeNull();
      expect(originOf(getGlobalRoot(), shared.id)).toBeNull();
    }
  });

  it('a NULL row from an unflagged store gets the folder stamp and the folder label in the global copy', async () => {
    for (const { store, folderStamp } of layouts(false)) {
      const entry = { ...createMemory('the handbook lives in the wiki under ops'), originProject: null };
      writeEntry(store, entry);
      const promoted = await copyToGlobal(store, entry.id);
      expect(originOf(getGlobalRoot(), promoted.id)).toBe(folderStamp);
      expect(promoted.source).toBe(`promoted:${store}`);
      const toShare = rowToShare(store);
      writeEntry(store, toShare);
      const shared = sharedEntry(
        await shareMemory(...sharingStores(store), toShare.id, {
          actor: TEST_ACTOR,
          embed: TEST_RUN,
          detached: TEST_DETACHED,
          tenantId: 'default',
          force: true,
          skipEmbed: true,
        }),
      );
      const label = folderStamp === '' ? path.basename(path.dirname(store)) : folderStamp;
      expect(shared.source.startsWith(`shared:${label}:`)).toBe(true);
      expect(shared.originProject).toBe(folderStamp);
    }
  });

  it('hippo sync refuses a flagged store and copies nothing', async () => {
    initTestStore(getGlobalRoot());
    writeEntry(getGlobalRoot(), { ...createMemory('my personal shell aliases live in dotfiles'), originProject: '' });
    for (const { store } of layouts(true)) {
      await expect(
        syncGlobalToLocal(...sharingStores(store, getGlobalRoot()), { embed: TEST_RUN, detached: TEST_DETACHED }),
      ).rejects.toThrow(BadRequestError);
      expect(loadAllEntries(store, 'default')).toHaveLength(0);
    }
  });

  it('hippo sync into an unflagged store copies as before', async () => {
    initTestStore(getGlobalRoot());
    writeEntry(getGlobalRoot(), { ...createMemory('my personal shell aliases live in dotfiles'), originProject: '' });
    for (const { store } of layouts(false)) {
      expect(
        await syncGlobalToLocal(...sharingStores(store, getGlobalRoot()), { embed: TEST_RUN, detached: TEST_DETACHED }),
      ).toBe(1);
      expect(loadAllEntries(store, 'default')).toHaveLength(1);
    }
  });

  it('hippo sync retires a copy whose global row was replaced since', async () => {
    const home = getGlobalRoot();
    initTestStore(home);
    const old = { ...createMemory('the api port is 4000'), originProject: '' };
    writeEntry(home, old);
    const { store } = layouts(false)[0]!;
    const sync = () => syncGlobalToLocal(...sharingStores(store, home), { embed: TEST_RUN, detached: TEST_DETACHED });
    await sync();
    const next = { ...createMemory('the api port is 5000'), originProject: '' };
    writeEntry(home, { ...old, supersededBy: next.id });
    writeEntry(home, next);

    expect(await sync()).toBe(1);
    expect(loadAllEntries(store, 'default').filter((e) => !e.supersededBy)).toMatchObject([{ id: next.id }]);
  });

  it('a flagged NULL row comes back NULL when the emptied store opens and reads its markdown mirror', () => {
    for (const { store } of layouts(true)) {
      const entry = { ...createMemory('the on-call rota changes on mondays'), originProject: null };
      writeEntry(store, entry);
      const db = openHippoDb(store);
      try {
        db.prepare('DELETE FROM memories WHERE id = ?').run(entry.id);
      } finally {
        closeHippoDb(db);
      }
      initTestStore(store);
      expect(originOf(store, entry.id)).toBeNull();
    }
  });
});

const GOTCHA_A = 'gotcha: the nightly export job truncates unicode names, set the client encoding first';
const GOTCHA_B = 'gotcha: the staging proxy drops long headers, shorten the cookie before retrying';

function highValue(tenantId: string, text: string): MemoryEntry {
  return createMemory(text, { tenantId, pinned: true, tags: ['error', 'gotcha'] });
}

function flaggedLayout(index: number): Layout {
  const layout = layouts(true)[index];
  if (layout === undefined) throw new Error(`no layout ${index}`);
  return layout;
}

function plainStore(): string {
  const store = path.join(tmp, 'plain', '.hippo');
  fs.mkdirSync(store, { recursive: true });
  initTestStore(store);
  return store;
}

describe('a shared store and the operator global store', () => {
  beforeEach(() => {
    initTestStore(getGlobalRoot());
  });

  it("a shared store's reach has no global target, from its config.json or the transport flag", () => {
    for (const { store: hippoRoot } of layouts(true)) {
      expect(sqliteReach({ hippoRoot, store: sqliteStore(hippoRoot) }).globalTarget).toBeUndefined();
    }
    const plain = plainStore();
    expect(sqliteReach({ hippoRoot: plain, store: sqliteStore(plain), shared: true }).globalTarget).toBeUndefined();
    expect(sqliteReach({ hippoRoot: plain, store: sqliteStore(plain) }).globalTarget).toBeDefined();
  });

  it('a reach has a global target exactly when neither its config.json nor the transport marks it shared', async () => {
    const flags = [undefined, true, false] as const;
    const stores = new Map(
      flags.map((flag) => {
        const root = path.join(tmp, `reach-${String(flag)}`, '.hippo');
        fs.mkdirSync(root, { recursive: true });
        initTestStore(root);
        if (flag !== undefined) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ sharedStore: flag }));
        return [flag, root] as const;
      }),
    );
    for (const [config, transport] of flags.flatMap((c) => flags.map((t) => [c, t] as const))) {
      const hippoRoot = stores.get(config)!;
      const reach = sqliteReach({ hippoRoot, store: sqliteStore(hippoRoot), shared: transport });
      const shared = config === true || transport === true;
      expect(
        { globalTarget: reach.globalTarget !== undefined, shared: reach.shared },
        `config ${config}, transport ${transport}`,
      ).toEqual({ globalTarget: !shared, shared });
    }
  });

  it.each([
    { name: 'a server folder', index: 0 },
    { name: 'a checkout', index: 1 },
  ])("a sleep on a shared store in $name copies no tenant's row to the operator global store", async ({ index }) => {
    const { store } = flaggedLayout(index);
    writeEntry(store, highValue('tenant_a', GOTCHA_A));
    writeEntry(store, highValue('tenant_b', GOTCHA_B));
    const result = await sleepWholeStore(apiCtx(store, 'tenant_a'), {});
    expect(result.shared).toBeUndefined();
    expect(loadAllEntries(getGlobalRoot(), 'tenant_a')).toEqual([]);
    expect(loadAllEntries(getGlobalRoot(), 'tenant_b')).toEqual([]);
  });

  it('a reach marked shared shares nothing on sleep, even with a global target', async () => {
    const plain = plainStore();
    writeEntry(plain, highValue('tenant_b', GOTCHA_B));
    const base = apiCtx(plain, 'tenant_b');
    if (base.reach === undefined) throw new Error('apiCtx builds a reach');
    const ctx = { ...base, reach: { ...base.reach, shared: true } };
    expect(ctx.reach.globalTarget).toBeDefined();
    const result = await sleepWholeStore(ctx, {});
    expect(result.shared).toBeUndefined();
    expect(loadAllEntries(getGlobalRoot(), 'tenant_b')).toEqual([]);
  });

  it('share, auto-share, peers and sync on a shared store refuse with the reason and copy nothing', async () => {
    writeEntry(getGlobalRoot(), { ...createMemory('my personal shell aliases live in dotfiles'), originProject: '' });
    const { store } = flaggedLayout(0);
    const row = highValue('tenant_b', GOTCHA_B);
    writeEntry(store, row);
    const ctx = apiCtx(store, 'tenant_b');
    const calls: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      [
        'share',
        async () => {
          await shareToGlobal(ctx, parseMemoryId(row.id), { force: true });
        },
      ],
      [
        'auto-share',
        async () => {
          await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });
        },
      ],
      [
        'peers',
        async () => {
          await sharePeers(ctx);
        },
      ],
      [
        'sync',
        async () => {
          await syncFromGlobal(ctx, { includeCrossProject: true });
        },
      ],
    ];
    for (const [action, call] of calls) {
      const refused = call();
      await expect(refused, action).rejects.toBeInstanceOf(BadRequestError);
      await expect(refused, action).rejects.toThrow(new RegExp(`^${action} is off on a shared store: `));
    }
    expect(loadAllEntries(getGlobalRoot(), 'tenant_b')).toEqual([]);
    expect(loadAllEntries(store, 'tenant_b').map((e) => e.id)).toEqual([row.id]);
    expect(loadAllEntries(store, 'default')).toEqual([]);
  });

  it('hippo share in a shared folder says why, exits 1 and copies nothing', async () => {
    const { store } = flaggedLayout(1);
    const row = highValue('default', GOTCHA_A);
    writeEntry(store, row);
    const result = await runCliAs(['share', row.id, '--force'], { cwd: path.dirname(store) });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('share is off on a shared store: ');
    expect(loadAllEntries(getGlobalRoot(), 'default')).toEqual([]);
  });

  it('hippo sync in a shared folder says why and exits 1 when the operator has no global store', async () => {
    vi.stubEnv('HIPPO_HOME', path.join(tmp, 'no-global'));
    const { store } = flaggedLayout(1);
    const result = await runCliAs(['sync'], { cwd: path.dirname(store) });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('sync is off on a shared store: ');
    expect(result.stdout).not.toContain('No global store found');
    expect(fs.existsSync(path.join(tmp, 'no-global'))).toBe(false);
  });

  it('hippo sync in a plain folder with no global store prints the setup hint, exits 0 and creates no global folder', async () => {
    const noGlobal = path.join(tmp, 'no-global');
    vi.stubEnv('HIPPO_HOME', noGlobal);
    const plain = plainStore();
    const result = await runCliAs(['sync'], { cwd: path.dirname(plain) });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('No global store found');
    expect(fs.existsSync(noGlobal)).toBe(false);
  });
});

describe('a quarantined row and the operator global store', () => {
  it('share, auto-share and promote copy no quarantined row to the global store, whatever scope held it', async () => {
    initTestStore(getGlobalRoot());
    const store = plainStore();
    const ctx = apiCtx(store, 'default');
    const answer = (call: Promise<{ readonly kind: string }>) =>
      call.then(
        (r) => r.kind,
        (e: Error) => e.message,
      );
    const heldFrom = pick(['team:ops', 'slack:private:C1', 'github:private:acme/app', 'Slack:Private:C2']);
    let run = 0;
    await forAll(0x8484, 3, heldFrom, async (drawn) => {
      const seen = [];
      const expected = [];
      const held: string[] = [];
      const open: string[] = [];
      for (const original of [null, drawn]) {
        const train = run++;
        const text = (what: string) => `gotcha: release train ${train} is ${what}, check the smoke suite first`;
        const tagged = { pinned: true, tags: ['error', 'gotcha'] };
        const row = createMemory(text('held'), { ...tagged, scope: `quarantine:private:${original ?? 'unscoped'}` });
        writeEntry(store, row);
        writeEntry(store, createMemory(text('open'), { ...tagged, scope: original }));
        held.push(text('held'));
        open.push(text('open'));
        const id = parseMemoryId(row.id);
        seen.push({
          original,
          share: [
            await answer(shareToGlobal(ctx, id, { force: false })),
            await answer(shareToGlobal(ctx, id, { force: true })),
          ],
          promote: await promote(ctx, row.id).then(
            () => 'promoted',
            (e: Error) => e.message,
          ),
        });
        const why = `it is quarantined pending review. Approve it first via 'hippo quarantine approve ${row.id}'.`;
        expected.push({
          original,
          share: [`Refusing to share ${row.id}: ${why}`, `Refusing to share ${row.id}: ${why}`],
          promote: `Refusing to promote ${row.id}: ${why}`,
        });
      }
      const ours = (texts: ReadonlyArray<string>) => texts.filter((t) => held.includes(t) || open.includes(t)).sort();
      const autoShared = await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });
      seen.push({
        autoShared: ours(autoShared.map((e) => e.content)),
        inGlobal: ours(loadAllEntries(getGlobalRoot(), 'default').map((e) => e.content)),
      });
      expected.push({ autoShared: [...open].sort(), inGlobal: [...open].sort() });
      expect(seen).toEqual(expected);
    });
  });
});

interface TaggedStore {
  readonly store: string;
  readonly id: string;
}

/** `<tmp>/c/hippo-team/.hippo`, whose folder's id `server-id` is unlike its legacy name `hippo-team`, holding one row a member tagged `hippo-team`. */
function storeWithFoldableTag(flagged: boolean): TaggedStore {
  const folder = path.join(tmp, 'c', 'hippo-team');
  const store = path.join(folder, '.hippo');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(folder, '.hippo-project.json'), JSON.stringify({ id: 'server-id' }));
  initTestStore(store);
  if (flagged) fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ sharedStore: true }));
  const entry = { ...createMemory('the member checkout is also called hippo-team'), originProject: 'hippo-team' };
  writeEntry(store, entry);
  return { store, id: entry.id };
}

async function repairOnce(store: string): Promise<void> {
  await projectNameRepairOnce(cliApiContext(store, 'default'));
}

describe('the one-time sleep repair', () => {
  it("leaves a flagged store's rows under the tag the caller gave them", async () => {
    const { store, id } = storeWithFoldableTag(true);
    await repairOnce(store);
    expect(originOf(store, id)).toBe('hippo-team');
  });

  it("folds the legacy name into the folder's id on a store that is not shared", async () => {
    const { store, id } = storeWithFoldableTag(false);
    await repairOnce(store);
    expect(originOf(store, id)).toBe('server-id');
  });
});

const ITEM = 'The billing service drains its queue before every deploy.';

async function compact(store: string, cwd: string | null): Promise<void> {
  const payload = {
    sessionId: `s-${cwd === null ? 'none' : 'cwd'}`,
    trigger: 'auto',
    cwd,
    transcriptPath: null,
    compactSummary: summaryWith([ITEM]),
  };
  expect((await saveCompaction(compactionFolder(store), payload, () => undefined)).written).toBe(1);
}

const itemOrigins = (store: string): ReadonlyArray<string | null | undefined> =>
  loadAllEntries(store, 'default')
    .filter((e) => e.tags.includes(COMPACTION_MEMORY_TAG))
    .map((e) => e.originProject);

describe('compaction items', () => {
  it("take the session folder's project on a flagged store", async () => {
    const member = path.join(tmp, 'member', 'app');
    fs.mkdirSync(path.join(member, '.git'), { recursive: true });
    for (const { store } of layouts(true)) {
      await compact(store, member);
      expect(itemOrigins(store)).toEqual(['app']);
    }
  });

  it('are stamped NULL on a flagged store when the session folder is unknown', async () => {
    for (const { store } of layouts(true)) {
      await compact(store, null);
      expect(itemOrigins(store)).toEqual([null]);
    }
  });

  it('keep the folder stamp on a store that is not shared', async () => {
    const member = path.join(tmp, 'member', 'app');
    fs.mkdirSync(path.join(member, '.git'), { recursive: true });
    for (const { store, folderStamp } of layouts(false)) {
      await compact(store, member);
      expect(itemOrigins(store)).toEqual([folderStamp]);
    }
  });
});
