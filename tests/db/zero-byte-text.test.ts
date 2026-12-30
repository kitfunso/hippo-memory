// Some Node versions read a text only up to its first zero byte: a person's text with one is refused, a program's
// is stored with a sign in its place, and an older store's is mended, so no note is read back short.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { quarantineApprove, reject, remember, retrieve, sleepWholeStore, supersede } from '../../src/api/index.js';
import {
  objectCreate,
  objectGet,
  objectList,
  objectSupersede,
  type ObjectWrites,
} from '../../src/api/objects/objects.js';
import { incidentOpen, incidentResolve } from '../../src/api/objects/object-kinds.js';
import { predictionById, predictionClose, predictionRecord } from '../../src/api/objects/predictions.js';
import { traceRecord } from '../../src/api/memories/trace.js';
import { rememberUntrusted } from '../../src/api/memories/remember.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { canReadScope } from '../../src/base/scope/recall-scope.js';
import { RejectedValueError } from '../../src/base/errors/api-errors.js';
import { captureError } from '../../src/domain/learn/autolearn.js';
import type { SavableKind } from '../../src/base/records/object-types.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { writeEntriesTogether } from '../../src/store/sqlite/entries/entry-writes.js';
import { makeEnv } from '../_helpers/cli-env.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, readEntry, sessionDb, writeEntry } = sessionPerTest();

const NUL = '\0';
const words = (min: number) =>
  map(arr(pick(['port', 'eight', ' ', '\n', ':private:', 'é', '🦛', NUL, NUL]), min, 6), (parts) => parts.join(''));
const marked = (text: string): string => text.replaceAll(NUL, '\uFFFD');

it('a note a person saves is read back whole or refused by name, in its text, lead-in and scope', async () => {
  const root = makeRoot('zero-byte-person');
  const ctx = apiCtx(root);
  const old = await remember(ctx, { content: 'the port of the first draft' });
  let refused = 0;
  await forAll(3, 60, both(words(1), both(words(0), words(0))), async ([text, [lead, place]]) => {
    const note = { content: `note ${text} end`, leadIn: `lead ${lead} in`, scope: `team${place}x` };
    const bad = Object.values(note).some((field) => field.includes(NUL));
    if (bad) {
      refused++;
      await expect(remember(ctx, note)).rejects.toThrow(/^(memory content|lead-in|scope) holds a zero byte/);
    } else {
      const { id } = await remember(ctx, note);
      expect(readEntry(root, id)).toMatchObject({ content: note.content, scope: note.scope });
    }
    if (!text.includes(NUL)) return;
    await expect(supersede(ctx, old.id, note.content)).rejects.toThrow(/zero byte/);
    const decision = { decisionText: 'freeze the port', context: note.content };
    await expect(objectCreate(ctx, 'decision', decision)).rejects.toThrow(/^decision holds a zero byte/);
  });
  expect(refused).toBeGreaterThan(20);
});

it('a change summary, a resolution, a claim and a closure note with a zero byte are refused, and nothing moves', async () => {
  const ctx = apiCtx(makeRoot('zero-byte-change'));
  const changeSummary = `moved to port${NUL} 9090`;
  const refusesChange = async <K extends SavableKind>(kind: K, write: ObjectWrites[K]): Promise<void> => {
    const first = await objectCreate(ctx, kind, write);
    const next = () => ({ ...write, changeSummary });
    const change = objectSupersede(ctx, kind, { id: first.id, next });
    await expect(change, kind).rejects.toThrow(/^change summary holds a zero byte/);
    expect((await objectList(ctx, kind, {})).map(({ id, status }) => [id, status])).toEqual([[first.id, 'active']]);
  };
  await refusesChange('policy', { policyName: 'gate', policyText: 'the gate opens at eight' });
  await refusesChange('process', { processName: 'release', steps: ['build', 'ship'] });
  await refusesChange('skill', { skillName: 'deploy', instructions: 'push the tag' });
  await refusesChange('project_brief', { repo: 'alder', summary: 'the build runs on port 9090' });
  await refusesChange('customer_note', { customer: 'Birch', note: 'wants a call' });
  const incident = await incidentOpen(ctx, { incidentText: 'the gate stayed shut' });
  await expect(incidentResolve(ctx, incident.id, changeSummary)).rejects.toThrow(/^resolution text holds a zero byte/);
  expect(await objectGet(ctx, 'incident', incident.id)).toMatchObject({ status: 'open', resolutionText: null });
  const claim = { claimText: 'the Cedar gate takes two days', classTag: 'gate' };
  const { id } = await predictionRecord(ctx, claim);
  const bad = { ...claim, claimText: `the Cedar gate takes${NUL} three days` };
  await expect(predictionRecord(ctx, bad)).rejects.toThrow(/^claim holds a zero byte/);
  const close = { closureState: 'closed', closureNote: changeSummary } as const;
  await expect(predictionClose(ctx, id, close)).rejects.toThrow(/^closure note holds a zero byte/);
  expect(await predictionById(ctx, id)).toMatchObject({ closureState: 'open' });
});

