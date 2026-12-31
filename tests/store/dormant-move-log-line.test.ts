// Every way a memory is put away leaves one log line with its reason, in the move's own transaction.
import { afterEach, describe, expect, it } from 'vitest';
import { consolidate } from '../../src/index.js';
import { projectNameRepair } from '../../src/api/index.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { PROTECTED_ROWS as protect } from '../../src/base/memory/memory-audit.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { loadAllEntries, loadDormantMemories, repairQualityOnce } from '../_helpers/root-forms.js';
import { removeDir } from '../_helpers/remove-dir.js';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) removeDir(r);
});
const { writeEntry, sqliteStore, apiCtx, sessionDb } = sessionPerTest();

function newRoot(): string {
  const root = makeRoot('dormant-line');
  roots.push(root);
  return root;
}

function seed(root: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const base = createMemory(content, { layer: Layer.Episodic, baseHalfLifeDays: 7 });
  const entry = { ...base, ...extra };
  writeEntry(root, entry);
  return entry;
}

const logLines = (root: string, id: string) =>
  listAuditEvents(sessionDb(root), { tenantId: 'default', limit: 1000 })
    .filter((e) => e.targetId === id && e.metadata.reason !== undefined)
    .map(({ op, metadata: { backup: _backup, ...metadata } }) => ({ op, ...metadata }));

const later = (): Date => new Date(Date.now() + 400 * DAY_MS);

const WAYS = [
  {
    way: "sleep's fade",
    line: { op: 'dormant_move', reason: 'decay' },
    put: async (root: string) => {
      const ids = ['the build step needs the cache first', 'staging lives in the eu region'].map(
        (t) => seed(root, t).id,
      );
      await consolidate(root, { now: later() });
      return ids;
    },
  },
  {
    way: 'a note deleted in the other tool',
    line: { op: 'agent_memory_set_aside', reason: 'source-deleted', why: 'note-gone' },
    put: async (root: string) => {
      const source = 'agent-memory:claude-code:p-0/deploy.md#0';
      const row = seed(root, 'run the schema check before a deploy', { source, tags: ['claude-code-memory'] });
      await sqliteStore(root).agentImport.applyContainer({
        tenantId: 'default',
        dryRun: false,
        tag: 'claude-code-memory',
        prefixes: ['agent-memory:claude-code:p-0/'],
        rows: [{ id: row.id, source, tagged: true }],
        steps: [{ kind: 'setAside', id: row.id, why: 'note-gone' }],
      });
      return [row.id];
    },
  },
  {
    way: 'project repair',
    line: { op: 'dormant_move', reason: 'project-repair' },
    put: async (root: string) => {
      const parents = ['repo-a', 'repo-b'].map(
        (originProject) => seed(root, `the parser lives in ${originProject}`, { originProject }).id,
      );
      const merged = seed(root, 'both repos share one parser', { source: 'consolidation', originProject: '', parents });
      await projectNameRepair(apiCtx(root), { dryRun: false });
      return [merged.id];
    },
  },
  {
    way: 'junk repair',
    line: { op: 'quality_repair', reason: 'sentence-fragment' },
    put: async (root: string) => {
      const cut = seed(root, 'finished), which strongly suggests the plugin is the client', {
        source: 'capture',
        confidence: 'observed',
      });
      await repairQualityOnce(storeFilesOf(root), 'default', protect);
      return [cut.id];
    },
  },
];

describe('a memory put away leaves one log line with its reason', () => {
  it.each(WAYS)('$way', async ({ put, line }) => {
    const root = newRoot();

    const ids = await put(root);

    expect(
      loadDormantMemories(root, 'default')
        .map((d) => d.id)
        .sort(),
    ).toEqual([...ids].sort());
    for (const id of ids) expect(logLines(root, id)).toEqual([line]);
  });

  it('a move whose log line cannot be written is rolled back', async () => {
    const root = newRoot();
    const row = seed(root, 'the build step needs the cache first');
    sessionDb(root).exec(
      `CREATE TRIGGER no_line BEFORE INSERT ON audit_log WHEN NEW.op = 'dormant_move' BEGIN SELECT RAISE(ABORT, 'no line'); END`,
    );

    await expect(consolidate(root, { now: later() })).rejects.toThrow('no line');

    expect(loadAllEntries(root, 'default').map((e) => e.id)).toEqual([row.id]);
    expect(loadDormantMemories(root, 'default')).toEqual([]);
  });
});
