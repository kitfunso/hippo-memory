// Design 2 and 9: which store each pass writes to, the handover, and what may leave a store.
import { diskAgentFiles } from '../../src/infra/agent-files.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dormantRestore } from '../../src/api/index.js';
import { gitLayout } from '../../src/domain/agent-memories/git.js';
import type { Machine } from '../../src/base/util/agent-homes.js';
import type { GitRunner } from '../../src/base/ports/git.js';
import { processGit } from '../../src/infra/git-runner.js';
import { containerId, containerPrefix } from '../../src/domain/agent-memories/source.js';
import {
  importAtSessionEnd,
  importForStore,
  importProjectMemories,
  importSessionFolder,
} from '../../src/api/agent-memories.js';
import { projectNameRepair } from '../../src/api/objects/projects.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import type { ImportReport } from '../../src/base/memory/agent-memory-report.js';
import { createMemory } from '../../src/entry/memory.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { isInitialized, resolveProjectIdentity } from '../../src/host/project-identity.js';
import { autoShare } from '../../src/domain/sharing/share.js';
import { syncGlobalToLocal } from '../../src/domain/sharing/global-sync.js';
import {
  agentRows,
  closeWorld,
  codexSummary,
  ctxFor,
  dormantRows,
  expectedContainer,
  liveRows,
  liveTexts,
  note,
  openWorld,
  projectNotes,
  toolTally,
  userNotes,
  withDb,
  writeConfig,
  type World,
} from '../_helpers/agent-memories-world.js';
import { loadConfig } from '../../src/host/config-file.js';
import { sharingStores } from '../_helpers/sharing-stores.js';
import { sqliteImportStores } from '../../src/store/sqlite/maintenance/agent-import-stores.js';
import { writeEntry, loadAllEntries, readEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { ALL_TENANTS } from '../../src/base/util/tenant.js';
import { TEST_DETACHED, TEST_RUN } from '../_helpers/test-run.js';

const DEPLOY = 'Run the schema check before this service deploys.';
const USER_NOTE = 'Prefers short replies with the command first.';
const CONTROL = 'The shared runbook lives in the ops wiki under Deploys.';

let w: World;
beforeEach(() => {
  w = openWorld();
});
afterEach(() => {
  closeWorld(w);
  vi.unstubAllEnvs();
});

const claude = (report: ImportReport) => toolTally(report, 'claude-code');
const opts = () => ({
  configAt: loadConfig,
  tenantId: 'default',
  stores: sqliteImportStores({}),
  machine: w.machine,
  run: TEST_RUN,
});

/** About 340 characters each, so a dozen pass the content cap. */
const longNote = (n: number): string =>
  Array.from({ length: n }, (_, i) => `Paragraph ${i}: ${'the build box keeps its cache warm, '.repeat(9)}`).join(
    '\n\n',
  );

function legacyRow(root: string, content: string, file: string): MemoryEntry {
  const entry = createMemory(content, {
    tags: ['claude-code-memory'],
    source: `claude-memory:${file}`,
    tenantId: 'default',
    baseHalfLifeDays: 30,
  });
  writeEntry(root, entry);
  return entry;
}

function plainRow(root: string, content: string, origin: string): MemoryEntry {
  const entry = { ...createMemory(content, { tenantId: 'default', baseHalfLifeDays: 30 }), originProject: origin };
  writeEntry(root, entry);
  return entry;
}

interface GitRuns<T> {
  readonly result: T;
  readonly runs: number;
}

/** Domain starts git only through Machine.git, so a counting runner sees every git process the pass starts. */
async function gitRunsDuring<T>(run: (machine: Machine) => Promise<T>): Promise<GitRuns<T>> {
  let runs = 0;
  const git: GitRunner = {
    run: (args, call) => {
      runs++;
      return w.machine.git.run(args, call);
    },
  };
  const result = await run({ ...w.machine, git });
  return { result, runs };
}

describe('agent memory sync: routing and sharing', () => {
  it("the handover sets aside the global p- rows the store-less hook path wrote once the project's own store syncs them", async () => {
    const hand = join(w.dir, 'hand');
    mkdirSync(join(hand, '.git'), { recursive: true });
    note(projectNotes(w, hand), 'deploy.md', DEPLOY);
    await importAtSessionEnd(hand, undefined, opts());
    expect(liveRows(w.global)).toMatchObject([{ content: DEPLOY }]);
    expect(liveRows(w.global)[0].source).toMatch(/^agent-memory:claude-code:p-/);

    initTestStore(join(hand, '.hippo'));
    expect(claude(await importProjectMemories(join(hand, '.hippo'), opts()))).toMatchObject({
      imported: 1,
      handedOver: 1,
    });
    expect(liveRows(w.global)).toEqual([]);
    expect(dormantRows(w.global).map((d) => d.reason)).toEqual(['source-deleted']);
    expect(liveTexts(join(hand, '.hippo'))).toEqual([DEPLOY]);
  });

  it('a project Y row with the same text does not hide the note from project X in the global store', async () => {
    const SHARED = 'Every service logs in UTC with ISO timestamps.';
    initTestStore(w.global);
    plainRow(w.global, DEPLOY, 'projy');
    plainRow(w.global, SHARED, '');
    const hx = join(w.dir, 'hookx');
    mkdirSync(join(hx, '.git'), { recursive: true });
    note(projectNotes(w, hx), 'deploy.md', DEPLOY);
    note(projectNotes(w, hx), 'utc.md', SHARED);

    expect(claude(await importAtSessionEnd(hx, undefined, opts()))).toMatchObject({ imported: 1, duplicate: 1 });
    expect(liveRows(w.global)).toMatchObject([{ content: DEPLOY, originProject: resolveProjectIdentity(hx).name }]);
  });

  it('post-compact reads the session folder only and runs no git call', async () => {
    const Q = 'The session folder note says the queue drains at midnight.';
    note(
      projectNotes(w, join(w.dir, 'other')),
      'p.md',
      'A note in another project folder is read by its own sleep, not by this compaction hook.',
    );
    note(userNotes(w), 'u.md', USER_NOTE);
    codexSummary(w, '- The compaction hook must not read this Codex bullet.');
    const transcript = join(dirname(note(projectNotes(w), 'q.md', Q)), '..', 's.jsonl');
    writeFileSync(transcript, '', 'utf8');

    const compaction = await gitRunsDuring((machine) =>
      importSessionFolder(w.local, transcript, w.project, { ...opts(), machine }),
    );
    expect(compaction.runs).toBe(0);
    expect(claude(compaction.result).imported).toBe(1);
    expect(liveRows(w.local)).toMatchObject([{ content: Q, originProject: 'proj' }]);
    expect(isInitialized(w.global)).toBe(false);
    // Claude Code's folder names ask git once; this world has no Gemini index or Copilot store to ask it again.
    expect((await gitRunsDuring((machine) => importProjectMemories(w.local, { ...opts(), machine }))).runs).toBe(1);
  });

  it('a session begun above two repos keeps its folder notes user-global, one copy wherever it ends', async () => {
    const HOME_NOTE = 'A note the session filed under the folder it began in.';
    const transcript = join(dirname(note(projectNotes(w, w.dir), 'h.md', HOME_NOTE)), '..', 's.jsonl');
    const [a, b] = [join(w.dir, 'repoa'), join(w.dir, 'repob')];
    for (const repo of [a, b]) mkdirSync(join(repo, '.git'), { recursive: true });

    await importAtSessionEnd(a, transcript, opts());
    await importAtSessionEnd(b, transcript, opts());
    expect(liveRows(w.global)).toMatchObject([{ content: HOME_NOTE, originProject: '' }]);
    expect(claude(await importSessionFolder(w.local, transcript, w.project, opts())).imported).toBe(0);
    expect(liveTexts(w.local)).toEqual([]);
  });

  it('a session begun in one repo and compacted in another files its folder notes under the first, in the global store', async () => {
    const x = join(w.dir, 'repox');
    mkdirSync(join(x, '.git'), { recursive: true });
    const transcript = join(dirname(note(projectNotes(w, x), 'x.md', DEPLOY)), '..', 's.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: x })}\n`, 'utf8');

    expect(claude(await importSessionFolder(w.local, transcript, w.project, opts())).imported).toBe(1);
    expect(liveRows(w.global)).toMatchObject([{ content: DEPLOY, originProject: resolveProjectIdentity(x).name }]);
    expect(liveTexts(w.local)).toEqual([]);
  });

  it("a project store that opts out of imports keeps another repo's session notes out of the global store too", async () => {
    const x = join(w.dir, 'repox');
    mkdirSync(join(x, '.git'), { recursive: true });
    const transcript = join(dirname(note(projectNotes(w, x), 'x.md', DEPLOY)), '..', 's.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ cwd: x })}\n`, 'utf8');
    writeConfig(w.local, []);

    expect(claude(await importSessionFolder(w.local, transcript, w.project, opts())).imported).toBe(0);
    expect(isInitialized(w.global)).toBe(false);
  });

  it('repair sets aside a home note filed under a project and edited since, and the next compaction does not bring it back', async () => {
    const HOME_NOTE = 'A note the session filed under the folder it began in.';
    const notes = projectNotes(w, w.dir);
    const transcript = join(dirname(note(notes, 'h.md', HOME_NOTE)), '..', 's.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ cwd: w.dir })}\n`, 'utf8');
    initTestStore(w.global);
    const stray = {
      ...createMemory('An older wording of the home note.', { tenantId: 'default', baseHalfLifeDays: 30 }),
      originProject: 'repoa',
      source: `${containerPrefix('claude-code', containerId(notes, 'project', { platform: process.platform, files: diskAgentFiles }, 'repoa'))}h.md#abc`,
      tags: ['claude-code-memory'],
    };
    writeEntry(w.global, stray);
    withDb(w.global, (db) =>
      db
        .prepare(
          `INSERT INTO compactions (tenant_id, id, session_id, origin_project, compact_trigger, cwd, transcript_path, started_at) VALUES ('default', 'c1', 's1', 'repoa', 'auto', ?, ?, ?)`,
        )
        .run(join(w.dir, 'repoa'), transcript, new Date().toISOString()),
    );
    const repair = (dryRun: boolean) => projectNameRepair(cliApiContext(w.global, 'default'), { dryRun });

    expect((await repair(true)).copies).toEqual([stray.id]);
    expect(liveRows(w.global).map((e) => e.id)).toEqual([stray.id]);
    expect((await repair(false)).copies).toEqual([stray.id]);
    expect((await repair(false)).copies).toEqual([]);

    await importSessionFolder(w.local, transcript, join(w.dir, 'repoa'), opts());
    expect(liveRows(w.global)).toMatchObject([{ content: HOME_NOTE, originProject: '' }]);
    expect(dormantRows(w.global).map((d) => d.id)).toEqual([stray.id]);
  });

  it("a global-store sleep runs the home folder's pass and the user pass, and no other folder's", async () => {
    const HOME_NOTE = 'The home folder note says the laptop backs up at noon.';
    note(
      projectNotes(w, dirname(w.global)),
      'parent.md',
      "A note in the folder Claude keeps for the global store's parent.",
    );
    note(projectNotes(w, w.home), 'home.md', HOME_NOTE);
    note(userNotes(w), 'u.md', USER_NOTE);

    const report = await importForStore(w.global, opts());
    expect(liveTexts(w.global)).toEqual([HOME_NOTE, USER_NOTE].sort());
    expect(liveRows(w.global).map((e) => e.originProject)).toEqual(['', '']);
    expect(report.tools.flatMap((t) => t.containers.map((c) => c.scope))).toEqual(['project', 'user']);
  });

  it('the home pass takes over the old Claude import in the global store, and a second run keeps every row live', async () => {
    const home = projectNotes(w, w.home);
    note(home, 'deploy.md', DEPLOY);
    note(home, 'long.md', longNote(12));
    initTestStore(w.global);
    const same = legacyRow(w.global, DEPLOY, 'deploy.md');
    const stale = [
      legacyRow(w.global, 'An old copy of the long note.', 'long.md'),
      legacyRow(w.global, 'A second old copy.', 'long.md'),
    ];

    expect(claude(await importForStore(w.global, opts()))).toMatchObject({ adopted: 1, replaced: 1, duplicate: 0 });
    expect(readEntry(w.global, same.id)?.source).toMatch(
      new RegExp(`^agent-memory:claude-code:${expectedContainer(home, 'p')}/deploy\\.md#`),
    );
    const head = liveRows(w.global).find((e) => e.content.includes('Paragraph 0:'));
    for (const old of stale) expect(readEntry(w.global, old.id)?.supersededBy).toBe(head?.id);
    const live = liveRows(w.global)
      .map((e) => e.id)
      .sort();

    expect(claude(await importForStore(w.global, opts()))).toMatchObject({ setAside: 0, handedOver: 0, imported: 0 });
    expect(
      liveRows(w.global)
        .map((e) => e.id)
        .sort(),
    ).toEqual(live);
    expect(dormantRows(w.global)).toEqual([]);
  });

  it('the handover keeps the global parts of a long note the local pass could not read', async () => {
    const hand = join(w.dir, 'hand');
    mkdirSync(join(hand, '.git'), { recursive: true });
    note(projectNotes(w, hand), 'long.md', longNote(12));
    await importAtSessionEnd(hand, undefined, opts());
    const parts = liveRows(w.global).map((e) => e.id);
    expect(parts.length).toBeGreaterThan(1);

    note(projectNotes(w, hand), 'long.md', `${longNote(12)}\u0000`);
    initTestStore(join(hand, '.hippo'));
    expect(claude(await importProjectMemories(join(hand, '.hippo'), opts()))).toMatchObject({
      unread: 1,
      handedOver: 0,
    });
    expect(liveRows(w.global).map((e) => e.id)).toEqual(parts);
  });

  it("a user container lands in the global store with origin ''", async () => {
    const dir = userNotes(w);
    note(dir, 'u.md', USER_NOTE);

    expect(claude(await importForStore(w.local, opts())).imported).toBe(1);
    expect(liveRows(w.global)).toMatchObject([{ content: USER_NOTE, originProject: '' }]);
    expect(
      liveRows(w.global)[0].source.startsWith(`agent-memory:claude-code:${expectedContainer(dir, 'u')}/u.md#`),
    ).toBe(true);
    expect(agentRows(w.local)).toEqual([]);
  });

  it('hippo sync never copies an agent memory row, tagged or restored, into a project store', async () => {
    writeConfig(w.local, null);
    const dir = userNotes(w);
    note(dir, 'u.md', USER_NOTE);
    const gone = note(dir, 'gone.md', 'This user note is deleted, set aside, then restored by hand.');
    await importForStore(w.local, opts());
    const goneId = liveRows(w.global).find((e) => e.content.startsWith('This user note'))?.id ?? '';
    unlinkSync(gone);
    await importForStore(w.local, opts());
    await dormantRestore(ctxFor(w.global), goneId);
    plainRow(w.global, CONTROL, '');

    expect(
      await syncGlobalToLocal(...sharingStores(w.local, w.global), { embed: TEST_RUN, detached: TEST_DETACHED }),
    ).toBe(1);
    expect(agentRows(w.local)).toEqual([]);
    expect(loadAllEntries(w.local, 'default').map((e) => e.content)).toEqual([CONTROL]);
  });

  it('an imported row is never auto-shared, restored or not', async () => {
    writeConfig(w.local, null);
    const dir = projectNotes(w);
    note(dir, 'deploy.md', DEPLOY);
    const gone = note(dir, 'gone.md', 'This project note is deleted, set aside, then restored by hand.');
    await importForStore(w.local, opts());
    const goneId = liveRows(w.local).find((e) => e.content.startsWith('This project note'))?.id ?? '';
    unlinkSync(gone);
    await importForStore(w.local, opts());
    await dormantRestore(ctxFor(w.local), goneId);
    plainRow(w.local, CONTROL, 'proj');

    const stats = { secretSkipped: 0, neverAutoShareSkipped: 0 };
    const shared = await autoShare(...sharingStores(w.local), {
      embed: TEST_RUN,
      detached: TEST_DETACHED,
      tenantId: ALL_TENANTS,
      minScore: 0,
      stats,
    });
    expect(shared.map((e) => e.content)).toEqual([CONTROL]);
    expect(stats.neverAutoShareSkipped).toBe(2);
  });

  it("a moved project root leaves the old container's rows alone", async () => {
    note(projectNotes(w), 'deploy.md', DEPLOY);
    await importForStore(w.local, opts());
    const [old] = liveRows(w.local);
    const moved = join(w.dir, 'moved');
    renameSync(w.project, moved);
    const store = join(moved, '.hippo');
    const copied = note(projectNotes(w, moved), 'deploy.md', DEPLOY);

    expect(claude(await importForStore(store, opts()))).toMatchObject({ imported: 1, setAside: 0 });
    expect(liveRows(store)).toHaveLength(2);
    expect(toolTally(await importForStore(store, { ...opts(), dryRun: true }), 'claude-code')).toMatchObject({
      unchanged: 1,
    });
    expect(
      (await importForStore(store, { ...opts(), dryRun: true })).tools.find((t) => t.tool === 'claude-code')?.unlisted,
    ).toBe(1);

    unlinkSync(copied);
    expect(claude(await importForStore(store, opts())).setAside).toBe(1);
    expect(liveRows(store).map((e) => e.id)).toEqual([old.id]);
  });

  it('a git failure sets nothing aside', async () => {
    const repo = join(w.dir, 'repo');
    mkdirSync(repo);
    expect(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8', windowsHide: true }).status).toBe(0);
    const store = join(repo, 'sub', '.hippo');
    initTestStore(store);
    note(projectNotes(w, repo), 'deploy.md', DEPLOY);
    expect(claude(await importForStore(store, opts())).imported).toBe(1);

    const noTools = join(w.dir, 'no-tools');
    mkdirSync(noTools);
    vi.stubEnv('PATH', noTools);
    expect(gitLayout(processGit, join(repo, 'sub'))).toBeNull();
    expect(claude(await importForStore(store, opts()))).toMatchObject({ setAside: 0, imported: 0 });
    expect(liveTexts(store)).toEqual([DEPLOY]);
  });
});