it('a note a program saves keeps every word, with a sign where the zero byte was', async () => {
  const root = makeRoot('zero-byte-program');
  const ctx = apiCtx(root);
  const now = new Date('2026-12-01T00:00:00Z');
  await forAll(4, 60, both(words(1), both(words(0), words(0))), ([text, [lead, place]]) => {
    const row = createMemory(`note ${text} end`, { leadIn: `lead ${lead} in`, scope: `team${place}x` });
    writeEntry(root, row);
    const { content, leadIn, scope } = readEntry(root, row.id)!;
    expect([content, leadIn, scope]).toEqual([row.content, row.leadIn!, row.scope!].map(marked));
  });
  const failed = captureError({ command: 'cat x.bin', exitCode: 1, stderr: `Error: bad${NUL}block 7` }, undefined, now);
  const kept = await remember(ctx, { content: failed.content });
  expect(readEntry(root, kept.id)!.content).toContain('bad\uFFFDblock 7');
  const steps = [{ action: 'cat x.bin', observation: `part one${NUL}part two` }];
  const trace = { task: 'read the file', steps, outcome: 'success', sessionId: null, source: 'cli' } as const;
  const traced = await traceRecord(ctx, { ...trace, tags: [] });
  expect(readEntry(root, traced.id)!.content).toContain('part one\uFFFDpart two');
  const post = {
    content: `the live port${NUL} is 9090`,
    kind: 'raw',
    event: { connector: 'slack', eventId: 'e1' },
  } as const;
  const said = await rememberUntrusted(ctx, post);
  expect(readEntry(root, said.id)!.content).toBe('the live port\uFFFD is 9090');
});

it('a program cannot save a rejected value by a zero byte in it, and its mirror file holds the text of the row', async () => {
  const root = makeRoot('zero-byte-rejected');
  await reject(apiCtx(root), { value: 'the gate opens at bad\uFFFDblock 7', reason: 'wrong' });
  const row = createMemory(`the gate opens at bad${NUL}block 7`);
  expect(() => writeEntry(root, row)).toThrow(RejectedValueError);
  expect(() => writeEntriesTogether(sessionDb(root), storeFilesOf(root), [row])).toThrow(RejectedValueError);

  const kept = createMemory(`the gate opens at good${NUL}block 8`);
  writeEntry(root, kept);
  const mirrors = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes(kept.id));
  expect(mirrors.map((name) => readFileSync(join(root, name), 'utf8'))).toEqual([
    expect.stringContaining('good\uFFFDblock 8'),
  ]);
});

