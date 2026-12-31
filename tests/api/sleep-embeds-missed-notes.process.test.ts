// Sleep gives a vector to each note that a stopped `hippo remember` left without one, and to no text from outside.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { quarantineApprove, quarantineReject, supersede } from '../../src/api/index.js';
import { sleepWholeStore } from '../../src/api/sleep/sleep.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { FailureNotices } from '../../src/base/util/failure-notices.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { sleepResultLines } from '../../src/surface/cli/sleep-render.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { startHashedEmbeddings, type HashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeStore } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry } = sessionPerTest();

type Settings = Readonly<Record<string, string | boolean>>;

let base: string;
let root: string;
let embedder: HashedEmbeddings;

const embeddings = (over: Settings = {}) => ({
  provider: 'openai',
  model: 'hashed-16',
  apiBaseUrl: embedder.url,
  ...over,
});
const configure = (over: Settings = {}, embed: Settings = {}) =>
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({ embeddings: embeddings(embed), autoLearnOnSleep: false, ...over }),
  );

beforeEach(async () => {
  embedder = await startHashedEmbeddings();
  ({ base, root } = makeStore('missed-notes'));
  configure();
  mkdirSync(join(base, 'home'));
  vi.stubEnv('HIPPO_HOME', join(base, 'home', '.hippo'));
  vi.stubEnv('HOME', join(base, 'home'));
  vi.stubEnv('OPENAI_API_KEY', 'made-up-key');
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
});

afterEach(async () => {
  await embedder.close();
});

/** Which rows hold a vector and a physics row, by the text of the note. */
function indexed(): Record<string, { vector: number; physics: number }> {
  // SAFETY: the SELECT names the three keys.
  const rows = onHandle(root, (db) =>
    db
      .prepare(
        `SELECT content, EXISTS(SELECT 1 FROM memory_vectors v WHERE v.memory_id = m.id) AS vector,
                EXISTS(SELECT 1 FROM memory_physics p WHERE p.memory_id = m.id) AS physics FROM memories m`,
      )
      .all(),
  ) as { content: string; vector: number; physics: number }[];
  return Object.fromEntries(rows.map(({ content, vector, physics }) => [content, { vector, physics }]));
}

function note(content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...over };
  writeEntry(root, row);
  return row;
}

/** Notes that share too few words for sleep to join two of them. */
const notes = (n: number) =>
  Array.from({ length: n }, (_, i) => note(`crate${i} stands${i} on${i} shelf${i} of${i} depot${i}`));
/** A Context that has warned of nothing yet, as a new process has. */
function freshCtx() {
  const ctx = apiCtx(root);
  return { ...ctx, infra: { ...ctx.infra, failureNotices: new FailureNotices() } };
}
const sleep = (opts = {}) => sleepWholeStore(freshCtx(), { noShare: true, ...opts });
const warnings = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

function hold(content: string, over: Partial<MemoryEntry> = {}): string {
  const { id } = note(content, { ...over, scope: quarantineScopeFor(null) });
  const record = { tenantId: 'default', memoryId: parseMemoryId(id), originalScope: null, reason: 'pattern:test' };
  onHandle(root, (db) => recordQuarantine(db, { ...record, actor: 'test' }));
  return id;
}

const slackRow = (n: number): Partial<MemoryEntry> => ({
  kind: 'raw',
  scope: 'slack:public:C1',
  artifactRef: `slack://T1/C1/${n}.1`,
  tags: ['source:slack', 'channel:C1', 'user:U1'],
});
const withVector = () => Object.values(indexed()).filter((row) => row.vector === 1).length;

describe('a note that a killed hippo remember left without a vector', () => {
  it('gets its vector and its physics row from the next hippo sleep, which says so', async () => {
    const text = 'Birch keeps the spare warehouse key in the red tin';
    embedder.setFault('stall');
    const child = spawn(process.execPath, [HIPPO_BIN, 'remember', text], { cwd: base, stdio: 'ignore' });
    await vi.waitFor(() => expect(embedder.requests()).toBe(1), { timeout: 20_000 });
    child.kill('SIGKILL');
    await once(child, 'exit');
    embedder.setFault(null);
    expect(indexed()[text]).toEqual({ vector: 0, physics: 0 });

    const run = await hippoRunAsync(['sleep'], { cwd: base });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('Embedded 1 note that had no search vector.');
    expect(indexed()[text]).toEqual({ vector: 1, physics: 1 });
  });

  it('is embedded one time when the same sleep learned it from git', async () => {
    configure({ autoLearnOnSleep: true });
    const git = (...args: string[]) =>
      spawnSync('git', ['-C', base, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args]);
    git('init', '-q');
    const fixes = ['Cedar invoice printed twice', 'Alder login loops forever', 'Birch parcel weighs nothing'];
    for (const fix of fixes) git('commit', '-q', '--allow-empty', '-m', `fix: ${fix}`);

    const run = await hippoRunAsync(['sleep'], { cwd: base });

    expect(run.status, run.stderr).toBe(0);
    expect(embedder.texts()).toHaveLength(3);
    for (const fix of fixes) expect(embedder.texts().join()).toContain(fix);
    expect(run.stdout).not.toContain('search vector');
  });
});

