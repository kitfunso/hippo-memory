// `hippo supersede --undo` takes one replacement back, or changes nothing and says what stands in the way.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createCallerState } from '../../src/api/callers.js';
import { conflictResolve, memoryPin, storeRefinement, supersede, undoReplacement } from '../../src/api/index.js';
import { DAG_LEVEL, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { SUPERSEDED_TAG } from '../../src/base/memory/stale-mark.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { forgottenAmong } from '../../src/store/sqlite/review/forgotten.js';
import { runCapture } from '../../src/surface/capture/command.js';
import { toolRecallText } from '../../src/surface/mcp/tool-recall.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeStore } from '../_helpers/make-root.js';
import {
  batchWriteAndDeleteInFolder,
  listMemoryConflicts,
  loadAllEntries,
  replaceDetectedConflicts,
} from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const OLD = 'the alder gate opens at nine';
const NEW = 'the alder gate opens at violet';

/** As the end of a chat saves a line. */
const CHAT = { source: 'capture', confidence: 'observed' } as const;

/** As a model's extraction writes one; a `verified` fact is a person's own words. */
const FACT = { confidence: 'inferred', layer: Layer.Semantic } as const;

let base: string;
let root: string;
beforeEach(() => {
  ({ base, root } = makeStore('undo-replacement'));
});

const cli = (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = base) =>
  runCliAs(args, { cwd, env: { ...process.env, HIPPO_HOME: join(base, 'no-global'), ...env } });
const undo = (id: string, env?: NodeJS.ProcessEnv) => cli(['supersede', '--undo', id], env);

function add(content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

/** `hippo supersede`, and the id of the new note. */
async function replace(id: string, text: string): Promise<string> {
  const { stdout } = await cli(['supersede', id, text]);
  const newId = /→ (\S+)/.exec(stdout)?.[1];
  if (newId === undefined) throw new Error(`no new id in: ${stdout}`);
  return newId;
}

/** Each row of `memories` and of its full-text index; a summary's dirty mark and the write stamp may move. */
function state(): readonly string[] {
  return onHandle(root, (db) => {
    const columns = (db.prepare("SELECT name FROM pragma_table_info('memories')").all() as { name: string }[])
      .map((c) => c.name)
      .filter((name) => name !== 'updated_at' && name !== 'summary_dirty');
    const row = columns.map((name) => `quote("${name}")`).join(` || ',' || `);
    const memories = db.prepare(`SELECT ${row} AS r FROM memories ORDER BY id`).all() as { r: string }[];
    const fts = db.prepare('SELECT id, content, tags FROM memories_fts ORDER BY id').all();
    return [...memories.map((m) => m.r), ...fts.map((f) => JSON.stringify(f))];
  });
}

const forget = async (id: string) => void (await cli(['forget', id]));
/** What sleep's dedupe does to the twin it drops. */
const dropAsTwin = (id: string, of: string) =>
  onHandle(root, (db) => {
    db.prepare(
      `INSERT INTO audit_log (ts, tenant_id, actor, op, target_id, metadata_json)
       VALUES (?, 'default', 'cli', 'forget', ?, ?)`,
    ).run(FIXED_NOW.toISOString(), id, JSON.stringify({ reason: `dedup: duplicate of ${of}` }));
    db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  });
const logRows = () => onHandle(root, (db) => auditRowsOn(db));
const undoRows = () => logRows().filter((row) => String(row.metadata.reason).startsWith('undo:'));
const mirror = (id: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).find((name) => name.endsWith(`${id}.md`));

/** Every file of the store that holds `text`. */
const filesHolding = (text: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((name) => join(root, name))
    .filter((file) => statSync(file).isFile() && readFileSync(file).includes(text));

describe('hippo supersede --undo', () => {
  it.each([
    ['a plain note, by the new id', {}, 'new'],
    ['a plain note, by the old id', {}, 'old'],
    ['a pinned note', { pinned: true }, 'new'],
    ['a note with tags and a private scope', { tags: ['alder', 'k:v'], scope: 'slack:private:C1' }, 'old'],
    ['a merged memory', { source: 'consolidation', layer: Layer.Semantic }, 'new'],
  ] as const)('puts back %s', async (_name, fields, by) => {
    const old = add(OLD, { ...fields, tags: 'tags' in fields ? [...fields.tags] : [] });
    const before = state();
    const newId = await replace(old.id, NEW);
    expect(state()).not.toEqual(before);

    const done = await undo(by === 'new' ? newId : old.id);

    expect(done).toMatchObject({ status: 0, stderr: '' });
    expect(done.stdout).toContain(`Took back the replacement of ${old.id} by ${newId}.`);
    expect(state()).toEqual(before);
    expect([mirror(old.id) !== undefined, mirror(newId)]).toEqual([true, undefined]);
    expect(readFileSync(join(root, mirror(old.id)!), 'utf8')).not.toContain(newId);
  });

  it('puts back the facts read out of the note, and drops the facts of the wrong one', async () => {
    const old = add(OLD);
    const summary = add('Topic: gates', { dagLevel: DAG_LEVEL.topic, layer: Layer.Semantic, tags: ['dag-summary'] });
    const fact = add('the alder gate has a keeper', {
      ...FACT,
      extractedFrom: old.id,
      dagParentId: summary.id,
      tags: ['extracted'],
    });
    const already = add('the alder gate has a bell', {
      extractedFrom: old.id,
      confidence: 'stale',
      tags: [SUPERSEDED_TAG],
    });
    const newId = await replace(old.id, NEW);
    const wrong = add('the alder gate is violet', { ...FACT, extractedFrom: newId, tags: ['extracted'] });

    const done = await undo(newId);

    expect(done.stdout).toContain(`Also removed fact ${wrong.id}`);
    expect(readEntry(root, wrong.id)).toBeNull();
    expect(readEntry(root, fact.id)).toMatchObject({
      confidence: fact.confidence,
      halfLifeDays: fact.halfLifeDays,
      tags: fact.tags,
    });
    expect(readEntry(root, already.id)?.tags).toEqual([SUPERSEDED_TAG]);
    expect(readEntry(root, summary.id)?.summaryDirty).toBeTruthy();
  });

  it('keeps what a later recall gave a fact of the note', async () => {
    const old = add(OLD);
    const fact = add('the alder gate has a keeper', { ...FACT, extractedFrom: old.id, halfLifeDays: 100 });
    const newId = await replace(old.id, NEW);
    onHandle(root, (db) =>
      db.prepare('UPDATE memories SET half_life_days = half_life_days + 2 WHERE id = ?').run(fact.id),
    );
    await undo(newId);
    expect(readEntry(root, fact.id)).toMatchObject({ halfLifeDays: 102, confidence: fact.confidence });
  });

  it('skips a fact that was forgotten since', async () => {
    const old = add(OLD);
    const fact = add('the alder gate has a keeper', { ...FACT, extractedFrom: old.id });
    const newId = await replace(old.id, NEW);
    await forget(fact.id);
    expect((await undo(newId)).status).toBe(0);
    expect(readEntry(root, old.id)?.supersededBy).toBeNull();
  });

  it('takes back B to C first, then A to B', async () => {
    const a = add(OLD).id;
    const before = state();
    const b = await replace(a, 'the alder gate opens at ten');
    await replace(b, NEW);
    const held = state();
    expect((await undo(a)).stderr).toContain(`run \`hippo supersede --undo ${b}\` first`);
    expect(state()).toEqual(held);
    expect((await undo(b)).status).toBe(0);
    expect((await undo(a)).status).toBe(0);
    expect(state()).toEqual(before);
    expect((await undo(a)).stderr).toBe(
      `Nothing to take back: ${a} was not replaced, and no memory that it replaced is left. Nothing was changed.\n`,
    );
  });

  it('takes back A to B by the id of B, after B to C was undone', async () => {
    const a = add(OLD).id;
    const before = state();
    const b = await replace(a, 'the alder gate opens at ten');
    await undo(await replace(b, NEW));
    expect((await undo(b)).status).toBe(0);
    expect(state()).toEqual(before);
  });

  it('does not take a recall in a session for a change', async () => {
    const newId = await replace(add(OLD).id, NEW);
    const ctx = { ...apiCtx(root), callers: createCallerState() };
    for (const query of ['alder gate', 'gate opens', 'violet', 'alder gate']) {
      const boost = { sessionId: 'alder-session' };
      const opts = { query, window: { includeContinuity: false }, filter: {}, boost };
      await toolRecallText(ctx, { opts, budget: undefined, project: undefined });
    }
    const hints = onHandle(root, auditRowsOn).filter((row) => row.op.startsWith('recall_anchor_detected'));
    expect(hints.map((row) => row.targetId)).toContain(newId);
    expect((await undo(newId)).status).toBe(0);
  });

  it('keeps an edit made before a later replacement was undone', async () => {
    const a = add(OLD).id;
    const b = await replace(a, NEW);
    await memoryPin(apiCtx(root), b, true);
    expect((await undo(await replace(b, 'the gate is closed'))).status).toBe(0);
    expect((await undo(a)).stderr).toContain(`${b} was changed since.`);
  });

  it('refuses a second replacement after the first successor was forgotten, and never follows a forgotten link', async () => {
    const a = add(OLD).id;
    await forget(await replace(a, NEW));
    const d = await replace(a, 'the gate is closed');
    const held = state();
    expect((await undo(d)).stderr).toContain(`${a} had been replaced once before that, so it would not be current.`);
    expect(state()).toEqual(held);
  });

  it('never returns forgotten text under different tags', async () => {
    const a = add(OLD, { tags: ['old'] }).id;
    const { newId } = await supersede(apiCtx(root), a, OLD, { tags: ['new'] });
    await forget(newId);
    expect((await undo(a)).stderr).toContain('the text you forgot');
    expect(readEntry(root, a)?.supersededBy).toBe(newId);
  });

  it('makes the same replacement again after an undo', async () => {
    const old = add(OLD).id;
    await undo(await replace(old, NEW));
    const again = await replace(old, NEW);
    expect(readEntry(root, old)?.supersededBy).toBe(again);
    expect((await undo(old)).status).toBe(0);
    expect(undoRows()).toHaveLength(2);
  });

  it('says that a decision replaced the note, not that nothing did', async () => {
    const { id } = add(OLD);
    await cli(['decide', 'the alder gate stays shut', '--supersedes', id]);
    const refused = await undo(id);
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining(`${id} was replaced by a decision`)]);
  });

  it('answers an id that no note of the caller has as not found', async () => {
    const old = add(OLD).id;
    const newId = await replace(old, NEW);
    const other = makeStore('undo-other');
    const before = state();
    for (const refused of [
      await undo('mem_000000000000'),
      await undo(newId, { HIPPO_TENANT: 'birch' }),
      await undo(old, { HIPPO_TENANT: 'birch' }),
      await cli(['supersede', '--undo', newId], {}, other.base),
    ]) {
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/^Memory not found: mem_\w+\n$/);
    }
    expect(state()).toEqual(before);
    expect(undoRows()).toEqual([]);
  });

  it.each(['old', 'new', 'fact', 'other writer'] as const)(
    'hides the inaccessible %s behind the requested id',
    async (part) => {
      const old = add(OLD).id;
      const fact = add('the alder gate has a keeper', { ...FACT, extractedFrom: old }).id;
      const next = await replace(old, NEW);
      const hidden = part === 'old' ? old : part === 'new' ? next : fact;
      const fields = part === 'other writer' ? { owner: 'birch' } : { scope: 'personal:private:birch' };
      writeEntry(root, { ...readEntry(root, hidden)!, ...fields });
      const before = state();
      const log = logRows();
      const member = apiCtx(root, 'default', { subject: 'api_key:m1', role: 'member', localKey: true });
      for (const id of [old, next]) {
        await expect(undoReplacement(member, id)).rejects.toMatchObject({
          status: 404,
          message: `memory not found: ${id}`,
        });
      }
      expect(state()).toEqual(before);
      expect(logRows()).toEqual(log);
    },
  );

  it.each(['old', 'fact'])(
    'checks the rejected %s text: keeps the old text hidden when a reviewer rejected it',
    async (part) => {
      const old = add(OLD).id;
      const fact = add('the alder gate has a keeper', { ...FACT, extractedFrom: old });
      const next = await replace(old, NEW);
      const other = add(part === 'old' ? OLD : fact.content, { scope: quarantineScopeFor(null) });
      const memoryId = parseMemoryId(other.id);
      onHandle(root, (db) =>
        recordQuarantine(db, {
          tenantId: 'default',
          memoryId,
          originalScope: null,
          reason: 'pattern:test',
          actor: 'test',
        }),
      );
      expect((await cli(['quarantine', 'reject', other.id])).status).toBe(0);
      const before = state();
      const refused = await undo(next);
      expect(refused).toMatchObject({ status: 1, stdout: '' });
      expect(refused.stderr).toContain(
        `was rejected. \`hippo inspect ${old}\` shows the old text. Nothing was changed.`,
      );
      expect(state()).toEqual(before);
      expect(undoRows()).toEqual([]);
    },
  );

  it('refuses a call with a text or another flag, or with no id', async () => {
    const old = add(OLD).id;
    const newId = await replace(old, NEW);
    const before = state();
    const extra = await cli(['supersede', '--undo', newId, 'a text']);
    expect([extra.status, extra.stderr]).toEqual([2, expect.stringContaining('Unexpected word "a text"')]);
    for (const args of [[], [newId, '--pin'], [newId, '--tag', 'x']]) {
      const refused = await cli(['supersede', '--undo', ...args]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('Usage: hippo supersede --undo <id>');
    }
    expect(state()).toEqual(before);
  });

  const fade = (id: string) =>
    batchWriteAndDeleteInFolder(root, [], [], {
      dormant: [
        {
          entry: readEntry(root, id)!,
          strength: 0.01,
          reason: 'decay' as const,
          dormantAt: FIXED_NOW.toISOString(),
        },
      ],
    });

  it('says that the record is gone after an audit prune, not that nothing was replaced', async () => {
    const old = add(OLD).id;
    await replace(old, NEW);
    onHandle(root, (db) => db.exec("DELETE FROM audit_log WHERE op = 'supersede'"));
    const refused = await undo(old);
    expect(refused.stderr).toBe(
      `hippo has no record of that replacement. \`hippo inspect ${old}\` shows the old text. Nothing was changed.\n`,
    );
  });

  it('names no forget for a changed successor with the same text, which would lose that text', async () => {
    const old = add(OLD).id;
    const next = await replace(old, OLD);
    await memoryPin(apiCtx(root), next, true);
    const held = state();
    const refused = await undo(next);
    expect(refused.stderr).toBe(
      `${next} was changed since. \`hippo inspect ${old}\` shows the old text. Nothing was changed.\n`,
    );
    expect(state()).toEqual(held);
  });

  it.each(['pinned', 'edited', 'refined', 'invalidated', 'decision', 'conflict'])(
    'refuses a changed successor (%s) and the printed commands work',
    async (action) => {
      const old = add(OLD).id;
      const next = await replace(old, NEW);
      if (action === 'pinned') await memoryPin(apiCtx(root), next, true);
      if (action === 'edited') writeEntry(root, { ...readEntry(root, next)!, content: 'the gate is lilac' });
      if (action === 'refined') await storeRefinement(apiCtx(root), readEntry(root, next)!, 'the gate is violet');
      if (action === 'invalidated') await cli(['invalidate', '--id', next]);
      if (action === 'decision') await cli(['decide', 'the gate stays shut', '--supersedes', next]);
      if (action === 'conflict') {
        const keepId = add('the gate never opens').id;
        replaceDetectedConflicts(root, [{ memoryAId: next, memoryBId: keepId, score: 0.85, reason: 'gate' }]);
        const [conflict] = await listMemoryConflicts(root, 'open');
        await conflictResolve(apiCtx(root), conflict!.id, { keepId });
      }
      const held = state();
      const refused = await undo(next);
      expect(refused).toMatchObject({ status: 1, stdout: '' });
      expect(refused.stderr).toBe(
        `${next} was changed since. If you do not need ${next}, run \`hippo forget ${next}\`, then \`hippo supersede --undo ${old}\`. Nothing was changed.\n`,
      );
      expect(state()).toEqual(held);
      for (const [, command] of refused.stderr.matchAll(/\x60hippo ([^\x60]+)\x60/g)) {
        expect((await cli(command!.split(' '))).status).toBe(0);
      }
      expect(readEntry(root, old)?.supersededBy).toBeNull();
    },
  );

  it.each(['old', 'fact'])('keeps a decision on the %s and points to inspect', async (part) => {
    const old = add(OLD).id;
    const fact = add('the gate has a bell', { ...FACT, extractedFrom: old });
    const next = await replace(old, NEW);
    const id = part === 'old' ? old : fact.id;
    expect((await cli(['decide', 'the gate stays shut', '--supersedes', id])).status).toBe(0);
    const before = state();
    expect((await undo(next)).stderr).toContain(
      `${id} was changed since. \`hippo inspect ${old}\` shows the old text.`,
    );
    expect((await cli(['inspect', old])).stdout).toContain(OLD);
    expect(state()).toEqual(before);
  });

  it.each(['new', 'fact', 'new, old and fact'])(
    'works again after the printed restore of a dormant %s',
    async (part) => {
      const old = add(OLD).id;
      const fact = add('the gate has a bell', { ...FACT, extractedFrom: old });
      const next = await replace(old, NEW);
      const faded = part === 'new' ? [next] : part === 'fact' ? [fact.id] : [next, old, fact.id];
      faded.forEach(fade);
      for (const id of faded) {
        expect((await undo(next)).stderr).toContain(`Run \`hippo dormant restore ${id}\` first.`);
        expect((await cli(['dormant', 'restore', id])).status).toBe(0);
      }
      expect((await undo(next)).status).toBe(0);
      expect([readEntry(root, old)?.supersededBy, readEntry(root, fact.id)?.confidence]).toEqual([null, 'inferred']);
    },
  );

  // The old note as `hippo dormant restore` brings it back, with a summary above it in the second case.
  it.each(['plain', 'under a summary'])('names the restore of a faded old note, and then works (%s)', async (kind) => {
    const top = add('gates of the alder site', { layer: Layer.Semantic, dagLevel: DAG_LEVEL.topic }).id;
    const old = add(OLD, kind === 'plain' ? {} : { dagParentId: top }).id;
    const next = await replace(old, NEW);
    fade(old);
    const before = state();
    for (const id of [old, next]) {
      const refused = await undo(id);
      expect([refused.status, refused.stderr]).toEqual([
        1,
        `${old} faded since. Run \`hippo dormant restore ${old}\` first. Nothing was changed.\n`,
      ]);
    }
    expect(state()).toEqual(before);
    expect((await cli(['dormant', 'restore', old])).status).toBe(0);
    expect(await undo(next)).toMatchObject({ status: 0, stderr: '' });
    expect([readEntry(root, old)?.supersededBy, readEntry(root, next)]).toEqual([null, null]);
  });

  it.each(['before the fade', 'after the restore'])('still counts an edit of the old note %s', async (when) => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    const edit = () => writeEntry(root, { ...readEntry(root, old)!, content: 'the alder gate is lilac' });
    if (when === 'before the fade') edit();
    fade(old);
    await cli(['dormant', 'restore', old]);
    if (when === 'after the restore') edit();
    const before = state();
    expect((await undo(next)).stderr).toContain(`${old} was changed since.`);
    expect(state()).toEqual(before);
  });

  it('names no restore that would bring back a forgotten text', async () => {
    const old = add(OLD).id;
    const next = await replace(old, OLD);
    fade(old);
    await forget(next);
    const { status, stderr } = await undo(old);
    expect(status).toBe(1);
    expect(stderr).not.toContain('dormant restore');
  });

  it('names no restore of the new note when the old one was forgotten', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    await forget(old);
    fade(next);
    const { status, stderr } = await undo(next);
    expect(status).toBe(1);
    expect(stderr).not.toContain('dormant restore');
  });

  it('hides a faded new note of another member that was replaced again', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    await replace(next, 'the gate is closed');
    writeEntry(root, { ...readEntry(root, next)!, owner: 'birch' });
    fade(next);
    const member = apiCtx(root, 'default', { subject: 'api_key:m1', role: 'member', localKey: true });
    await expect(undoReplacement(member, old)).rejects.toMatchObject({
      status: 404,
      message: `memory not found: ${old}`,
    });
  });

  it('names no forget when the old note was changed after the new one', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    await memoryPin(apiCtx(root), next, true);
    expect((await cli(['decide', 'the gate stays shut', '--supersedes', old])).status).toBe(0);
    const { stderr } = await undo(next);
    expect(stderr).toContain(`${old} was changed since.`);
    expect(stderr).not.toContain('hippo forget');
  });

  it('names no forget when the old text was rejected and the new note was changed', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    const memoryId = parseMemoryId(add(OLD, { scope: quarantineScopeFor(null) }).id);
    onHandle(root, (db) =>
      recordQuarantine(db, {
        tenantId: 'default',
        memoryId,
        originalScope: null,
        reason: 'pattern:test',
        actor: 'test',
      }),
    );
    expect((await cli(['quarantine', 'reject', memoryId])).status).toBe(0);
    await memoryPin(apiCtx(root), next, true);
    const { stderr } = await undo(next);
    expect(stderr).toContain(`${old} was rejected.`);
    expect(stderr).not.toContain('hippo forget');
  });

  it('names no restore on a second undo of a note that faded since', async () => {
    const old = add(OLD).id;
    await undo(await replace(old, NEW));
    fade(old);
    const { status, stderr } = await undo(old);
    expect(status).toBe(1);
    expect(stderr).not.toContain('dormant restore');
  });

  it('names the restore when both notes with the same text faded', async () => {
    const old = add(OLD).id;
    const next = await replace(old, OLD);
    fade(old);
    fade(next);
    expect((await undo(old)).stderr).toContain(`Run \`hippo dormant restore ${next}\` first.`);
  });

  it('marks no words that the restored note says too', async () => {
    const shared = 'the keeper holds the brass key';
    const old = add(`${OLD}. ${shared}.`).id;
    const newId = await replace(old, `${NEW}. ${shared}.`);
    expect((await undo(newId)).status).toBe(0);
    const { originProject } = readEntry(root, old)!;
    const checks = [NEW, shared].map((content) => ({
      row: { content, originProject },
      projectNames: [],
      saidAt: undefined,
    }));
    expect(onHandle(root, (db) => forgottenAmong(db, 'default', checks))).toEqual([true, false]);
  });

  it('names no forget for a chat note with the words of a new note that said the same', async () => {
    const old = add(OLD).id;
    const next = await replace(old, OLD);
    add(`we heard today that ${OLD} on sundays`, CHAT);
    const done = await undo(next);
    expect(done.status).toBe(0);
    expect(done.stdout).not.toContain('hippo forget');
  });

  it.each(['old', 'fact'])('hides a faded %s of another member', async (part) => {
    const old = add(OLD).id;
    const fact = add('the gate has a bell', { ...FACT, extractedFrom: old }).id;
    const next = await replace(old, NEW);
    const id = part === 'old' ? old : fact;
    writeEntry(root, { ...readEntry(root, id)!, owner: 'birch' });
    fade(id);
    const member = apiCtx(root, 'default', { subject: 'api_key:m1', role: 'member', localKey: true });
    const before = state();
    await expect(undoReplacement(member, next)).rejects.toMatchObject({
      status: 404,
      message: `memory not found: ${next}`,
    });
    expect(state()).toEqual(before);
  });

  it('marks the words of the wrong text, so that the end of a chat does not save them again', async () => {
    const newId = await replace(add(OLD).id, NEW);
    const marks = () => onHandle(root, (db) => db.prepare('SELECT mark FROM forgotten_values').all().length);
    expect(marks()).toBe(0);
    expect((await undo(newId)).status).toBe(0);
    expect(marks()).toBeGreaterThan(0);
  });

  it('keeps the old note when it is itself a chat line with the words of the new one', async () => {
    const old = add(`Remember this: ${NEW}`, CHAT).id;
    const newId = await replace(old, NEW);
    expect((await undo(newId)).status).toBe(0);
    expect(readEntry(root, old)?.supersededBy).toBeNull();
  });

  it('keeps an earlier version from the chat, so a second undo still works', async () => {
    const a = add(NEW, CHAT).id;
    const b = await replace(a, OLD);
    const c = await replace(b, NEW);
    expect((await undo(c)).status).toBe(0);
    expect((await undo(b)).status).toBe(0);
    expect(readEntry(root, a)?.supersededBy).toBeNull();
  });

  it('refuses when the old row is gone', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    await forget(old);
    expect((await undo(next)).stderr).toContain('Nothing to take back');
    expect(readEntry(root, next)).not.toBeNull();
  });

  it('shows the old note again when the new one was forgotten', async () => {
    const old = add(OLD).id;
    const before = state();
    const newId = await replace(old, NEW);
    await forget(newId);
    expect((await undo(old)).status).toBe(0);
    expect(state()).toEqual(before);
  });

  it('allows an outcome on the successor', async () => {
    const old = add(OLD).id;
    const before = state();
    const newId = await replace(old, NEW);
    await cli(['outcome', '--bad', '--id', newId]);
    expect((await undo(newId)).status).toBe(0);
    expect(state()).toEqual(before);
  });

  it('refuses when sleep kept the new note as the only copy of a text', async () => {
    const old = add(OLD).id;
    const newId = await replace(old, NEW);
    dropAsTwin(add(NEW).id, newId);
    const refused = await undo(newId);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('in place of a duplicate');
    expect(readEntry(root, newId)).not.toBeNull();
    await forget(newId);
    expect((await undo(old)).status).toBe(0);
  });

  describe('on a note from `hippo import`', () => {
    let old: string;
    let newId: string;
    beforeEach(async () => {
      const file = join(base, 'CLAUDE.md');
      writeFileSync(file, `- ${OLD}\n`);
      await cli(['import', '--claude', file]);
      old = loadAllEntries(root, 'default').find((row) => row.content.includes(OLD))!.id;
      newId = await replace(old, NEW);
    });

    it.each(['decision', 'invalidate'])('offers no destructive way past %s', async (action) => {
      if (action === 'decision') await cli(['decide', 'the gate stays shut', '--supersedes', newId]);
      else await cli(['invalidate', '--id', newId]);
      const refused = await undo(newId);
      expect(refused.stderr).toContain(`hippo inspect ${old}`);
      expect(refused.stderr).not.toContain('hippo forget');
      expect(readEntry(root, old)?.supersededBy).toBe(newId);
    });
  });

  it('still refuses a later replacement when its target is gone', async () => {
    const a = add(OLD).id;
    const b = await replace(a, 'the alder gate opens at ten');
    await replace(b, NEW);
    await forget(b);
    const refused = await undo(a);
    expect(refused.stderr).toContain(`${b} was replaced again.`);
    expect(refused.stderr).not.toContain('--undo');
    expect(readEntry(root, a)?.supersededBy).toBe(b);
  });

  it('never revives a captured preference after the later rule was forgotten', async () => {
    const capture = (fromStart: boolean) =>
      runCapture(captureTarget(root), {
        tenantId: 'default',
        source: 'last-session',
        fromStart,
        dryRun: false,
        global: false,
        sessionTurns: [
          { role: 'user', text: 'Use `pnpm` instead of `npm`.' },
          { role: 'assistant', text: 'Done.' },
        ],
      });
    await capture(true);
    const old = loadAllEntries(root, 'default')[0]!.id;
    await capture(false);
    const rule = loadAllEntries(root, 'default').find((row) => row.pinned)!;
    expect(readEntry(root, old)?.supersededBy).toBe(rule.id);
    const before = state();
    const refused = await undo(old);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('hippo has no record');
    expect(state()).toEqual(before);
    expect((await cli(['forget', rule.id])).status).toBe(0);
    expect((await undo(old)).status).toBe(1);
    expect(loadAllEntries(root, 'default').filter((row) => row.supersededBy === null)).toEqual([]);
  });

  it('refuses a replacement from an older hippo even without facts', async () => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    onHandle(root, (db) =>
      db.exec(`UPDATE audit_log SET metadata_json = json_object('newId', metadata_json ->> 'newId')
               WHERE op = 'supersede'`),
    );
    const before = state();
    const refused = await undo(next);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('hippo has no record');
    expect(state()).toEqual(before);
  });

  it('changes nothing when a write inside it fails', async () => {
    const old = add(OLD).id;
    const newId = await replace(old, NEW);
    const before = state();
    onHandle(root, (db) =>
      db.exec(`CREATE TRIGGER no_undo BEFORE INSERT ON audit_log WHEN new.op = 'forget'
               BEGIN SELECT RAISE(ABORT, 'no room'); END`),
    );
    expect((await undo(newId)).status).not.toBe(0);
    expect(state()).toEqual(before);
  });

  it('logs only ids and prior fact values, and leaves no text after a forget', async () => {
    const old = add(OLD).id;
    const fact = add('the alder gate has a keeper', { ...FACT, extractedFrom: old }).id;
    const newId = await replace(old, NEW);
    await undo(newId);
    expect(undoRows()).toMatchObject([
      { op: 'forget', targetId: newId, metadata: { reason: `undo: replaced ${old}` } },
    ]);
    expect(logRows().find((r) => r.op === 'supersede')?.metadata).toEqual({
      newId,
      byPerson: true,
      facts: { [fact]: [FACT.confidence, readEntry(root, fact)?.halfLifeDays] },
    });
    expect(logRows().at(-2)).toMatchObject({ op: 'remember', targetId: old });
    const log = onHandle(root, (db) => JSON.stringify([auditRowsOn(db), db.prepare('SELECT * FROM meta').all()]));
    expect(log).not.toMatch(/gate/);
    await forget(old);
    expect(existsSync(join(root, 'undo'))).toBe(false);
    expect(filesHolding(OLD)).toEqual([]);
  });

  it('is what an api caller of `supersede` can take back too', async () => {
    const old = add(OLD).id;
    const { newId } = await supersede(apiCtx(root), old, NEW);
    expect((await undo(newId)).status).toBe(0);
  });
});
