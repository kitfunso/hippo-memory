// A copy hippo shared into the global store leaves with the project memory, in every state it can be in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  autoShareToGlobal,
  forget,
  memoryInvalidate,
  promote,
  quarantineEdit,
  quarantineMerge,
  quarantineReject,
  shareToGlobal,
  supersede,
} from '../../src/api/index.js';
import { briefRefresh, incidentOpen } from '../../src/api/objects/object-kinds.js';
import { objectClose, objectCreate } from '../../src/api/objects/objects.js';
import { CAPTURED_NOTE_TAG, REFINED_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { FIXED_NOW } from '../_helpers/fixed-clock.js';
import { makeRoot } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadAllEntries, loadDormantMemories } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const OLD = 'billing deploys run on tuesday after the morning standup';
const NEW = 'billing deploys moved to thursday';

let home: string;
beforeEach(() => {
  home = makeRoot('copy-global');
  vi.stubEnv('HIPPO_HOME', home);
});
afterEach(() => void vi.unstubAllEnvs());

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

async function share(ctx: FullContext, id: string): Promise<string> {
  const outcome = await shareToGlobal(ctx, parseMemoryId(id), { force: true });
  if (outcome.kind !== 'shared') throw new Error(outcome.kind);
  return outcome.entry.id;
}

/** Moves a row to the dormant store, as a sleep with dormant memories on does. */
function fade(root: string, id: string): void {
  const move = { entry: readEntry(root, id)!, strength: 0.01, reason: 'decay' as const };
  batchWriteAndDeleteInFolder(root, [], [], { dormant: [{ ...move, dormantAt: FIXED_NOW.toISOString() }] });
}

const idsIn = (root: string) => [
  ...loadAllEntries(root, 'default').map((row) => row.id),
  ...loadDormantMemories(root, 'default').map((row) => row.id),
];

describe('a shared copy that faded in the global store', () => {
  it.each([
    ['forget', (ctx: FullContext, id: string) => forget(ctx, id)],
    ['supersede', (ctx: FullContext, id: string) => supersede(ctx, id, NEW)],
  ])('goes on %s, and the row a person wrote with the same text stays', async (_verb, take) => {
    const ctx = apiCtx(makeRoot('copy-faded'));
    const mine = add(ctx.hippoRoot, OLD, { leadIn: 'the release calendar' });
    const copyId = await share(ctx, mine.id);
    const own = add(home, OLD, { leadIn: 'the release calendar' });
    fade(home, copyId);
    fade(home, own.id);

    const done = await take(ctx, mine.id);

    expect(done).toMatchObject({ alsoRemoved: [{ id: copyId, kind: 'copy' }] });
    expect(idsIn(home)).toEqual([own.id]);
  });

  it('stays when a person promoted it, and the reply names it', async () => {
    const ctx = apiCtx(makeRoot('copy-faded-promoted'));
    const mine = add(ctx.hippoRoot, OLD);
    const { globalId } = await promote(ctx, mine.id);
    fade(home, globalId);

    const done = await forget(ctx, mine.id);

    expect(done).toMatchObject({ keptCopies: [{ id: globalId }] });
    expect(idsIn(home)).toEqual([globalId]);
  });
});

it('a copy that hippo shared stays on forget once a person promotes the memory', async () => {
  const ctx = apiCtx(makeRoot('copy-shared-then-promoted'));
  const mine = add(ctx.hippoRoot, OLD);
  const copyId = await share(ctx, mine.id);

  const { globalId } = await promote(ctx, mine.id);
  const done = await forget(ctx, mine.id);

  expect(globalId).toBe(copyId);
  expect(done).toMatchObject({ keptCopies: [{ id: copyId }] });
  expect(idsIn(home)).toEqual([copyId]);
});

it('a copy that belongs to someone else stays when a member forgets the memory, and the reply says why', async () => {
  const ctx = apiCtx(makeRoot('copy-of-someone-else'));
  const mine = add(ctx.hippoRoot, OLD, { owner: 'ana' });
  const copyId = await share(ctx, mine.id);
  writeEntry(home, { ...readEntry(home, copyId)!, owner: 'ben' });
  const ana = { ...ctx, actor: { ...ctx.actor, subject: 'api_key:k1', role: 'member' as const, owner: 'ana' } };

  const done = await forget(ana, mine.id);

  expect(done).toMatchObject({ ok: true, sharedCopyError: expect.stringContaining('was written by someone else') });
  expect(idsIn(home)).toEqual([copyId]);
});