it('a file and a captured text with a zero byte are taken once, however often they come', async () => {
  const { cwd, globalRoot } = makeEnv('zero-byte-import');
  onTestFinished(() => removeDir(cwd));
  const env = {
    ...process.env,
    HIPPO_HOME: globalRoot,
    HOME: cwd,
    USERPROFILE: cwd,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
  writeFileSync(join(cwd, 'notes.md'), `The Alder build prints bad${NUL}block at line seven\n`);
  writeFileSync(join(cwd, 'said.md'), `Decision: Birch uses port${NUL} 9090 for the staging gate\n`);
  const rows = async (): Promise<number> => {
    await runCliOut(['import', '--markdown', 'notes.md'], { cwd, env });
    await runCliOut(['capture', '--file', 'said.md'], { cwd, env });
    return loadAllEntries(join(cwd, '.hippo'), 'default').filter((row) => row.content.includes('\uFFFD')).length;
  };
  expect([await rows(), await rows()]).toEqual([2, 2]);
});

/** Stores texts as an older hippo did, zero bytes and all, in a store of that hippo's schema. */
function storeAsBefore(root: string, change: (old: DatabaseSync) => void): void {
  sessionDb(root).close();
  const old = new DatabaseSync(getHippoDbPath(root));
  change(old);
  old.exec("UPDATE meta SET value = '70' WHERE key = 'schema_version'; PRAGMA user_version = 70");
  old.close();
}

it('the first read of an older store shows the whole of each note, and no private note of a cut scope', async () => {
  const root = makeRoot('zero-byte-old');
  const open = createMemory('the build log is here');
  const hidden = createMemory('the salary list is here', { kind: 'raw' });
  for (const row of [open, hidden]) writeEntry(root, row);
  storeAsBefore(root, (old) => {
    const cut = old.prepare('UPDATE memories SET content = ?, lead_in = ?, scope = ? WHERE id = ?');
    cut.run(`the build${NUL} log is here`, `which${NUL} log`, `team${NUL}a`, open.id);
    cut.run('the salary list is here', null, `team${NUL}:private:pay`, hidden.id);
  });

  const reader = apiCtx(root, 'default', { subject: 'api_key:k1', role: 'member', owner: 'alder' });
  const { results } = await retrieve(reader, { query: 'kettle', window: { freshTailCount: 5 } });
  // Newer Node versions read past a zero byte, so only the stored sign shows the repair on each of them.
  expect(readEntry(root, hidden.id)!.scope).toBe('team\uFFFD:private:pay');
  expect(results.map((row) => row.content)).not.toContain('the salary list is here');
  // A read by id, as the dashboard's, takes the scope of the row it was handed.
  expect(canReadScope(reader.actor, readEntry(root, hidden.id)!.scope)).toBe(false);
  expect(readEntry(root, open.id)).toMatchObject({
    content: 'the build\uFFFD log is here',
    leadIn: 'which\uFFFD log',
    scope: 'team\uFFFDa',
  });
});

it('the upgrade opens no note of a scope with a zero byte, wherever the byte stands', async () => {
  const root = makeRoot('zero-byte-scopes');
  const scopes = ['slack:private:pay', 'unknown:legacy', 'personal:private:bob', 'quarantine:private:x'].flatMap(
    (scope) => Array.from({ length: scope.length + 1 }, (_, at) => `${scope.slice(0, at)}${NUL}${scope.slice(at)}`),
  );
  const rows = scopes.map((_, i) => createMemory(`salary list ${i}`));
  for (const row of rows) writeEntry(root, row);
  storeAsBefore(root, (old) => {
    const set = old.prepare('UPDATE memories SET scope = ? WHERE id = ?');
    for (const [i, scope] of scopes.entries()) set.run(scope, rows[i]!.id);
  });

  const { results } = await retrieve(apiCtx(root), { query: 'salary list' });

  expect(results.map((row) => row.content)).toEqual([]);
  expect(
    loadAllEntries(root, 'default')
      .map((row) => row.scope)
      .sort(),
  ).toEqual(scopes.map(marked).sort());
});

/** A store of an older hippo with one note held for review, a zero byte in its text and in both copies of its scope. */
function heldAsBefore(root: string): string {
  const row = createMemory('the build log is here', { scope: 'team' });
  writeEntry(root, row);
  const review = {
    tenantId: 'default',
    memoryId: parseMemoryId(row.id),
    originalScope: 'team',
    reason: 'poisoned',
    actor: 'cli',
  };
  recordQuarantine(sessionDb(root), review);
  storeAsBefore(root, (old) => {
    old
      .prepare('UPDATE memories SET content = ?, scope = ?')
      .run(`the build${NUL} log is here`, `quarantine:private:team${NUL}a`);
    old.prepare('UPDATE memory_quarantine SET original_scope = ?').run(`team${NUL}a`);
  });
  return row.id;
}

it('a review that waited in an older store, of a note with a zero byte in its scope, can still be approved', async () => {
  const root = makeRoot('zero-byte-review');
  const id = heldAsBefore(root);

  await quarantineApprove(apiCtx(root), id);

  expect(readEntry(root, id)!.scope).toBe('team\uFFFDa');
});

it('a review of a note that a program saves now, with a zero byte in its scope, can be approved too', async () => {
  const root = makeRoot('zero-byte-review-new');
  const ctx = apiCtx(root);
  const held = createMemory('the vault code is here', { scope: `quarantine:private:team${NUL}a` });
  const quarantine = { originalScope: `team${NUL}a`, reason: 'poisoned' };
  await ctx.store.connectorWrites.writeConnectorEntry({ entry: held, actor: 'cli', quarantine });
  expect(readEntry(root, held.id)!.scope).toBe('quarantine:private:team\uFFFDa');

  await quarantineApprove(apiCtx(root), held.id);

  expect(readEntry(root, held.id)!.scope).toBe('team\uFFFDa');
});

/** Every byte the repair may touch, read past the first zero one, and the schema it stands at. */
function storedBytes(root: string): unknown[] {
  const db = new DatabaseSync(getHippoDbPath(root));
  try {
    return [
      db.prepare('SELECT id, hex(content), hex(scope), hex(lead_in), duplicate_hash, updated_at FROM memories').all(),
      db.prepare('SELECT hex(original_scope) FROM memory_quarantine').all(),
      db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get(),
    ];
  } finally {
    db.close();
  }
}

it('an upgrade that stops half way leaves the older store as it was, the next one ends it, and a second run changes nothing', () => {
  const root = makeRoot('zero-byte-stopped');
  const id = heldAsBefore(root);
  const before = storedBytes(root);
  const { exec } = DatabaseSync.prototype;
  const full = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql.startsWith('UPDATE memory_quarantine')) throw new Error('disk I/O error');
    exec.call(this, sql);
  });
  expect(() => readEntry(root, id)).toThrow('disk I/O error');
  full.mockRestore();
  expect(storedBytes(root)).toEqual(before);

  expect(readEntry(root, id)!.content).toBe('the build\uFFFD log is here');
  const ended = storedBytes(root);
  storeAsBefore(root, () => {});
  expect(readEntry(root, id)!.content).toBe('the build\uFFFD log is here');
  expect(storedBytes(root)).toEqual(ended);
});

