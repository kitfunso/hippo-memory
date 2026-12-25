// With `review.enabled`, sleep puts each junk row in the review queue and deletes none of them.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  quarantineApprove,
  quarantineEdit,
  quarantineList,
  quarantineMerge,
  quarantineReject,
  retrieve,
  sleepWholeStore,
  type SleepOptions,
} from '../../src/api/index.js';
import { AGENT_MEMORY_TOOLS, toolSourcePrefix } from '../../src/base/memory/agent-memory-tools.js';
import { DAG_LEVEL, type MemoryEntry } from '../../src/base/memory/entry.js';
import { recallGrantsOf } from '../../src/base/scope/recall-scope.js';
import { log } from '../../src/base/util/log.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { syncGlobalToLocal } from '../../src/domain/sharing/global-sync.js';
import { consolidate } from '../../src/index.js';
import { sleepResultLines } from '../../src/surface/cli/sleep-render.js';
import { UNTRUSTED_ORIGIN_TAG } from '../../src/domain/trust/instruction-detect.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeEnv } from '../_helpers/cli-env.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { loadAllDirtySummaries, loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { sharingStores } from '../_helpers/sharing-stores.js';
import { TEST_DETACHED, TEST_RUN } from '../_helpers/test-run.js';
import { onHandle } from '../_helpers/test-session.js';

const HELD = 'quarantine:private:unscoped';
const FACT = 'the build cache lives in /var/cache/hippo on the CI runners';

const envs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of envs.splice(0)) removeDir(dir);
});
const { writeEntry, readEntry, sqliteStore, apiCtx } = sessionPerTest();

const newRoot = (enabled = true): string => makeRoot('review', { config: { review: { enabled } } });
const setReview = (root: string, enabled: boolean): void =>
  writeFileSync(join(root, 'config.json'), JSON.stringify({ review: { enabled } }));

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  // Text this short stands for junk hippo wrote itself; a person's short note is never held.
  const by = content.length < 10 ? ({ source: 'capture', confidence: 'observed' } as const) : {};
  const row = { ...createMemory(content, { baseHalfLifeDays: 7, ...by }), ...fields };
  writeEntry(root, row);
  return row;
}

const sleep = (root: string, opts: SleepOptions = {}) => sleepWholeStore(apiCtx(root), { noShare: true, ...opts });
const records = (root: string, tenantId = 'default') =>
  sqliteStore(root).quarantine.listQuarantined(tenantId, { status: 'all' });
const auditOps = (root: string) => onHandle(root, (db) => auditRowsOn(db, 'default').map((row) => row.op));
const stored = (root: string) =>
  onHandle(root, (db) => ({
    rows: db.prepare('SELECT id, scope, content FROM memories ORDER BY id').all(),
    records: db.prepare('SELECT * FROM memory_quarantine ORDER BY memory_id').all(),
    // Every sleep writes its own `consolidate` summary row, a dry run included.
    audit: db.prepare("SELECT op, target_id FROM audit_log WHERE op != 'consolidate' ORDER BY id").all(),
  }));

