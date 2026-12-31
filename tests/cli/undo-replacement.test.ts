// `hippo supersede --undo` takes one replacement back, or changes nothing and says what stands in the way.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createCallerState } from '../../src/api/callers.js';
import { memoryPin, supersede, undoReplacement } from '../../src/api/index.js';
import { DAG_LEVEL, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { SUPERSEDED_TAG } from '../../src/base/memory/stale-mark.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { maskHomePaths } from '../../src/base/util/home-path.js';
import { maskEmails } from '../../src/base/util/secret-detect.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { supersedeInTx } from '../../src/store/sqlite/entries/entry-writes.js';
import { forgottenAmong } from '../../src/store/sqlite/review/forgotten.js';
import { runCapture } from '../../src/surface/capture/command.js';
import { toolRecallText } from '../../src/surface/mcp/tool-recall.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeStore } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadAllEntries } from '../_helpers/root-forms.js';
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
  /** The one way out that a refusal names while the old text is still there. */
  const way = (old: string) =>
    `To use the old text again, copy it from \`hippo inspect ${old}\` into \`hippo remember "<text>"\`.`;
  const none = (id: string) => `hippo has no replacement of ${id} that you made and can take back.`;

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
    expect(mirror(wrong.id)).toBeUndefined();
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
    expect((await undo(a)).stderr).toContain(`Run \`hippo supersede --undo ${b}\` first`);
    expect(state()).toEqual(held);
    expect((await undo(b)).status).toBe(0);
    expect((await undo(a)).status).toBe(0);
    expect(state()).toEqual(before);
    expect((await undo(a)).stderr).toBe(`${none(a)} Nothing was changed.\n`);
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

  it('takes back a second replacement after the first successor was forgotten', async () => {
    const a = add(OLD).id;
    await forget(await replace(a, NEW));
    expect((await undo(await replace(a, 'the gate is closed'))).status).toBe(0);
    expect(readEntry(root, a)?.supersededBy).toBeNull();
  });

  it('makes the same replacement again after an undo', async () => {
    const old = add(OLD).id;
    await undo(await replace(old, NEW));
    const again = await replace(old, NEW);
    expect(readEntry(root, old)?.supersededBy).toBe(again);
    expect((await undo(old)).status).toBe(0);
    expect(undoRows()).toHaveLength(2);
  });

  it('does not take back a decision, which left the old text in place', async () => {
    const { id } = add(OLD);
    await cli(['decide', 'the alder gate stays shut', '--supersedes', id]);
    const refused = await undo(id);
    expect([refused.status, refused.stderr]).toEqual([1, `${none(id)} Nothing was changed.\n`]);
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
      expect(refused.stderr).toContain('hippo unreject');
      expect(refused.stderr).toContain('Nothing was changed.');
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
    expect(refused.stderr).toBe(`${none(old)} ${way(old)} Nothing was changed.\n`);
  });

  it.each(['pinned', 'edited', 'invalidated', 'decision'])('refuses a changed successor (%s)', async (action) => {
    const old = add(OLD).id;
    const next = await replace(old, NEW);
    if (action === 'pinned') await memoryPin(apiCtx(root), next, true);
    if (action === 'edited') writeEntry(root, { ...readEntry(root, next)!, content: 'the gate is lilac' });
    if (action === 'invalidated') await cli(['invalidate', '--id', next]);
    if (action === 'decision') await cli(['decide', 'the gate stays shut', '--supersedes', next]);
    const held = state();
    const refused = await undo(next);
    expect(refused).toMatchObject({ status: 1, stdout: '' });
    expect(refused.stderr).toBe(`${next} was changed since. ${way(old)} Nothing was changed.\n`);
    expect(state()).toEqual(held);
  });

  it.each(['old', 'fact'])('keeps a decision on the %s and points to inspect', async (part) => {
    const old = add(OLD).id;
    const fact = add('the gate has a bell', { ...FACT, extractedFrom: old });
    const next = await replace(old, NEW);
    const id = part === 'old' ? old : fact.id;
    expect((await cli(['decide', 'the gate stays shut', '--supersedes', id])).status).toBe(0);
    const before = state();
    expect((await undo(next)).stderr).toContain(`${id} was changed since. ${way(old)}`);
    expect((await cli(['inspect', old])).stdout).toContain(OLD);
    expect(state()).toEqual(before);
  });

  const SAID_BOTH = [
    'the keeper holds the brass key',
    'Email ops@acme.com before each deploy',
    'check /Users/alice/infra/runbook.md before each deploy',
  ];
  /** As a chat save stores a line. */
  const masked = (text: string) => maskHomePaths(maskEmails(text));

  it.each(SAID_BOTH)('marks no words that the restored note says too: %s', async (shared) => {
    const old = add(`${OLD}. ${shared}.`).id;
    const newId = await replace(old, `${NEW}. ${shared}.`);
    expect((await undo(newId)).status).toBe(0);
    const { originProject } = readEntry(root, old)!;
    const checks = [NEW, shared, masked(shared)].map((content) => ({
      row: { content, originProject },
      projectNames: [],
      saidAt: undefined,
    }));
    expect(onHandle(root, (db) => forgottenAmong(db, 'default', checks))).toEqual([true, false, false]);
  });

  it.each([OLD, ...SAID_BOTH.slice(1)])(
    'names no forget for a chat note with the words of a new note that said the same: %s',
    async (text) => {
      const old = add(text).id;
      const next = await replace(old, text);
      add(`we heard today that ${masked(text)} on sundays`, CHAT);
      const done = await undo(next);
      expect(done.status).toBe(0);
      expect(done.stdout).not.toContain('hippo forget');
    },
  );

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
    expect((await undo(next)).stderr).toContain(none(next));
    expect(readEntry(root, next)).not.toBeNull();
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
    expect(refused.stderr).toContain('hippo has no replacement of');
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
    expect(refused.stderr).toContain('hippo has no replacement of');
    expect(state()).toEqual(before);
  });

  it.each(['old', 'new'])(
    'says that a capture replaced the new note, and names no command (by the %s id)',
    async (by) => {
      const old = add(OLD).id;
      const next = await replace(old, NEW);
      const rule = add('the alder gate stays shut').id;
      // The write that a capture makes when a stated rule replaces a note.
      const claim = { tenantId: 'default', id: next, newId: rule, actor: 'capture' };
      expect(onHandle(root, (db) => supersedeInTx(db, claim))).toBe(true);
      const before = state();
      const refused = await undo(by === 'old' ? old : next);
      expect([refused.status, refused.stderr]).toEqual([
        1,
        `${next} was replaced since, so this can no longer be taken back. Nothing was changed.\n`,
      ]);
      expect(state()).toEqual(before);
    },
  );

  it.each(['pinned', 'unpinned', 'edited', 'replaced', 'invalidated'])(
    'keeps a fact of the new note that was %s, and refuses',
    async (action) => {
      const old = add(OLD).id;
      const next = await replace(old, NEW);
      const fact = add('the alder gate is violet', { ...FACT, extractedFrom: next }).id;
      if (action === 'pinned' || action === 'unpinned') await memoryPin(apiCtx(root), fact, true);
      if (action === 'unpinned') await memoryPin(apiCtx(root), fact, false);
      if (action === 'edited') {
        writeEntry(root, { ...readEntry(root, fact)!, content: 'the gate is lilac', confidence: 'verified' });
      }
      if (action === 'replaced') await replace(fact, 'the alder gate is lilac');
      if (action === 'invalidated') await cli(['invalidate', '--id', fact]);
      const before = state();
      const refused = await undo(next);
      expect([refused.status, refused.stderr]).toEqual([
        1,
        `${fact} was changed since. ${way(old)} Nothing was changed.\n`,
      ]);
      expect(state()).toEqual(before);
    },
  );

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

  const QUEUE = [
    'the queue check for line one runs every monday morning',
    'the queue check for line one runs each monday morning',
    'the queue check for line one runs every monday at nine in the morning',
  ];
  const sleep = async () => void (await cli(['sleep', '--no-learn', '--no-share']));
  const merged = () => loadAllEntries(root, 'default').filter((row) => row.source === 'consolidation');
  const halfLives = (ids: readonly string[]) => ids.map((id) => readEntry(root, id)?.halfLifeDays);

  it('names no restore when A, B and C have all faded', async () => {
    const a = add(OLD).id;
    const b = await replace(a, 'the alder gate opens at ten');
    const c = await replace(b, NEW);
    [a, b, c].forEach(fade);
    for (const id of [a, b, c]) {
      const refused = await undo(id);
      expect(refused.status).toBe(1);
      expect(refused.stderr).not.toContain('dormant restore');
    }
  });

  it.each(['forgotten', 'faded', 'forgotten with the same text'])(
    'refuses when the new note is not here any more: %s',
    async (how) => {
      const old = add(OLD).id;
      const next = await replace(old, how.endsWith('text') ? OLD : NEW);
      if (how === 'faded') fade(next);
      else await forget(next);
      const before = state();
      const refused = await undo(old);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`hippo inspect ${old}`);
      expect(refused.stderr).toContain('hippo remember');
      expect(refused.stderr).not.toContain('dormant restore');
      expect(state()).toEqual(before);
    },
  );

  it.each([false, true])('takes a merge of the new note with it, review on = %s', async (enabled) => {
    ({ base, root } = makeStore('undo-past-merge', { config: { review: { enabled } } }));
    const old = add('the queue check is on fridays').id;
    const next = await replace(old, QUEUE[0]!);
    const others = QUEUE.slice(1).map((text) => add(text).id);
    const before = halfLives(others);
    await sleep();
    const [joined] = merged();
    expect(joined!.parents).toContain(next);
    if (enabled) expect((await cli(['quarantine', 'approve', joined!.id])).status).toBe(0);

    expect(await undo(next)).toMatchObject({ status: 0, stderr: '' });

    expect([readEntry(root, old)?.supersededBy, readEntry(root, next), merged()]).toEqual([null, null, []]);
    for (const [i, id] of others.entries()) {
      expect(readEntry(root, id)?.supersededBy).toBeNull();
      expect(readEntry(root, id)?.halfLifeDays).toBeGreaterThanOrEqual(before[i]!);
    }
  });

  it('takes the replacement back when a later sleep only rehearsed the new note', async () => {
    const old = add('the cedar key hangs by the door').id;
    const { stdout } = await cli(['supersede', old, 'the cedar key hangs in the hall']);
    const newId = /→ (\S+)/.exec(stdout)![1]!;
    QUEUE.forEach((text) => add(text));
    await sleep();
    expect((await undo(newId)).stdout).toContain(`Took back the replacement of ${old} by ${newId}.`);
    expect(merged()).toHaveLength(1);
  });

  it('keeps a merge it restored, and the chat notes that sleep made it from', async () => {
    const sources = QUEUE.map((text) => add(text, CHAT).id);
    await sleep();
    const { id } = merged()[0]!;
    await cli(['supersede', id, QUEUE[0]!]);

    const done = await undo(id);

    expect(done.stdout).toContain(`Took back the replacement of ${id}`);
    expect(done.stdout).not.toMatch(new RegExp(sources.join('|')));
    expect(readEntry(root, id)?.supersededBy).toBeNull();
    expect(halfLives(sources)).not.toContain(undefined);
  });

  it('brings a merge of chat notes back over two undos, the last text being one of them', async () => {
    const sources = QUEUE.map((text) => add(text, CHAT).id);
    await sleep();
    const { id } = merged()[0]!;
    const next = /→ (\S+)/.exec((await cli(['supersede', id, 'the queue check is on mondays'])).stdout)![1]!;
    await cli(['supersede', next, QUEUE[0]!]);

    expect((await undo(next)).status).toBe(0);
    expect((await undo(id)).status).toBe(0);

    expect(readEntry(root, id)?.supersededBy).toBeNull();
    expect(halfLives(sources)).not.toContain(undefined);
  });

  it('does not take back a sleep merge', async () => {
    QUEUE.forEach((text) => add(text));
    await sleep();
    const { id } = merged()[0]!;
    const before = state();
    expect((await undo(id)).status).toBe(1);
    expect(state()).toEqual(before);
  });
});