it.each(['audit_log', 'memories_trigram'])('an older store that lost its %s still opens after the upgrade', (table) => {
  const root = makeRoot('upgrade-no-audit');
  const row = createMemory('the build log is here');
  writeEntry(root, row);
  storeAsBefore(root, (old) => {
    old.prepare('UPDATE memories SET content = ?').run(`the build${NUL} log is here`);
    old.exec(`DROP TABLE ${table}`);
  });
  expect(readEntry(root, row.id)!.content).toBe('the build\uFFFD log is here');
});

it('the repair of an older store never undoes an edit that another command saves meanwhile', async () => {
  const root = makeRoot('zero-byte-race');
  const id = heldAsBefore(root);
  const other = new DatabaseSync(getHippoDbPath(root), { timeout: 0 });
  onTestFinished(() => other.close());
  const newer = 'the build log moved to Cedar';
  const tries: Array<'refused' | 'saved'> = [];
  // The other command tries its edit right after each statement that looks for a zero byte.
  const tryEdit = (sql: string): void => {
    if (tries.includes('saved') || !sql.includes('char(0)')) return;
    try {
      other.exec(`UPDATE memories SET content = '${newer}'`);
      tries.push('saved');
    } catch {
      tries.push('refused');
    }
  };
  const { exec } = DatabaseSync.prototype;
  const { all } = StatementSync.prototype;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    tryEdit(sql);
  });
  vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: StatementSync, ...params) {
    const rows = all.apply(this, params);
    tryEdit(this.sourceSQL);
    return rows;
  });
  onTestFinished(() => void vi.restoreAllMocks());

  await sleepWholeStore(apiCtx(root), { noShare: true });

  expect(tries).not.toEqual([]);
  expect(readEntry(root, id)!.content).toBe(tries.includes('saved') ? newer : 'the build\uFFFD log is here');
});