describe('review mode holds junk', () => {
  it('moves the row under its quarantine scope with one record and one audit row', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    const plain = add(root, FACT);

    const result = await sleep(root);

    expect(result.held).toEqual({ junk: 1, merges: 0 });
    expect(result.audit?.errorsRemoved ?? 0).toBe(0);
    expect(readEntry(root, junk.id)?.scope).toBe(HELD);
    expect(readEntry(root, plain.id)?.scope ?? null).toBeNull();
    const queue = await quarantineList(apiCtx(root));
    expect(queue.map((i) => [i.id, i.kind, i.status])).toEqual([[junk.id, 'junk', 'pending']]);
    expect(auditOps(root).filter((op) => op === 'quarantine')).toHaveLength(1);
    expect(auditOps(root)).not.toContain('forget');
    const found = await retrieve(apiCtx(root), { query: 'nope build cache' });
    expect(found.results.map((r) => r.id)).toContain(plain.id);
    expect(found.results.map((r) => r.id)).not.toContain(junk.id);
  });

  it('a dry run answers the same count and writes nothing', async () => {
    const root = newRoot();
    add(root, 'nope');
    const before = stored(root);

    const result = await sleep(root, { dryRun: true });

    expect(result.held).toEqual({ junk: 1, merges: 0 });
    expect(sleepResultLines(result)).toContain('   Would hold for review: 1 (1 junk)');
    expect(stored(root)).toEqual(before);
  });

  it('keeps the held row and its record with the switch off 60 days on', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    await sleep(root);
    setReview(root, false);

    await consolidate(root, { now: new Date(Date.now() + 60 * DAY_MS) });
    await sleep(root);

    expect(readEntry(root, junk.id)?.scope).toBe(HELD);
    expect((await records(root)).map((r) => [r.memoryId, r.status])).toEqual([[junk.id, 'pending']]);
  });

  it('with the switch off prints the same lines as before', async () => {
    const root = newRoot(false);
    add(root, 'nope');
    add(root, FACT);

    const result = await sleep(root);

    expect(result.held).toBeUndefined();
    const lines = sleepResultLines(result).map((line) => line.replace(/mem_[0-9a-f]+/g, 'mem_x'));
    // Recorded from the renderer before review mode existed.
    expect(lines).toEqual([
      'Running consolidation...',
      '\nResults:',
      '   Active memories:  2',
      '   Removed (decayed): 0',
      '   Merged episodic:   0',
      '   New semantic:      0',
      '\nDetails:',
      '  \u{1F4AD} replayed 2 memories: mem_x, mem_x',
      '\nAudit: removed 1 junk memories (too short/empty).',
      '\nMemory state: 1 memories, mostly fresh (<7d), steady operation, mostly episodic, high avg strength, narrow focus.',
    ]);
    expect(await records(root)).toEqual([]);
  });

  it('holds no pinned, raw, kept, object-backed, personal or superseded row', async () => {
    const root = newRoot();
    const tool = AGENT_MEMORY_TOOLS[0]!;
    const backed = add(root, 'obj');
    onHandle(root, (db) =>
      db
        .prepare(
          "INSERT INTO decisions (tenant_id, decision_text, memory_id, created_at) VALUES ('default', 'd', ?, 't')",
        )
        .run(backed.id),
    );
    const newer = add(root, FACT);
    const left = [
      backed,
      add(root, 'pin', { pinned: true }),
      add(root, 'raw', { kind: 'raw' }),
      add(root, 'kept', { tags: [tool.tag], source: `${toolSourcePrefix(tool.id)}note.md` }),
      add(root, 'mine', { scope: 'personal:private:alice' }),
      add(root, 'old', { supersededBy: newer.id }),
    ];
    const state = () => left.map((row) => [row.content, readEntry(root, row.id)?.scope ?? null]);
    const before = state();

    const result = await sleep(root);

    expect(result.held).toBeUndefined();
    // The audit flags none of the protected rows, so ask the store itself too.
    const removals = left.map((row) => ({ id: row.id, reason: 'sleep-audit: test' }));
    const how = { actor: 'test', dryRun: false };
    expect(await sqliteStore(root).auditMaintenance.holdAutomatically!(removals, how)).toEqual([]);
    expect(state()).toEqual(before);
    expect(await records(root)).toEqual([]);
  });

  it('leaves an approved row live through two more sleeps', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    await sleep(root);
    await quarantineApprove(apiCtx(root), junk.id);

    await sleep(root);
    await sleep(root);

    expect(readEntry(root, junk.id)?.scope ?? null).toBeNull();
    expect((await records(root)).map((r) => r.status)).toEqual(['approved']);
  });

  it.each(['edit', 'merge'] as const)('leaves the row a person released by %s live', async (verb) => {
    const root = newRoot();
    const junk = add(root, 'nope');
    const other = add(root, FACT, { originProject: junk.originProject });
    await sleep(root);
    // The junk rule reads this text as release noise.
    const text = 'Release 3.4 ships from main on tuesday, once finance signs off the audit';
    const { newId } =
      verb === 'edit'
        ? await quarantineEdit(apiCtx(root), junk.id, text)
        : await quarantineMerge(apiCtx(root), junk.id, other.id, text);

    await sleep(root);
    await sleep(root);

    expect(readEntry(root, newId)?.scope ?? null).toBeNull();
    const found = await retrieve(apiCtx(root), { query: 'finance audit release' });
    expect(found.results.map((r) => r.id)).toContain(newId);
    expect((await records(root)).map((r) => [r.memoryId, r.status])).toEqual([[junk.id, 'approved']]);
  });

  it('marks the topic summary dirty again when an approval puts the row back', async () => {
    const root = newRoot();
    const summary = add(root, 'a topic summary of the build cache and its runners', { dagLevel: DAG_LEVEL.topic });
    const junk = add(root, 'nope', { dagParentId: summary.id });
    await sleep(root);
    onHandle(root, (db) => db.prepare('UPDATE memories SET summary_dirty = 0').run());

    await quarantineApprove(apiCtx(root), junk.id);

    expect((await loadAllDirtySummaries(root)).map((row) => row.id)).toEqual([summary.id]);
  });

  it('keeps a rejected row stored after the switch goes off', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    await sleep(root);
    await quarantineReject(apiCtx(root), junk.id);
    setReview(root, false);

    await sleep(root);

    expect(readEntry(root, junk.id)?.scope).toBe(HELD);
  });

  it.each(['approve', 'edit', 'merge'] as const)('deletes no row of an %s after the switch goes off', async (verb) => {
    const root = newRoot();
    const junk = add(root, 'nope');
    const other = add(root, FACT, { originProject: junk.originProject });
    await sleep(root);
    // The junk rule reads this text as release noise.
    const text = 'Release 3.4 ships from main on tuesday, once finance signs off the audit';
    const made: string[] = [];
    if (verb === 'approve') await quarantineApprove(apiCtx(root), junk.id);
    if (verb === 'edit') made.push((await quarantineEdit(apiCtx(root), junk.id, text)).newId);
    if (verb === 'merge') made.push((await quarantineMerge(apiCtx(root), junk.id, other.id, text)).newId);
    setReview(root, false);
    const fresh = add(root, 'nah');

    const { audit } = await sleep(root, { dryRun: true });
    await sleep(root);
    await sleep(root);

    expect(audit?.errorsRemoved).toBe(1);
    expect(readEntry(root, fresh.id)).toBeNull();
    for (const id of [junk.id, ...made]) expect(readEntry(root, id), id).not.toBeNull();
  });

  it('an edit releases a live successor with no untrusted tag', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    await sleep(root);

    const { newId } = await quarantineEdit(apiCtx(root), junk.id, FACT);

    const successor = readEntry(root, newId);
    expect(successor?.scope ?? null).toBeNull();
    expect(successor?.tags).not.toContain(UNTRUSTED_ORIGIN_TAG);
  });

  it('queues each tenant its own row', async () => {
    const root = newRoot();
    const a = add(root, 'aaa', { tenantId: 'tenant-a' });
    const b = add(root, 'bbb', { tenantId: 'tenant-b' });

    await sleep(root);

    const queue = async (tenant: string) => (await records(root, tenant)).map((r) => [r.tenantId, r.memoryId]);
    expect(await queue('tenant-a')).toEqual([['tenant-a', a.id]]);
    expect(await queue('tenant-b')).toEqual([['tenant-b', b.id]]);
  });

  it('marks the topic summary above a held row dirty', async () => {
    const root = newRoot();
    const summary = add(root, 'a topic summary of the build cache and its runners', { dagLevel: DAG_LEVEL.topic });
    add(root, 'nope', { dagParentId: summary.id });
    // Writing the child marked it already.
    onHandle(root, (db) => db.prepare('UPDATE memories SET summary_dirty = 0').run());

    await sleep(root);

    expect((await loadAllDirtySummaries(root)).map((row) => row.id)).toEqual([summary.id]);
  });

  it('a store that cannot hold removes nothing and warns once', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    const warn = vi.spyOn(log, 'warn');
    const ctx = apiCtx(root);
    const { holdAutomatically: _, ...auditMaintenance } = ctx.store.auditMaintenance;
    const store = portOnlyStore(root, ['consolidation', 'graphRebuild', 'folderFiles', 'embeddingIndex']);

    const result = await sleepWholeStore(
      { ...ctx, store: { ...ctx.store, ...store, auditMaintenance } },
      { noShare: true },
    );

    expect(result.held).toBeUndefined();
    expect(readEntry(root, junk.id)?.content).toBe('nope');
    expect(readEntry(root, junk.id)?.scope ?? null).toBeNull();
    expect(warn.mock.calls.filter(([message]) => String(message).includes('cannot hold a row'))).toHaveLength(1);
  });

  it('writes the quarantine scope to the markdown mirror', async () => {
    const root = newRoot();
    const junk = add(root, 'nope');
    await sleep(root);

    const mirror = readdirSync(root, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith(`${junk.id}.md`));
    expect(readFileSync(join(root, mirror!), 'utf8')).toContain(HELD);
  });
});