it.each([
  ['shared', share],
  ['promoted', async (ctx: FullContext, id: string) => (await promote(ctx, id)).globalId],
] as const)('a promote gives the copy that was %s before the pin and the tags of the note', async (_how, copyOf) => {
  const ctx = apiCtx(makeRoot('copy-gains-pin'));
  const copyId = await copyOf(ctx, add(ctx.hippoRoot, OLD, { tags: ['billing'] }).id);
  const again = add(ctx.hippoRoot, OLD, { pinned: true, tags: ['release', CAPTURED_NOTE_TAG] });
  const plain = add(ctx.hippoRoot, OLD);

  expect((await promote(ctx, again.id)).globalId).toBe(copyId);
  expect((await promote(ctx, plain.id)).globalId).toBe(copyId);

  expect(idsIn(home)).toEqual([copyId]);
  expect(readEntry(home, copyId)).toMatchObject({ content: OLD, pinned: true, tags: ['billing', 'release'] });
});

it('a promote writes a copy of its own when only a merged global memory quotes the text', async () => {
  const ctx = apiCtx(makeRoot('copy-merged-then-promoted'));
  const mine = add(ctx.hippoRoot, OLD);
  const copyId = await share(ctx, mine.id);
  const content = mergedText(mergedHeader(2), [OLD, 'the kettle is blue']);
  const { originProject } = readEntry(home, copyId)!;
  add(home, content, { source: 'consolidation', parents: [copyId], originProject });
  fade(home, copyId);

  const { globalId } = await promote(ctx, mine.id);
  await forget(ctx, mine.id);

  expect(readEntry(home, globalId)).toMatchObject({ content: OLD, source: expect.stringMatching(/^promoted:/) });
});

describe('a shared copy of a memory that a decision replaced', () => {
  const decide = (ctx: FullContext, weakensMemoryId: string) =>
    objectCreate(ctx, 'decision', { decisionText: NEW, weakensMemoryId });

  it('goes with the decision, and the next sleep does not share the old text again', async () => {
    const ctx = apiCtx(makeRoot('copy-decide'));
    const mine = add(ctx.hippoRoot, OLD);
    const copyId = await share(ctx, mine.id);

    const done = await decide(ctx, mine.id);
    const again = await autoShareToGlobal(ctx, { minScore: 0, dryRun: false });

    expect(done).toMatchObject({ decisionText: NEW, alsoRemoved: [{ id: copyId, kind: 'copy' }] });
    expect(again.map((row) => row.content)).toEqual([NEW]);
    expect(readEntry(ctx.hippoRoot, mine.id)!.content).toBe(OLD);
  });

  it('goes when the decision replaces another decision', async () => {
    const ctx = apiCtx(makeRoot('copy-decide-twice'));
    const first = await objectCreate(ctx, 'decision', { decisionText: OLD, context: 'the standup is at nine' });
    const copyId = await share(ctx, first.memoryId!);

    const done = await objectCreate(ctx, 'decision', { decisionText: NEW, supersedesDecisionId: first.id });

    expect(done.alsoRemoved).toEqual([{ id: copyId, kind: 'copy' }]);
    expect(idsIn(home)).toEqual([]);
  });

  it('stays when a person promoted it, and a plain decision says nothing of copies', async () => {
    const ctx = apiCtx(makeRoot('copy-decide-promoted'));
    const mine = add(ctx.hippoRoot, OLD);
    const { globalId } = await promote(ctx, mine.id);

    const done = await decide(ctx, mine.id);
    const plain = await objectCreate(ctx, 'decision', { decisionText: 'the kettle is blue' });

    expect(done).toMatchObject({ keptCopies: [{ id: globalId }] });
    expect(Object.keys(plain)).not.toContain('alsoRemoved');
    expect(idsIn(home)).toEqual([globalId]);
  });
});

