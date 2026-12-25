// With `review.enabled`, sleep writes a merge as a held row and fades its sources only when a person accepts it.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  forget,
  quarantineApprove,
  quarantineEdit,
  quarantineList,
  quarantineMerge,
  quarantineReject,
  reject,
  sleepWholeStore,
  supersede,
  type SleepOptions,
} from '../../src/api/index.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { toolSourcePrefix, AGENT_MEMORY_TOOLS } from '../../src/base/memory/agent-memory-tools.js';
import { DAG_LEVEL, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { planProjectRepair, mergeProjects } from '../../src/domain/sharing/project-merge.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { handleQuarantine } from '../../src/surface/cli/curate-held.js';
import { refineStore } from '../../src/surface/cli/refine-llm.js';
import { sleepResultLines } from '../../src/surface/cli/sleep-render.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllDirtySummaries, loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const A = 'billing deploys run on tuesday after the morning standup';
const B = 'billing deploys need a signed tag and run on tuesday';
const C = 'the search index rebuilds nightly from the primary replica';
const D = 'the search index rebuilds nightly and takes forty minutes';

afterEach(() => vi.restoreAllMocks());
const { writeEntry, readEntry, sqliteStore, apiCtx } = sessionPerTest();

// Replay off: it lengthens half-lives on every sleep, which would hide what a merge does to them.
const config = (enabled: boolean) => ({ review: { enabled }, replay: { count: 0 } });
const newRoot = (enabled = true): string => makeRoot('merges', { config: config(enabled) });

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  // Text this short stands for junk hippo wrote itself; a short note of a person is never held.
  const by = content.length < 10 ? ({ source: 'capture', confidence: 'observed' } as const) : {};
  const row = { ...createMemory(content, { baseHalfLifeDays: 7, ...by }), ...fields };
  writeEntry(root, row);
  return row;
}

const sleep = (root: string, opts: SleepOptions = {}) => sleepWholeStore(apiCtx(root), { noShare: true, ...opts });
const rows = (root: string) => loadEveryTenantEntries(root);
const merges = (root: string) => rows(root).filter((row) => row.source === 'consolidation');
const state = (root: string, ...of: MemoryEntry[]) =>
  of.map(({ id }) => {
    const row = readEntry(root, id);
    // Rounded: the decay pass rewrites it for the milliseconds that passed.
    return [row?.content, row?.halfLifeDays, row?.strength.toFixed(3)];
  });
const halfLives = (root: string, ...of: MemoryEntry[]) => of.map(({ id }) => readEntry(root, id)?.halfLifeDays);
const records = (root: string) => sqliteStore(root).quarantine.listQuarantined('default', { status: 'all' });
const stored = (root: string) =>
  onHandle(root, (db) => ({
    rows: db.prepare('SELECT id, scope, content, half_life_days FROM memories ORDER BY id').all(),
    records: db.prepare('SELECT * FROM memory_quarantine ORDER BY memory_id').all(),
  }));

/** Deletes a row as sleep does, with no person behind it, so a merge above it stays. */
const fadeOut = (root: string, { id }: MemoryEntry) =>
  onHandle(root, (db) => db.prepare('DELETE FROM memories WHERE id = ?').run(id));

/** A store whose first sleep held one merge of `A` and `B`. */
async function held() {
  const root = newRoot();
  const sources = [add(root, A), add(root, B)];
  await sleep(root);
  const [merge] = merges(root);
  return { root, sources, id: merge!.id };
}

