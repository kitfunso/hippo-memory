// A summary quotes its facts: forgetting one removes every generated summary above it.
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { conflictResolve } from '../../src/api/memories/conflicts.js';
import { forget, reject } from '../../src/api/memories/forget.js';
import { dormantForget } from '../../src/api/sleep/dormant.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { runConsolidation } from '../../src/domain/consolidate/sleep.js';
import { loadConfig } from '../../src/host/config-file.js';
import { copyFailure } from '../../src/surface/render/also-removed.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { makeChild, makeSummary } from '../_helpers/dag-rebuild.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { listMemoryConflicts, replaceDetectedConflicts } from '../_helpers/root-forms-parts/conflicts.js';
import { batchWriteAndDeleteInFolder, loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { supersedeNow } from '../_helpers/supersede-now.js';

pinClock();

type Ctx = ReturnType<typeof apiCtx>;

let root: string;
beforeEach(() => {
  root = makeRoot('forgotten-facts');
});

const FACTS = ['the vault code is 4471', 'the vault is on floor two', 'the vault opens at nine'];

/** A profile over a summary over three facts, as sleep leaves them; every text names the vault. */
function seed(owner: string | null = null) {
  const profile = { ...makeSummary('profile: the vault code is 4471'), dagLevel: 3 };
  const summary = { ...makeSummary('summary: the vault code is 4471'), dagParentId: profile.id };
  const facts: MemoryEntry[] = FACTS.map((text) => ({ ...makeChild(summary.id, text), owner }));
  for (const row of [profile, summary, ...facts]) writeEntry(root, row);
  return { profile, summary, facts };
}

const vaultRows = () => loadAllEntries(root, 'default').filter((e) => e.content.includes('vault'));

/** One sleep whose model echoes its prompt, so a rebuilt text quotes exactly what it was shown. */
const sleep = () =>
  runConsolidation(sqliteStore(root), {
    strength: PRODUCTION_STRENGTH,
    now: FIXED_NOW,
    config: loadConfig(root),
    tenantId: 'default',
    llm: { send: async ({ prompt }) => ({ ok: true, text: prompt }) },
  });

/** Each way a person forgets the fact `gone`; `copy` is the same text on a second row. */
const PATHS: ReadonlyArray<readonly [string, (ctx: Ctx, gone: MemoryEntry) => Promise<void>]> = [
  ['forget', async (ctx, gone) => void (await forget(ctx, gone.id))],
  ['reject by id', async (ctx, gone) => void (await reject(ctx, { memoryId: parseMemoryId(gone.id), reason: 'x' }))],
  ['reject by value', async (ctx, gone) => void (await reject(ctx, { value: gone.content, reason: 'x' }))],
  [
    'reject of a copy',
    async (ctx, gone) => {
      const copy = { ...makeChild('', gone.content), dagParentId: null };
      writeEntry(root, copy);
      await reject(ctx, { memoryId: parseMemoryId(copy.id), reason: 'x' });
    },
  ],
  ['conflict forget', (ctx, gone) => resolveAgainst(ctx, gone, { forget: true })],
  ['conflict reject', (ctx, gone) => resolveAgainst(ctx, gone, { rejectLoser: true })],
  [
    'dormant forget',
    async (ctx, gone) => {
      fade(gone);
      await dormantForget(ctx, gone.id);
    },
  ],
  [
    'reject of a faded fact',
    async (ctx, gone) => {
      fade(gone);
      await reject(ctx, { value: gone.content, reason: 'x' });
    },
  ],
];

const STAYS_OUT =
  '  Hippo will not save these words again as a note from what was said so far. ' +
  'Did you say a new version in this chat? Save it with `hippo remember`.\n';

async function resolveAgainst(ctx: Ctx, loser: MemoryEntry, choice: { forget?: true; rejectLoser?: true }) {
  const winner = { ...makeChild('', 'the safe code is 9020'), dagParentId: null };
  writeEntry(root, winner);
  replaceDetectedConflicts(root, [{ memoryAId: loser.id, memoryBId: winner.id, reason: 'codes', score: 0.9 }]);
  const [conflict] = await listMemoryConflicts(root);
  await conflictResolve(ctx, conflict!.id, { keepId: winner.id, ...choice });
}

/** Moves a fact to the dormant store, as a sleep with dormant memories on does. */
function fade(entry: MemoryEntry): void {
  const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: FIXED_NOW.toISOString() };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [move] });
}