describe('a held row in the global store', () => {
  it('reaches a project store only once a person approves it', async () => {
    const global = newRoot();
    const local = newRoot(false);
    const junk = add(global, 'nope');
    const open = add(global, FACT);
    await sleep(global);
    const sync = () =>
      syncGlobalToLocal(...sharingStores(local, global), {
        tenantId: 'default',
        includeCrossProject: true,
        embed: TEST_RUN,
        detached: TEST_DETACHED,
      });
    const copies = () => loadEveryTenantEntries(local).map((e) => [e.content, e.scope ?? null]);

    await sync();
    expect(copies()).toEqual([[open.content, null]]);

    await quarantineApprove(apiCtx(global), junk.id);
    await sync();
    await sync();
    expect(copies().filter(([content]) => content === 'nope')).toEqual([['nope', null]]);
  });

  it('is named with --global by the sleep of the global store only', async () => {
    const env = makeEnv('review', { initGlobal: true });
    envs.push(env.cwd);
    vi.stubEnv('HIPPO_HOME', env.globalRoot);
    const run = async (root: string, ...args: string[]) => {
      setReview(root, true);
      add(root, 'nope');
      return runCliOut(['sleep', '--no-learn', '--no-share', ...args], { cwd: env.cwd });
    };

    expect(await run(env.globalRoot, '--global')).toContain('(hippo quarantine --global to list)');
    expect(await run(env.hippoRoot)).toContain('(hippo quarantine to list)');
  });
});

describe('recall grants', () => {
  it('drops an old grant on the review scope of a personal row', () => {
    const scopes = ['quarantine:private:personal:private:alice', 'slack:private:C1'];
    expect(recallGrantsOf({ role: 'member', scopes })).toEqual(['slack:private:C1']);
  });
});