describe('the notes that sleep embeds', () => {
  it('are the notes of the person and what hippo made of them, never a held, rejected or connector text', async () => {
    const wanted = [
      note('my own note about the red crate'),
      note('a private note about my pay', { scope: 'personal:private:local' }),
      note('page seven of the vault says hello', { kind: 'raw', artifactRef: 'vault:v1:page7', source: 'vault' }),
      note('please pack the blue lorry first', { kind: 'raw', source: 'user-message' }),
      note('claude noted that builds need node', { source: 'agent-memory:claude', tags: ['agent-memory'] }),
      note('joined facts on lorries', { source: 'consolidation', confidence: 'inferred' }),
      note('someone tagged this by hand', { tags: ['source:slack'] }),
    ].map((row) => row.content);
    const old = note('the gate opens at nine');
    const next = await supersede(apiCtx(root), old.id, 'the gate opens at ten');
    onHandle(root, (db) => db.exec('DELETE FROM memory_vectors'));
    const member = hold('a member wrote this harmless line');
    await quarantineApprove(apiCtx(root), member);
    hold('a held order to open the vault');
    await quarantineReject(apiCtx(root), hold('a rejected order to open the vault'));
    note('lunch is at noon', slackRow(1));
    note('session digest of a monday', { tags: ['session-digest'], source: 'session-digest' });
    note('an old note whose scope nobody knows', { scope: 'unknown:legacy' });
    const slackId = hold('approved from slack: bring umbrellas', slackRow(2));
    await quarantineApprove(apiCtx(root), slackId);
    note('parser drops commas', { ...slackRow(3), artifactRef: 'github://alder/app/issue/3', tags: ['source:github'] });
    const before = embedder.texts().length;

    const result = await sleep();

    const all = [...wanted, old.content, 'the gate opens at ten', 'a member wrote this harmless line'];
    expect(next.ok).toBe(true);
    const rows = Object.entries(indexed());
    expect(
      rows
        .filter(([, row]) => row.vector + row.physics === 2)
        .map(([text]) => text)
        .sort(),
    ).toEqual(all.sort());
    expect(rows.filter(([, row]) => row.vector + row.physics === 0)).toHaveLength(7);
    expect(embedder.texts()).toHaveLength(before + all.length);
    expect(result.embedded).toEqual({ notes: all.length, more: false });
    expect((await sleep()).embedded).toBeUndefined();
  });

  it('are 100 at most in one sleep, and the next sleep goes on', async () => {
    notes(103);

    const first = await sleep();

    expect(first.embedded).toEqual({ notes: 100, more: true });
    expect((await sleep()).embedded).toEqual({ notes: 3, more: false });
    expect(withVector()).toBe(103);
    expect(new Set(embedder.texts()).size).toBe(embedder.texts().length);
  });

  it('do not wait for a note that the model refuses', async () => {
    const [bad] = notes(5);
    embedder.refuse(bad!.content);
    const stderr = warnings();

    const result = await sleep();

    expect(result.embedded).toEqual({ notes: 4, more: false });
    expect(indexed()[bad!.content]).toEqual({ vector: 0, physics: 0 });
    expect(stderr.mock.calls.join('').match(/embedding failed/g)).toHaveLength(1);
  });

  it('are tried 3 times when the model is down, with one warning, and the sleep ends as before', async () => {
    notes(8);
    embedder.setStatus(503);
    const stderr = warnings();

    const result = await sleep();

    expect(result).toMatchObject({ active: 8 });
    expect(result.embedded).toBeUndefined();
    // The provider asks three times for each note.
    expect(embedder.requests()).toBe(3 * 3);
    expect(stderr.mock.calls.join('').match(/embedding failed/g)).toHaveLength(1);
  });

  it('are none in a dry run', async () => {
    notes(2);

    const result = await sleep({ dryRun: true });

    expect(result).not.toHaveProperty('embedded');
    expect([embedder.requests(), withVector()]).toEqual([0, 0]);
  });

  it.each([
    ['off', () => configure({}, { enabled: false }), undefined],
    ['not installed', () => undefined, false],
  ])('are none, and nothing is said, when the model is %s', async (_name, prepare, available) => {
    notes(2);
    prepare();
    const stderr = warnings();
    const ctx = freshCtx();
    const absent = (): EmbeddingProvider => ({
      kind: 'local',
      model: 'm',
      id: 'local:m',
      isAvailable: () => false,
      embed: () => Promise.reject(new Error('not installed')),
    });
    const infra = available === false ? { ...ctx.infra, embedderFor: absent } : ctx.infra;

    const result = await sleepWholeStore({ ...ctx, infra }, { noShare: true });

    expect(result).not.toHaveProperty('embedded');
    expect(embedder.requests()).toBe(0);
    expect(stderr.mock.calls.join('')).not.toMatch(/embed|vector/);
  });

  it('are none, with the command that rebuilds, when another model built the index', async () => {
    notes(2);
    await sleep();
    configure({}, { model: 'hashed-other' });
    note('one more note for the other model');
    hold('a held order for the other model');
    const [stderr, before] = [warnings(), embedder.texts().length];

    const result = await sleep();

    expect(result).not.toHaveProperty('embedded');
    expect(embedder.texts()).toHaveLength(before);
    expect(stderr.mock.calls.join('').match(/run 'hippo embed' to rebuild it/g)).toHaveLength(1);
  });
});

describe('what hippo sleep prints of them', () => {
  const lines = (embedded: { notes: number; more: boolean }, flag = '') =>
    sleepResultLines({ active: 1, removed: 0, mergedEpisodic: 0, newSemantic: 0, dryRun: false, embedded }, flag).join(
      '\n',
    );

  it('is the count, and the way to the rest only when the sleep stopped early', () => {
    expect(lines({ notes: 1, more: false })).toMatch(/\nEmbedded 1 note that had no search vector\.$/);
    expect(lines({ notes: 100, more: true }, ' --global')).toContain(
      'Embedded 100 notes that had no search vector.\n' +
        'There can be more: the next sleep goes on, or `hippo embed --global` embeds every memory now.',
    );
  });
});
