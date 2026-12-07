// Scratch homes, projects and stores for the agent memory sync tests; nothing here reads the real home.
import type { FullContext } from './api-ctx.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { adminActor } from '../../src/api/index.js';
import { claudeFolderName } from '../../src/domain/agent-memories/claude-code.js';
import { emptyTally, totalTally, type ImportReport, type Tally } from '../../src/base/memory/agent-memory-report.js';
import type { Machine } from '../../src/base/util/agent-homes.js';
import type { ToolId } from '../../src/base/memory/agent-memory-tools.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import type { DormantMemory } from '../../src/base/ports/store/dormant.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { isInitialized } from '../../src/host/project-identity.js';
import { apiCtx } from './api-ctx.js';
import { loadDormantMemories, loadAllEntries } from './root-forms.js';
import type { AuditOp } from '../../src/base/records/audit-ops.js';
import { initTestStore } from './store-template.js';
import { removeDir } from './remove-dir.js';
import { REAL_IO } from './real-io.js';

export interface World {
  readonly dir: string;
  readonly home: string;
  readonly project: string;
  readonly local: string;
  readonly global: string;
  readonly machine: Machine;
}

/** A scratch home, a project with its own store, and HIPPO_HOME pointed at a global store that does not exist yet. */
export function openWorld(): World {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'hippo-agentmem-sync-')));
  const home = join(dir, 'home');
  mkdirSync(home);
  const project = join(dir, 'proj');
  const local = join(project, '.hippo');
  initTestStore(local);
  const world = {
    dir,
    home,
    project,
    local,
    global: join(dir, 'global'),
    machine: { home, env: {}, platform: process.platform, ...REAL_IO },
  };
  vi.stubEnv('HIPPO_HOME', world.global);
  return world;
}

export function closeWorld(w: World): void {
  removeDir(w.dir);
}

export function note(dir: string, file: string, body: string, yaml = 'type: feedback'): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, `---\n${yaml}\n---\n${body}\n`, 'utf8');
  return path;
}

/** The folder Claude Code keeps a project's notes in, under the world's home. */
export const projectNotes = (w: World, project = w.project): string =>
  join(w.home, '.claude', 'projects', claudeFolderName(project), 'memory');

/** A Codex memory summary; the lines follow its `## User Profile` heading. */
export function codexSummary(w: World, ...lines: string[]): string {
  const file = join(w.home, '.codex', 'memories', 'memory_summary.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, ['v1', '', '## User Profile', '', ...lines, ''].join('\n'), 'utf8');
  return file;
}

export const agentRows = (root: string): MemoryEntry[] =>
  isInitialized(root) ? loadAllEntries(root, 'default').filter((e) => e.source.startsWith('agent-memory:')) : [];

export const liveRows = (root: string): MemoryEntry[] => agentRows(root).filter((e) => !e.supersededBy);

export const liveTexts = (root: string): string[] =>
  liveRows(root)
    .map((e) => e.content)
    .sort();

export function withDb<T>(root: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

export const dormantRows = (root: string): DormantMemory[] =>
  isInitialized(root) ? loadDormantMemories(root, 'default', { limit: 1000 }) : [];

export const auditCount = (root: string, op: AuditOp): number =>
  withDb(root, (db) => listAuditEvents(db, { tenantId: 'default', op, limit: 10000 }).length);

export const toolTally = (report: ImportReport, tool: ToolId): Tally =>
  report.tools.find((t) => t.tool === tool)?.tally ?? emptyTally();

export const tally = (report: ImportReport): Tally => totalTally(report);

export const ctxFor = (root: string): FullContext => apiCtx(root, 'default', adminActor('test'));

export const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Design 3's container id, worked out here rather than taken from the code under test. */
export function expectedContainer(dir: string, scope: 'p' | 'u'): string {
  const real = realpathSync.native(dir).replace(/\\/g, '/');
  return `${scope}-${sha(process.platform === 'win32' ? real.toLowerCase() : real).slice(0, 12)}`;
}