describe('review mode holds merges', () => {
  it('writes one held row and leaves its sources alone, this sleep and the next', async () => {
    const root = newRoot();
    const sources = [add(root, A), add(root, B)];
    const before = state(root, ...sources);

    const result = await sleep(root);

    expect(result.held).toEqual({ junk: 0, merges: 1 });
    expect([result.mergedEpisodic, result.newSemantic]).toEqual([0, 0]);
    expect(sleepResultLines(result)).toContain('  \u{1F500} held a merge of 2 memories for review');
    const [merge, ...more] = merges(root);
    expect(more).toEqual([]);
    expect(merge!.scope).toBe('quarantine:private:unscoped');
    expect([...merge!.parents].sort()).toEqual(sources.map((s) => s.id).sort());
    expect((await quarantineList(apiCtx(root))).map((i) => [i.id, i.kind, i.reason])).toEqual([
      [merge!.id, 'merge', 'sleep-merge: 2 sources'],
    ]);
    expect((await quarantineList(apiCtx(root)))[0]).not.toHaveProperty('sourceChanged');
    // The closing line counts memories recall can read.
    expect(result.ambient?.totalMemories).toBe(2);
    expect(state(root, ...sources)).toEqual(before);

    writeFileSync(join(root, 'config.json'), JSON.stringify(config(false)));
    const again = await sleep(root);

    expect(again.mergedEpisodic).toBe(0);
    expect(merges(root).map((row) => row.id)).toEqual([merge!.id]);
    expect(await records(root)).toHaveLength(1);
  });

  it('a dry run counts the merge and writes nothing', async () => {
    const root = newRoot();
    add(root, A);
    add(root, B);
    add(root, 'nope');
    const before = stored(root);

    const result = await sleep(root, { dryRun: true });

    expect(result.held).toEqual({ junk: 1, merges: 1 });
    expect(sleepResultLines(result)).toContain('   Would hold for review: 2 (1 junk, 1 merge)');
    expect(sleepResultLines(result)).toContain('  \u{1F500} would hold a merge of 2 memories for review');
    expect(stored(root)).toEqual(before);
  });

  it.each(['approve', 'edit', 'merge'] as const)('%s fades each source once', async (verb) => {
    const { root, sources, id } = await held();
    const into = add(root, 'billing deploys are on the release calendar', { originProject: sources[0]!.originProject });
    onHandle(root, (db) =>
      db.prepare("UPDATE memories SET last_retrieved = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id),
    );
    // A fade never goes below one day.
    onHandle(root, (db) => db.prepare('UPDATE memories SET half_life_days = 2 WHERE id = ?').run(sources[1]!.id));
    // Both sources as bullets, the form a later sleep could cut.
    const text = `the billing deploy rule\n\n- ${A}\n- ${B}`;
    let live = id;
    if (verb === 'approve') await quarantineApprove(apiCtx(root), id);
    if (verb === 'edit') live = (await quarantineEdit(apiCtx(root), id, text)).newId;
    if (verb === 'merge') live = (await quarantineMerge(apiCtx(root), id, into.id, text)).newId;

    expect(halfLives(root, ...sources)).toEqual([2, 1]);
    const mirror = readdirSync(root, { recursive: true, encoding: 'utf8' }).find((f) =>
      f.endsWith(`${sources[0]!.id}.md`),
    );
    expect(readFileSync(join(root, mirror!), 'utf8')).toContain('half_life_days: 2');
    const content = readEntry(root, live)!.content;
    expect(readEntry(root, live)?.scope ?? null).toBeNull();
    // An approval counts as a use, so the next sleep does not remove what a person just kept.
    if (verb === 'approve') expect(readEntry(root, live)!.lastRetrieved > '2020-01-02').toBe(true);

    await sleep(root);

    expect(readEntry(root, live)?.content).toBe(content);
  });

  it('a replaced text leaves the paragraph a model wrote, and the words of a person stay', async () => {
    const root = newRoot(false);
    const [a] = [add(root, A), add(root, B)];
    await sleep(root);
    const text = 'billing deploys run on tuesday after the standup and need a signed tag';
    const llm: Llm = { send: async () => ({ ok: true, text }) };
    await refineStore(root, { llm });
    expect(merges(root).map((row) => row.content)).toEqual([text]);

    await supersede(apiCtx(root), a.id, 'billing deploys moved to friday');
    await sleep(root);

    expect(merges(root)).toMatchObject([{ content: expect.stringContaining(`\n\n- ${B}`), tags: [] }]);

    // The paragraph holds the only text of a source that is gone, so nothing is cut from it.
    const kept = newRoot(false);
    const [old, faded] = [add(kept, A), add(kept, B)];
    await sleep(kept);
    await refineStore(kept, { llm });
    fadeOut(kept, faded);
    await supersede(apiCtx(kept), old.id, 'billing deploys moved to friday');
    await sleep(kept);
    expect(merges(kept).map((row) => row.content)).toEqual([text]);

    const { root: reviewed, id } = await held();
    const { newId } = await quarantineEdit(apiCtx(reviewed), id, text);
    await sleep(reviewed);
    expect(readEntry(reviewed, newId)?.content).toBe(text);
  });

  it('does not fade a pinned or a superseded source', async () => {
    const { root, sources, id } = await held();
    const newer = add(root, C);
    onHandle(root, (db) => {
      db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(sources[0]!.id);
      db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(newer.id, sources[1]!.id);
    });

    // The api refuses a changed source, so ask the store itself.
    await sqliteStore(root).quarantine.decideQuarantined('default', id, 'approve', 'test');

    expect(halfLives(root, ...sources)).toEqual([7, 7]);
  });

  it('a rejected merge leaves its sources as they were and is not proposed again', async () => {
    const { root, sources, id } = await held();
    await quarantineReject(apiCtx(root), id);

    await sleep(root);

    expect(halfLives(root, ...sources)).toEqual([7, 7]);
    expect(await records(root)).toHaveLength(1);
  });

  it.each(['superseded', 'faded'])('refuses a merge with a %s source, and lets it be rejected', async (how) => {
    const { root, sources, id } = await held();
    if (how === 'faded') fadeOut(root, sources[0]!);
    else {
      const newer = add(root, C);
      onHandle(root, (db) =>
        db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(newer.id, sources[0]!.id),
      );
    }
    const refusal = `the source of ${id} changed after it was held; reject it`;

    expect((await quarantineList(apiCtx(root)))[0]).toMatchObject({ sourceChanged: true });
    await expect(quarantineApprove(apiCtx(root), id)).rejects.toThrow(new RegExp(`^${refusal}$`));
    await expect(quarantineEdit(apiCtx(root), id, A)).rejects.toThrow(refusal);
    await expect(quarantineMerge(apiCtx(root), id, sources[1]!.id, A)).rejects.toThrow(refusal);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleQuarantine({ hippoRoot: root, tenantId: 'default', args: [], flags: {} });
    expect(log.mock.calls.flat().join('\n')).toContain(
      `source changed: reject it, or run hippo forget ${id} so that sleep proposes it again`,
    );
    await quarantineReject(apiCtx(root), id);
    expect((await records(root))[0]).toMatchObject({ status: 'rejected' });
  });

  it('reads the sources of a page in two batches, and none for a page with no merge', async () => {
    const root = newRoot();
    add(root, 'nope');
    await sleep(root);
    const ctx = apiCtx(root);
    const read = vi.fn(ctx.store.entriesByIds);
    const spied = { ...ctx, store: { ...ctx.store, entriesByIds: read } };
    await quarantineList(spied);
    expect(read).toHaveBeenCalledTimes(0);

    for (const text of [A, B, C, D]) add(root, text);
    await sleep(root);
    await quarantineList(spied);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps a merge whose equal source the same sleep deleted', async () => {
    const root = newRoot();
    const sources = [add(root, A), add(root, A), add(root, B)];

    await sleep(root);

    expect(sources.filter((s) => readEntry(root, s.id) !== null)).toHaveLength(2);
    const [item] = await quarantineList(apiCtx(root));
    expect(item).not.toHaveProperty('sourceChanged');
    await quarantineApprove(apiCtx(root), item!.id);
  });

  it.each([
    ['its own project', '', true],
    ['another project only', 'elsewhere', false],
  ])('finds a deleted source by its text in %s', async (_where, originProject, found) => {
    const { root, sources, id } = await held();
    // The copy is stronger, so the next sleep keeps it and deletes the source.
    const copy = add(root, A, { originProject, retrievalCount: 9 });
    if (found) await sleep(root);
    else fadeOut(root, sources[0]!);
    expect(readEntry(root, sources[0]!.id)).toBeNull();
    expect(readEntry(root, copy.id)).not.toBeNull();

    const [item] = await quarantineList(apiCtx(root));

    expect(item!.sourceChanged).toBe(found ? undefined : true);
    if (!found) return;
    await quarantineApprove(apiCtx(root), id);
    expect(readEntry(root, id)?.scope ?? null).toBeNull();
  });

  it('does not call a decided merge stale after its source goes', async () => {
    const { root, sources, id } = await held();
    await quarantineApprove(apiCtx(root), id);
    fadeOut(root, sources[0]!);

    const [item] = await quarantineList(apiCtx(root), { status: 'all' });

    expect(item).toMatchObject({ id, status: 'approved' });
    expect(item).not.toHaveProperty('sourceChanged');
    await expect(quarantineApprove(apiCtx(root), id)).rejects.toThrow(`${id} is already approved`);
  });

  it('skips a cluster the store fails to write and holds the next', async () => {
    const root = newRoot();
    const all = [A, B, C, D].map((text) => add(root, text));
    const ctx = apiCtx(root);
    const writer = ctx.store.connectorWrites!;
    const write = vi.fn(writer.writeConnectorEntry).mockRejectedValueOnce(new Error('disk full'));
    const store = { ...ctx.store, connectorWrites: { ...writer, writeConnectorEntry: write } };
    const before = state(root, ...all);

    const result = await sleepWholeStore({ ...ctx, store }, { noShare: true });

    expect(result.events!.filter((e) => e.kind === 'phaseSkipped')).toEqual([
      { kind: 'phaseSkipped', phase: 'merge hold', message: 'disk full' },
    ]);
    expect(result.held).toEqual({ junk: 0, merges: 1 });
    expect(merges(root)).toHaveLength(1);
    expect(state(root, ...all)).toEqual(before);
  });

  it('a store that cannot read a record merges and holds nothing', async () => {
    const root = newRoot();
    for (const text of [A, B, C, D]) add(root, text);
    const ctx = apiCtx(root);
    const { readQuarantined: _, ...quarantine } = ctx.store.quarantine!;

    const store = { ...ctx.store, quarantine };

    const result = await sleepWholeStore({ ...ctx, store }, { noShare: true });

    expect([result.held, result.mergedEpisodic]).toEqual([undefined, 0]);
    expect(result.events!.filter((e) => e.kind === 'phaseSkipped')).toHaveLength(1);
    expect(merges(root)).toEqual([]);
  });

  it('proposes a forgotten held merge again', async () => {
    const { root, id } = await held();
    await forget(apiCtx(root), id);

    expect(await quarantineList(apiCtx(root))).toEqual([]);
    await quarantineReject(apiCtx(root), id);
    await sleep(root);

    expect((await quarantineList(apiCtx(root))).map((i) => i.kind)).toEqual(['merge']);
  });

  it('neither merges nor holds personal rows', async () => {
    const root = newRoot();
    add(root, A, { scope: 'personal:private:alice' });
    add(root, B, { scope: 'personal:private:alice' });

    const result = await sleep(root);

    expect([result.held, result.mergedEpisodic]).toEqual([undefined, 0]);
    expect(merges(root)).toEqual([]);
  });

  it('a rejected source text removes the held merge', async () => {
    const { root, id } = await held();

    await reject(apiCtx(root), { value: A, reason: 'wrong' });

    expect(readEntry(root, id)).toBeNull();
    expect(rows(root).map((row) => row.content)).toEqual([B]);
  });

  it.each(['held', 'approved', 'edited', 'merged into a memory'])(
    'a forgotten source leaves a merge that is %s',
    async (how) => {
      const { root, sources, id } = await held();
      const kept = 'billing deploys are on the release calendar';
      const into = add(root, kept, { originProject: sources[0]!.originProject });
      const text = `the billing deploy rule\n\n- ${A}\n- ${kept}`;
      if (how === 'approved') await quarantineApprove(apiCtx(root), id);
      if (how === 'edited') await quarantineEdit(apiCtx(root), id, text);
      if (how === 'merged into a memory') await quarantineMerge(apiCtx(root), id, into.id, text);

      await forget(apiCtx(root), sources[0]!.id);

      expect(rows(root).filter((row) => row.content.includes(A))).toEqual([]);
      const current = rows(root).filter((row) => row.supersededBy == null && !row.scope);
      expect(current.some((row) => row.content.includes(kept))).toBe(true);
      expect(current.some((row) => row.content === B)).toBe(true);
      expect(await quarantineList(apiCtx(root))).toEqual([]);
    },
  );

  it('does not fade a source of another tenant', async () => {
    const root = newRoot();
    const source = add(root, A, { tenantId: 'tenant-a' });
    const row = add(root, B, { tenantId: 'tenant-b', scope: quarantineScopeFor(null), parents: [source.id] });
    const record = { tenantId: 'tenant-b', originalScope: null, reason: 'sleep-merge: 1 sources', actor: 'test' };
    onHandle(root, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(row.id) }));

    await quarantineApprove(apiCtx(root, 'tenant-b'), row.id);

    expect(halfLives(root, source)).toEqual([7]);
  });

  it('with the switch off merges as before', async () => {
    const root = newRoot(false);
    add(root, A);
    add(root, B);

    const result = await sleep(root);

    expect({
      counts: [result.held, result.mergedEpisodic, result.newSemantic],
      rows: rows(root)
        .map((row) => [row.layer, row.scope ?? null, row.halfLifeDays, row.content])
        .sort(),
    }).toMatchInlineSnapshot(`
      {
        "counts": [
          undefined,
          2,
          1,
        ],
        "rows": [
          [
            "episodic",
            null,
            2,
            "billing deploys need a signed tag and run on tuesday",
          ],
          [
            "episodic",
            null,
            2,
            "billing deploys run on tuesday after the morning standup",
          ],
          [
            "semantic",
            null,
            365,
            "[Consolidated from 2 related memories, newest first]

      - billing deploys need a signed tag and run on tuesday
      - billing deploys run on tuesday after the morning standup",
          ],
        ],
      }
    `);
  });
});