describe('forgetting a fact under a summary', () => {
  it.each(PATHS)('%s removes the summary and the profile above it, and frees the other facts', async (_n, take) => {
    const { facts } = seed();

    await take(apiCtx(root), facts[0]!);

    expect(loadAllEntries(root, 'default').filter((e) => e.dagLevel >= 2)).toEqual([]);
    expect(
      vaultRows()
        .map((e) => e.content)
        .sort(),
    ).toEqual(FACTS.slice(1).sort());
    expect(vaultRows().map((e) => e.dagParentId)).toEqual([null, null]);
  });

  it('builds a clean summary of the facts left at the next sleep with a model', async () => {
    const { facts } = seed();
    for (const fact of [...facts, ...['has a steel door', 'is checked weekly'].map((t) => makeChild('', t))]) {
      writeEntry(root, { ...fact, tags: ['extracted', 'topic:vault'], dagParentId: fact.dagParentId || null });
    }

    await forget(apiCtx(root), facts[0]!.id);
    await sleep();

    const [built] = loadAllEntries(root, 'default').filter((e) => e.dagLevel === 2);
    expect(built!.content).toContain('floor two');
    expect(built!.content).not.toContain('4471');
  });

  it.each(['sqlite', 'port-only'])('removes them with no model on a %s store', async (kind) => {
    const { facts } = seed();
    const ctx = kind === 'sqlite' ? apiCtx(root) : { ...apiCtx(root), store: portOnlyStore(root, ['dagReads']) };

    await forget(ctx, facts[0]!.id);

    expect(loadAllEntries(root, 'default').filter((e) => e.dagLevel >= 2)).toEqual([]);
  });

  it('removes a summary that records no writer when a member forgets their own fact', async () => {
    const { summary, facts } = seed('ada');
    const member = apiCtx(root, 'default', { subject: 'api_key:ada', role: 'member', owner: 'ada' });

    await forget(member, facts[0]!.id);

    expect(readEntry(root, summary.id)).toBeNull();
  });

  it.each([
    ['pinned', { pinned: true }],
    ['edited by a person', { confidence: 'verified' as const }],
  ])('keeps a summary that is %s', async (_n, mine) => {
    const { summary, profile, facts } = seed();
    writeEntry(root, { ...summary, ...mine });

    await forget(apiCtx(root), facts[0]!.id);

    expect(readEntry(root, summary.id)).not.toBeNull();
    expect(readEntry(root, profile.id)).toBeNull();
  });

  it('leaves both facts gone, with no error, when two are forgotten at once', async () => {
    const { facts } = seed();

    await Promise.all(facts.slice(0, 2).map((fact) => forget(apiCtx(root), fact.id)));

    expect(vaultRows().map((e) => [e.content, e.dagParentId])).toEqual([[FACTS[2], null]]);
  });

  it('leaves both facts gone when two CLI processes forget them at once', async () => {
    const made = makeStore('forgotten-cli');
    root = made.root;
    const { facts } = seed();
    const env = { ...process.env, HIPPO_HOME: join(made.base, 'global') };

    const runs = await Promise.all(
      facts.slice(0, 2).map((fact) => hippoRunAsync(['forget', fact.id], { cwd: made.base, env })),
    );

    expect(runs.map((run) => [run.status, run.stderr])).toEqual([
      [0, ''],
      [0, ''],
    ]);
    expect(vaultRows().map((e) => e.content)).toEqual([FACTS[2]]);
  });

  it('names on the command line each row that went, and says what unreject does not do', () => {
    const made = makeStore('forgotten-says');
    const env = { ...process.env, HIPPO_HOME: join(made.base, 'global') };
    const run = (...args: string[]) => {
      const { status, stdout, stderr } = hippoRun(args, { cwd: made.base, env });
      expect([status, stderr]).toEqual([0, '']);
      return stdout;
    };
    const lost = 'does not bring back a removed memory, its pin, its tags or its owner.';
    const [first, second] = ['the kettle is blue', 'the tram stops at noon'].map((text) => {
      const source = { ...makeChild('', text), dagParentId: null };
      const fact: MemoryEntry = {
        ...makeChild('', `fact: ${text}`),
        dagParentId: null,
        confidence: 'inferred',
        extractedFrom: source.id,
        pinned: true,
      };
      for (const row of [source, fact]) writeEntry(made.root, row);
      return { source, fact };
    });
    const [kept, gone] = [first, second].map((made) => /\bg_\w+/.exec(run('promote', made!.source.id))![0]);

    expect(run('forget', first!.source.id)).toBe(
      `Forgot ${first!.source.id}\n  Also removed fact ${first!.fact.id} (pinned)\n` +
        `  A copy that you promoted stays in the global store: ${kept}. ` +
        `To remove it too, run \`hippo forget ${kept}\` in \`${realpathSync(env.HIPPO_HOME)}\`.\n` +
        STAYS_OUT,
    );
    expect(hippoRun(['forget', kept], { cwd: env.HIPPO_HOME, env }).stdout).toBe(`Forgot ${kept}\n`);
    const rejected = run('reject', second!.source.id, '--reason', 'x');
    expect(rejected).toContain(`  unreject ${lost}\n  Also removed shared copy in the global store ${gone}\n`);
    expect(rejected.split(second!.fact.id)).toHaveLength(2);
    const digest = /\[(\w+)\.\.\.\]/.exec(rejected)![1]!;
    expect(run('unreject', digest)).toContain(`  The text can be saved again. This ${lost}\n`);
  });

  it('tells on the command line what a removal takes, before and after', () => {
    const made = makeStore('removal-says');
    root = made.root;
    const env = { ...process.env, HIPPO_HOME: join(made.base, 'global') };
    const run = (...args: string[]) => {
      const { status, stdout, stderr } = hippoRun(args, { cwd: made.base, env });
      expect([status, stderr]).toEqual([0, '']);
      return stdout;
    };
    const rowWith = (text: string, fields: Partial<MemoryEntry> = {}) => {
      const row: MemoryEntry = { ...makeChild('', text), dagParentId: null, ...fields };
      writeEntry(root, row);
      return row;
    };
    const merge = (source: MemoryEntry, fields: Partial<MemoryEntry> = {}) =>
      rowWith(`billing: ${source.content}`, { source: 'consolidation', parents: [source.id], ...fields });

    const note = rowWith('the kettle is blue', { kind: 'raw' });
    const edit = rowWith('my own words', { source: 'consolidation', confidence: 'verified' });
    const merged = merge(note, { supersededBy: edit.id });
    const copy = /\bg_\w+/.exec(run('promote', note.id))![0];
    expect(run('forget', note.id, '--archive', '--reason', 'x', '--dry-run')).toContain(
      `Would archive ${note.id} and what hippo made from it (dry run, nothing changed): `,
    );
    expect(run('forget', note.id, '--archive', '--reason', 'x')).toBe(
      `Archived ${note.id}\n  Also removed merged memory ${merged.id} (edited by a person)\n` +
        `  A merged memory that a person edited stays: ${edit.id}. To remove it too, run \`hippo forget ${edit.id}\`.\n` +
        `  A copy that you promoted stays in the global store: ${copy}. ` +
        `To remove it too, run \`hippo forget ${copy} --archive --reason "<why>"\` in \`${realpathSync(env.HIPPO_HOME)}\`.\n` +
        STAYS_OUT,
    );

    const shared = rowWith('the tram stops at noon');
    expect(run('share', shared.id, '--force')).toContain(
      '  If you forget, supersede or invalidate this memory, the copy goes too. To keep a copy, use hippo promote.\n',
    );

    const old = rowWith('the ferry leaves at six');
    const oldCopy = /\bg_\w+/.exec(run('share', old.id, '--force'))![0];
    const replaced = run('supersede', old.id, 'the ferry leaves at seven');
    expect(replaced).toMatch(
      new RegExp(
        `^Superseded ${old.id} → (mem_\\w+)\n  Also removed shared copy in the global store ${oldCopy}\n` +
          `  Other projects do not see the new text yet. To share it, run \`hippo share \\1\`.\n$`,
      ),
    );
    expect(copyFailure({ sharedCopyError: 'g_1: locked' }, '`/data/hippo`', 'replaced')).toBe(
      'The memory is replaced, but a copy of its old text may still be in the global store (g_1: locked). ' +
        'Run `hippo forget <copy-id>` in `/data/hippo`.',
    );

    const dropped = rowWith('the harbour crane is hired');
    const droppedCopy = /\bg_\w+/.exec(run('share', dropped.id, '--force'))![0];
    expect(run('invalidate', 'harbour')).toBe(
      `Invalidated 1 memories referencing "harbour".\n   ${dropped.id}\n` +
        `  Also removed shared copy in the global store ${droppedCopy}\n`,
    );

    const asleep = rowWith('the lift is slow');
    const first = merge(asleep);
    fade(asleep);
    expect(run('dormant', 'forget', asleep.id)).toContain(`  Also removed merged memory ${first.id}`);

    const [left, whole] = [rowWith('the bus is late'), rowWith('the bus is red')];
    const both = merge(left, { parents: [left.id, whole.id] });
    expect(run('forget', both.id)).toContain('  Its 2 source memories stay, so sleep can merge them again.\n');

    const [loser, winner] = [rowWith('the safe code is 1'), rowWith('the safe code is 2')];
    const second = merge(loser);
    replaceDetectedConflicts(root, [{ memoryAId: loser.id, memoryBId: winner.id, reason: 'codes', score: 0.9 }]);
    expect(run('resolve', '1', '--keep', winner.id, '--forget')).toContain(`  Also removed merged memory ${second.id}`);

    const folder = join(made.base, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a.md'), 'the vault is on floor two');
    run('import', '--vault', folder, '--name', 'work');
    const [imported] = loadAllEntries(root, 'default').filter((row) => row.kind === 'raw');
    const fact = rowWith('floor two', { extractedFrom: imported!.id, pinned: true });
    renameSync(join(folder, 'a.md'), join(folder, 'b.md'));
    expect(run('import', '--vault', folder, '--name', 'work')).toContain(
      `  Memories that stayed:  ${fact.id} (pinned, or edited by a person)\n`,
    );
  });

  it('reads no dormant snapshot when only a leaf fades', () => {
    const { facts } = seed();

    const { statements } = recordStatements(() => fade(facts[0]!));

    expect(statements.filter((sql) => sql.includes('INSERT INTO dormant_memories'))).not.toEqual([]);
    expect(statements.filter((sql) => sql.includes('UPDATE dormant_memories'))).toEqual([]);
  });

  it.each([
    ['fades', (summary: MemoryEntry) => fade(summary)],
    ['is deleted', (summary: MemoryEntry) => void batchWriteAndDeleteInFolder(root, [], [summary.id])],
  ])('frees its dormant facts when a summary %s', async (_n, drop) => {
    const { summary, facts } = seed();
    fade(facts[0]!);

    drop(summary);

    const opts = { id: facts[0]!.id, limit: 1 };
    const [asleep] = await sqliteStore(root).dormant!.list('default', null, opts);
    expect(readEntry(root, summary.id)).toBeNull();
    expect(asleep!.dagParentId).toBeUndefined();
  });

  it('keeps the text of a summary whose facts were superseded, not forgotten', async () => {
    const { summary, facts } = seed();

    for (const [n, fact] of facts.entries()) await supersedeNow(apiCtx(root), fact.id, `newer note ${n}`);
    await sleep();

    expect(readEntry(root, summary.id)?.content).toBe(summary.content);
  });
});