describe('a shared copy of the memory of an object', () => {
  const policy = (policyText: string, supersedesPolicyId?: number) =>
    ({ policyName: 'deploys', policyText, supersedesPolicyId }) as const;
  type Save = (ctx: FullContext, text: string, replaced?: number) => ReturnType<typeof objectCreate>;
  const KINDS: [Parameters<typeof objectCreate>[1], Save][] = [
    ['policy', (ctx, text, id) => objectCreate(ctx, 'policy', policy(text, id))],
    [
      'process',
      (ctx, step, id) =>
        objectCreate(ctx, 'process', { processName: 'deploys', steps: [step], supersedesProcessId: id }),
    ],
    [
      'skill',
      (ctx, text, id) =>
        objectCreate(ctx, 'skill', { skillName: 'deploys', instructions: text, supersedesSkillId: id }),
    ],
    [
      'project_brief',
      (ctx, summary, id) => objectCreate(ctx, 'project_brief', { repo: 'billing', summary, supersedesBriefId: id }),
    ],
    [
      'customer_note',
      (ctx, note, id) => objectCreate(ctx, 'customer_note', { customer: 'acme', note, supersedesNoteId: id }),
    ],
    ['decision', (ctx, decisionText, id) => objectCreate(ctx, 'decision', { decisionText, supersedesDecisionId: id })],
  ];

  it.each(KINDS)('%s: goes with a new version, and with a close', async (kind, save) => {
    const ctx = apiCtx(makeRoot('copy-object'));
    const first = await save(ctx, OLD);
    expect(first).not.toHaveProperty('alsoRemoved');
    const oldCopy = await share(ctx, first.memoryId!);

    const second = await save(ctx, NEW, first.id);
    expect(second).toMatchObject({ alsoRemoved: [{ id: oldCopy, kind: 'copy' }] });
    const newCopy = await share(ctx, second.memoryId!);
    const closed = await objectClose(ctx, kind, second.id);

    expect(closed).toMatchObject({ status: 'closed', alsoRemoved: [{ id: newCopy, kind: 'copy' }] });
    expect(await autoShareToGlobal(ctx, { minScore: 0, dryRun: false })).toEqual([]);
    expect(idsIn(home)).toEqual([]);
  });

  it('goes when a refresh writes the next brief', async () => {
    const ctx = apiCtx(makeRoot('copy-brief'));
    const first = await briefRefresh(ctx, 'billing');
    const copyId = await share(ctx, first.memoryId!);
    add(ctx.hippoRoot, NEW, { tags: ['path:billing'] });

    const next = await briefRefresh(ctx, 'billing');

    expect(next).toMatchObject({ version: 2, alsoRemoved: [{ id: copyId, kind: 'copy' }] });
    expect(next.summary).toContain(NEW);
    expect(idsIn(home)).toEqual([]);
  });

  it('stays when a person promoted it, and the reply names it', async () => {
    const ctx = apiCtx(makeRoot('copy-object-promoted'));
    const first = await objectCreate(ctx, 'policy', policy(OLD));
    const { globalId } = await promote(ctx, first.memoryId!);

    const second = await objectCreate(ctx, 'policy', policy(NEW, first.id));

    expect(second).toMatchObject({ version: 2, keptCopies: [{ id: globalId }] });
    expect(idsIn(home)).toEqual([globalId]);
  });

  it('stays when an incident closes, since it still happened', async () => {
    const ctx = apiCtx(makeRoot('copy-incident'));
    const incident = await incidentOpen(ctx, { incidentText: OLD });
    const copyId = await share(ctx, incident.memoryId!);

    expect(await objectClose(ctx, 'incident', incident.id)).not.toHaveProperty('alsoRemoved');
    expect(idsIn(home)).toEqual([copyId]);
  });

  it('stays when the write is refused', async () => {
    const ctx = apiCtx(makeRoot('copy-object-refused'));
    const first = await objectCreate(ctx, 'policy', policy(OLD));
    const copyId = await share(ctx, first.memoryId!);

    await expect(objectCreate(ctx, 'policy', policy('  ', first.id))).rejects.toThrow(/policyText must not be blank/);
    await expect(objectClose(ctx, 'policy', 99)).rejects.toThrow(/not found/);
    expect(idsIn(home)).toEqual([copyId]);
  });

  it('is named when it could not go, and the new version is saved all the same', async () => {
    const ctx = apiCtx(makeRoot('copy-object-fails'));
    const first = await objectCreate(ctx, 'policy', policy(OLD));
    const copyId = await share(ctx, first.memoryId!);
    vi.spyOn(ctx.reach!.globalTarget!.store.entryWrites, 'remove').mockRejectedValue(new Error('disk full'));

    const second = await objectCreate(ctx, 'policy', policy(NEW, first.id));
    expect(second).toMatchObject({ version: 2, status: 'active', sharedCopyError: `${copyId}: disk full` });
  });
});