describe('automatic passes leave a held row alone', () => {
  const HELD = quarantineScopeFor(null);
  const tool = AGENT_MEMORY_TOOLS[0]!;
  const note = (root: string, originProject: string, fields: Partial<MemoryEntry> = {}) =>
    add(root, A, { originProject, tags: [tool.tag], source: `${toolSourcePrefix(tool.id)}note.md`, ...fields });
  const scope = { tenantId: 'default', actor: 'test' };

  it('refine does not send it to the model', async () => {
    const root = newRoot();
    add(root, `[Consolidated from 2 related memories]\n\n${A}`, { layer: Layer.Semantic, scope: HELD });

    const send = vi.fn<Llm['send']>();

    expect((await refineStore(root, { llm: { send } })).scanned).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('the summary rebuild does not select it', async () => {
    const root = newRoot();
    add(root, 'a summary', { dagLevel: DAG_LEVEL.topic, scope: HELD });
    onHandle(root, (db) => db.prepare('UPDATE memories SET summary_dirty = 1').run());

    expect(await loadAllDirtySummaries(root)).toEqual([]);
  });

  it('project repair neither plans nor counts it', async () => {
    const root = newRoot();
    note(root, 'repo', { scope: HELD });
    const mine = note(root, 'other');
    note(root, '', { scope: HELD });
    const plan = () =>
      planProjectRepair(sqliteStore(root), 'default', {
        isGlobal: false,
        shared: false,
        project: { name: 'repo', legacyName: 'repo' },
      });

    // A held user-global copy hides nothing, and a held project copy stays where it is.
    expect((await plan()).copies).toEqual([]);
    note(root, '');
    expect((await plan()).copies).toEqual([mine.id]);
  });

  it('a project merge and a repair do not set it aside', async () => {
    const root = newRoot();
    const tags = sqliteStore(root).projectTags;
    note(root, 'into');
    const moved = note(root, 'from', { scope: HELD });

    await mergeProjects(tags, scope, { from: 'from', into: 'into', dryRun: false });
    const copies = [{ id: moved.id, origin: 'into' }];
    await tags.repair(scope, { copies, folds: [], toProject: [], setAside: [], untraced: [] });

    expect(readEntry(root, moved.id)).toMatchObject({ originProject: 'into', scope: HELD });
  });
});