describe('a shared copy of a memory that a person invalidated', () => {
  const invalidate = (ctx: FullContext, from: string, options = {}) =>
    memoryInvalidate(ctx, { from, to: null, type: 'migration' }, options);

  it.each([
    ['its word', () => ['standup', {}] as const],
    ['its id', (id: string) => ['', { onlyId: id }] as const],
  ])('goes when they name %s, and the copy of another memory stays', async (_by, naming) => {
    const ctx = apiCtx(makeRoot('copy-invalidate'));
    const mine = add(ctx.hippoRoot, OLD);
    const copyId = await share(ctx, mine.id);
    const stays = await share(ctx, add(ctx.hippoRoot, NEW).id);

    const [from, options] = naming(mine.id);
    const dry = await invalidate(ctx, from, { ...options, dryRun: true });
    expect(dry).not.toHaveProperty('alsoRemoved');
    expect(idsIn(home).sort()).toEqual([copyId, stays].sort());
    const done = await invalidate(ctx, from, options);

    expect(done).toMatchObject({ targets: [mine.id], alsoRemoved: [{ id: copyId, kind: 'copy' }] });
    expect(done).not.toHaveProperty('weakened');
    expect(idsIn(home)).toEqual([stays]);
  });

  it('goes on a second invalidation when an older release left it', async () => {
    const ctx = apiCtx(makeRoot('copy-invalidate-late'));
    const mine = add(ctx.hippoRoot, OLD);
    await invalidate(ctx, 'standup');
    const copyId = await share(ctx, mine.id);

    expect(await invalidate(ctx, 'standup')).toMatchObject({ alsoRemoved: [{ id: copyId, kind: 'copy' }] });
    expect(idsIn(home)).toEqual([]);
  });

  it('stays when a person promoted it or pinned the memory', async () => {
    const ctx = apiCtx(makeRoot('copy-invalidate-stays'));
    const { globalId } = await promote(ctx, add(ctx.hippoRoot, OLD).id);
    const pinned = await share(ctx, add(ctx.hippoRoot, 'the standup is at nine', { pinned: true }).id);

    expect(await invalidate(ctx, 'standup')).toMatchObject({ invalidated: 1, keptCopies: [{ id: globalId }] });
    expect(idsIn(home).sort()).toEqual([globalId, pinned].sort());
  });

  it('is named when it could not go, and the memory is invalidated all the same', async () => {
    const ctx = apiCtx(makeRoot('copy-invalidate-fails'));
    const mine = add(ctx.hippoRoot, OLD);
    const copyId = await share(ctx, mine.id);
    vi.spyOn(ctx.reach!.globalTarget!.store.entryWrites, 'remove').mockRejectedValue(new Error('disk full'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    expect(await invalidate(ctx, 'standup')).toMatchObject({ sharedCopyError: `${copyId}: disk full` });
    expect(readEntry(ctx.hippoRoot, mine.id)!.confidence).toBe('stale');
    // Each reply prints the reason itself; a stack trace beside it reads as a crash.
    expect(stderr.mock.calls.join('')).not.toContain('stack=');
    stderr.mockRestore();
  });
});

it('leaves the global store when a reviewer merges a held memory into its source', async () => {
  const ctx = apiCtx(makeRoot('copy-review-merge'));
  const mine = add(ctx.hippoRoot, OLD, { originProject: '' });
  const copyId = await share(ctx, mine.id);
  const held = add(ctx.hippoRoot, 'billing deploys want the green flag', {
    originProject: '',
    scope: quarantineScopeFor(null),
  });
  const record = { tenantId: 'default', originalScope: null, reason: 'pattern:test', actor: 'test' };
  onHandle(ctx.hippoRoot, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(held.id) }));

  const done = await quarantineMerge(ctx, held.id, mine.id, NEW);

  expect(done).toMatchObject({ into: mine.id, alsoRemoved: [{ id: copyId, kind: 'copy' }] });
  expect(idsIn(home)).toEqual([]);
});

describe('a shared copy of a memory held for review after the share', () => {
  it.each([
    ['an edit', (ctx: FullContext, id: string) => quarantineEdit(ctx, id, NEW)],
    ['a reject', (ctx: FullContext, id: string) => quarantineReject(ctx, id)],
  ])('goes on %s, and a promoted one stays and is named', async (_verb, take) => {
    const ctx = apiCtx(makeRoot('copy-held'));
    const mine = add(ctx.hippoRoot, OLD);
    const copyId = await share(ctx, mine.id);
    // Stores of 3.37.0 and before can hold both copies.
    const globalId = 'g_0123456789ab';
    writeEntry(home, { ...readEntry(home, copyId)!, id: globalId, source: 'promoted:/work/billing' });
    const memoryId = parseMemoryId(mine.id);
    const record = { tenantId: 'default', originalScope: null, reason: 'pattern:test', actor: 'test' };
    writeEntry(ctx.hippoRoot, { ...readEntry(ctx.hippoRoot, mine.id)!, scope: quarantineScopeFor(null) });
    onHandle(ctx.hippoRoot, (db) => recordQuarantine(db, { ...record, memoryId }));

    const done = await take(ctx, mine.id);

    expect(done).toMatchObject({ alsoRemoved: [{ id: copyId, kind: 'copy' }], keptCopies: [{ id: globalId }] });
    expect(idsIn(home)).toEqual([globalId]);
    expect(readEntry(ctx.hippoRoot, mine.id)!.content).toBe(OLD);
  });
});

describe('a shared copy of a merged memory', () => {
  const OTHER = 'billing deploys need a signed tag and run on tuesday';

  it.each([
    ['supersede', (ctx: FullContext, id: string) => supersede(ctx, id, NEW)],
    [
      'a decision',
      (ctx: FullContext, id: string) => objectCreate(ctx, 'decision', { decisionText: NEW, weakensMemoryId: id }),
    ],
  ])('goes when %s replaces a memory it quotes, and one that quotes others stays', async (_verb, take) => {
    const ctx = apiCtx(makeRoot('copy-merged'));
    const [mine, other] = [OLD, OTHER].map((text) => add(ctx.hippoRoot, text));
    const mergeOf = (texts: string[], parents: string[]) =>
      add(ctx.hippoRoot, mergedText(mergedHeader(texts.length), texts), { source: 'consolidation', parents });
    const quotes = await share(ctx, mergeOf([OLD, OTHER], [mine!.id, other!.id]).id);
    const stays = await share(ctx, mergeOf([OTHER], [other!.id]).id);

    const done = await take(ctx, mine!.id);

    expect(done).toMatchObject({ alsoRemoved: [{ id: quotes, kind: 'copy' }] });
    expect(idsIn(home)).toEqual([stays]);
  });

  it('goes on a replace when a model wrote it in its own words, and one that a person edited stays', async () => {
    const ctx = apiCtx(makeRoot('copy-refined'));
    const [mine, other] = [OLD, OTHER].map((text) => add(ctx.hippoRoot, text));
    const refined = (content: string, parents: string[], confidence: MemoryEntry['confidence'] = 'inferred') =>
      add(ctx.hippoRoot, content, { source: 'consolidation', tags: [REFINED_TAG], parents, confidence });
    const both = [mine!.id, other!.id];
    const paragraph = refined('Sign the tag, then deploy billing on tuesday.', both);
    const edit = refined('Billing goes out on tuesday, signed by me.', both, 'verified');
    const elsewhere = refined('Billing needs a signed tag.', [other!.id]);
    const [goes, ...stay] = [await share(ctx, paragraph.id), await share(ctx, edit.id), await share(ctx, elsewhere.id)];

    const done = await supersede(ctx, mine!.id, NEW);

    expect(done).toMatchObject({ alsoRemoved: [{ id: goes, kind: 'copy' }] });
    expect(idsIn(home).sort()).toEqual(stay.sort());
    expect(readEntry(ctx.hippoRoot, paragraph.id)?.content).toBe(paragraph.content);
  });
});
