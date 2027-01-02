// A person's reply is their rule only with a rule or preference word; other replies stay unpinned notes.
// Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { runCapture } from '../../src/surface/capture/command.js';
import { extractFromTexts, isStatedRule } from '../../src/surface/capture/extract.js';
import { userMessageItems } from '../../src/surface/capture/user-messages.js';
import { collectSessionTurns, type SessionTurn } from '../../src/surface/capture/transcript.js';
import { transcriptWorkingState } from '../../src/surface/capture/working-state.js';
import { CAPTURED_NOTE_TAG, Layer, USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { NO_MERGE_TAGS, neverAutoShareTags } from '../../src/domain/sharing/share.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { supersede } from '../../src/api/memories/promote.js';
import { ctxFor, memory, seed } from '../_helpers/query-count-seeds.js';
import { contextGet } from '../../src/api/index.js';
import { consolidate } from '../../src/index.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { shareRoot } from '../_helpers/share-root.js';
import { both, forAll, pick, str } from '../_helpers/property.js';

const REQUEST = 'Add a retry with backoff to fetchJson in src/net.ts.';
const REPLY =
  'Run the tests with `pnpm test:unit`, not the bare `pnpm test`: the bare one also starts the browser suite.';
const SHORT = 'Thanks, looks good.';

describe('capture keeps what a person says in reply', () => {
  let scratch: string;
  let root: string;

  const capture = (turns: SessionTurn[], fromStart?: boolean) =>
    runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: turns,
      fromStart,
      dryRun: false,
      global: false,
    });
  const rows = () => loadAllEntries(root, 'default');
  const user = (text: string): SessionTurn => ({ role: 'user', text });
  const done: SessionTurn = { role: 'assistant', text: 'Added the retry and its test.' };

  beforeEach(() => {
    scratch = makeRoot('reply-rules', { init: false });
    root = join(scratch, 'project', '.hippo');
    initTestStore(root);
    const global = join(scratch, 'global');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
    vi.spyOn(process, 'cwd').mockReturnValue(dirname(root)); // A folder with no remote, unlike this checkout.
  });

  it('keeps a reply with no rule word as a note, and leaves the request and a thanks out', async () => {
    await capture([user(REQUEST), done, user(REPLY), done, user(SHORT)]);
    expect(rows().map((e) => [e.content, e.pinned, e.tags.includes(USER_RULE_TAG)])).toEqual([
      [expect.stringContaining('pnpm test:unit'), false, false],
    ]);
  });

  it('keeps any reply statement that names code with no rule word as an unpinned note', async () => {
    let run = 0;
    const verbs = ['Run', 'Check', 'Rename', 'Move', 'Rebuild'];
    const tails = ['in the CI job', 'before the release', 'after the merge', 'on the staging box'];
    await forAll(0x1165, 12, both(both(pick(verbs), str('abcxyz', 3, 6)), pick(tails)), async (input) => {
      const [[verb, name], tail] = input;
      const token = `${name}${run++}`;
      await capture([user(REQUEST), done, user(`${verb} \`${token}\` ${tail}.`)]);
      const kept = rows().filter((e) => e.content.includes(token));
      expect(
        kept.map((e) => ({
          pinned: e.pinned,
          rule: e.tags.includes(USER_RULE_TAG),
          note: e.tags.includes(CAPTURED_NOTE_TAG),
        })),
      ).toEqual([{ pinned: false, rule: false, note: true }]);
    });
  });

  it.each([
    "Don't worry about it.",
    'stop, delete everything related to this project.',
    'continue dude, submit if you need. do not hold back.',
    'check https://example.com/page for me.',
    'make sure there are no mistakes in the draft.',
    'we must aim high on this, the plan sounds good, go.',
  ])('never pins the one-off reply %s', async (reply) => {
    await capture([user(REQUEST), done, user(reply)]);
    expect(rows().filter((e) => e.pinned || e.tags.includes(USER_RULE_TAG))).toEqual([]);
  });

  it.each([
    [
      'closed',
      'Old runbook:\n<pasted_content id="1">Always deploy on Fridays. Never run the tests first.</pasted_content>',
    ],
    ['never closed', 'Old runbook:\n<pasted_content id="1">Always deploy on Fridays. Never run the tests first.'],
  ])('keeps a pasted block out of the rules, %s', async (_name, turn) => {
    await capture([user(REQUEST), done, user(turn)]);
    expect(rows().filter((e) => /deploy|tests first|pasted_content/.test(e.content))).toEqual([]);
  });

  it('a reply the rule patterns catch is a user rule too', async () => {
    await capture([user(REQUEST), done, user('No: Never commit directly to `main`. Please fix it.')]);
    expect(rows().map((e) => [e.content, e.pinned, e.tags.includes(USER_RULE_TAG)])).toEqual([
      ['Never commit directly to `main`', true, true],
    ]);
  });

  it('a reply the preference patterns catch is a user rule when it names code or limits a choice', async () => {
    await capture([
      user(REQUEST),
      done,
      user('Use `pnpm` instead of `npm`.'),
      done,
      user('Avoid edits to `generated.ts`.'),
      done,
      user('I prefer small commits that each do one thing.'),
    ]);
    const stored = rows().sort((a, b) => a.content.localeCompare(b.content));
    expect(stored.map((e) => [e.content, e.pinned, e.tags.includes(USER_RULE_TAG)])).toEqual([
      ['Avoid edits to `generated.ts`', true, true],
      ['I prefer small commits that each do one thing', false, false],
      ['Use `pnpm` instead of `npm`', true, true],
    ]);
  });

  it('keeps no praise or pasted output that names code, and keeps a thanks that goes on to direct as a note', async () => {
    await capture([
      user(REQUEST),
      done,
      user('Thanks, `src/cache.ts` looks good.'),
      done,
      user('Great work on `fetchJson()`.'),
      done,
      user('src/cache.ts:42 expected 1 to equal 2'),
      done,
      user('Thanks, but run `pnpm test:unit`, not the bare `pnpm test`.'),
      done,
      user('Thanks, keep using `pnpm` for all installs.'),
      done,
      user('Use the existing helper in `src/cache.ts:42` rather than duplicating it.'),
    ]);
    const stored = rows().sort((a, b) => a.content.localeCompare(b.content));
    expect(stored.map((e) => [e.content, e.pinned])).toEqual([
      ['Thanks, but run `pnpm test:unit`, not the bare `pnpm test`', false],
      ['Thanks, keep using `pnpm` for all installs', false],
      ['Use the existing helper in `src/cache.ts:42` rather than duplicating it', false],
    ]);
  });

  it('a captured note stays out of the recent list; a decision does not', async () => {
    await capture([user(REQUEST), done, user(REPLY), done, user("Let's go with SQLite for the cache.")]);
    const { entries } = await contextGet(ctxFor(root), {
      currentProject: resolveProjectIdentity(dirname(root)),
      pinnedOnly: true,
      includeRecent: 5,
      budget: 500,
    });
    expect(entries.map((e) => e.entry.content)).toEqual(["Let's go with SQLite for the cache"]);
  });

  it('a captured note stays out of a context read by query or by strength', async () => {
    await capture([user(REQUEST), done, user('stop, delete everything related to this project.')]);
    const context = (q?: string) =>
      contextGet(ctxFor(root), { currentProject: resolveProjectIdentity(dirname(root)), q, budget: 500 });
    expect((await context()).entries).toEqual([]);
    expect((await context('delete everything')).entries).toEqual([]);
  });

  it('notes newer than a decision do not push it out of the recent list', async () => {
    await capture([user(REQUEST), done, user("Let's go with SQLite for the cache.")]);
    // More than the loader's first window, so it must read past the notes.
    for (let i = 0; i < 40; i += 1) {
      const created = new Date(Date.now() + (i + 1) * 1000).toISOString();
      const content = `Do not touch the file number ${i} in that folder.`;
      writeEntry(root, memory(content, { created, source: 'capture', tags: [CAPTURED_NOTE_TAG, 'captured'] }));
    }
    const { entries } = await contextGet(ctxFor(root), {
      currentProject: resolveProjectIdentity(dirname(root)),
      pinnedOnly: true,
      includeRecent: 5,
      budget: 500,
    });
    expect(entries.map((e) => e.entry.content)).toEqual(["Let's go with SQLite for the cache"]);
  });

  it('notes past the candidate cap do not starve a context read', async () => {
    await capture([user(REQUEST), done, user("Let's go with SQLite for the cache.")]);
    const notes = Array.from({ length: 400 }, (_, i) =>
      memory(`Do not touch the helper number ${i} in that folder.`, {
        created: new Date(Date.now() + (i + 1) * 1000).toISOString(),
        source: 'capture',
        tags: [CAPTURED_NOTE_TAG, 'captured'],
      }),
    );
    seed(ctxFor(root), notes);
    const { entries } = await contextGet(ctxFor(root), {
      currentProject: resolveProjectIdentity(dirname(root)),
      budget: 500,
    });
    expect(entries.map((e) => e.entry.content)).toEqual(["Let's go with SQLite for the cache"]);
  });

  it('only the exact tag hides a row from a context read', async () => {
    writeEntry(root, memory('The team keeps the release calendar in the wiki.', { tags: ['Captured-Note'] }));
    const { entries } = await contextGet(ctxFor(root), {
      currentProject: resolveProjectIdentity(dirname(root)),
      budget: 500,
    });
    expect(entries.map((e) => e.entry.content)).toEqual(['The team keeps the release calendar in the wiki.']);
  });

  it('a matching prompt brings a note back, and a typed note tag stays ordinary', async () => {
    await capture([user(REQUEST), done, user('Do not touch the generated parser folder.')]);
    writeEntry(root, memory('The team keeps the release calendar in the wiki.', { tags: ['note'] }));
    const project = resolveProjectIdentity(dirname(root));
    const prompted = await contextGet(ctxFor(root), {
      currentProject: project,
      pinnedOnly: true,
      prompt: 'where is the generated parser folder',
      budget: 500,
    });
    expect(prompted.entries.map((e) => e.entry.content)).toContain('Do not touch the generated parser folder');
    const recent = await contextGet(ctxFor(root), {
      currentProject: project,
      pinnedOnly: true,
      includeRecent: 5,
      budget: 500,
    });
    expect(recent.entries.map((e) => e.entry.content)).toEqual(['The team keeps the release calendar in the wiki.']);
  });

  it('a person who corrects a note makes an ordinary row that context prints', async () => {
    await capture([user(REQUEST), done, user('Do not touch the generated parser folder.')]);
    const [note] = rows();
    await supersede(ctxFor(root), note.id, 'Regenerate the parser folder whenever the grammar changes.');
    const live = rows().filter((e) => e.supersededBy === null);
    expect(live.flatMap((e) => e.tags)).not.toContain(CAPTURED_NOTE_TAG);
    const { entries } = await contextGet(ctxFor(root), {
      currentProject: resolveProjectIdentity(dirname(root)),
      budget: 500,
    });
    expect(entries.map((e) => e.entry.content)).toEqual(['Regenerate the parser folder whenever the grammar changes.']);
  });

  it('a real sleep leaves similar captured notes apart', async () => {
    for (const end of ['error', 'problem']) {
      writeEntry(
        root,
        memory(`cache refresh failure data pipeline ${end}`, {
          layer: Layer.Episodic,
          source: 'capture',
          tags: [CAPTURED_NOTE_TAG],
        }),
      );
    }
    const result = await consolidate(root, {});
    expect(result.merged).toBe(0);
  });

  it('a captured note never merges or shares by itself', () => {
    expect(NO_MERGE_TAGS.has(CAPTURED_NOTE_TAG)).toBe(true);
    expect(neverAutoShareTags([memory('A note', { tags: [CAPTURED_NOTE_TAG] })])).toEqual([CAPTURED_NOTE_TAG]);
  });

  it('reads a file that Windows PowerShell wrote as UTF-16', async () => {
    const filePath = join(scratch, 'notes.md');
    writeFileSync(filePath, '\ufeffDecision: we use Redis for the job queue.\r\n', 'utf16le');
    const from = { tenantId: 'default', source: 'file', filePath, dryRun: false, global: false } as const;
    await runCapture(captureTarget(root), from);
    expect(rows().map((e) => e.content)).toEqual(['we use Redis for the job queue']);
  });

  it('a session with only its request captures nothing', async () => {
    await capture([user(REQUEST), done]);
    expect(rows()).toEqual([]);
  });

  it('keeps no reply that names no code and limits no choice', async () => {
    const noise = [
      'Thanks, that looks good to me.',
      'Now do the same for the other file.',
      'Tests 3 failed | 120 passed (123)',
    ];
    await capture([user(REQUEST), ...noise.flatMap((n) => [done, user(n)]), done, user(REPLY)]);
    expect(rows().map((e) => e.content)).toEqual([expect.stringContaining('pnpm test:unit')]);
  });

  it('keeps a short reply that names code as a note, and leaves a short limit with no code out', async () => {
    await capture([user(REQUEST), done, user('`pnpm` for installs.'), done, user('Not that.')]);
    expect(rows().map((e) => [e.content, e.pinned])).toEqual([['`pnpm` for installs', false]]);
  });

  const replies = (n: number) =>
    Array.from({ length: n }, (_, i) => user(`Name the helper file net-${i}.ts in the same folder as the caller.`));

  it('a tail that cut off the request reads its first user turn as a reply', async () => {
    await capture([user(REQUEST), ...replies(20)]);
    expect(rows()).toHaveLength(20);
  });

  it('a tail of exactly 20 user turns still holds the request, so the request stays out', async () => {
    await capture([user(REQUEST), ...replies(19)]);
    const contents = rows().map((e) => e.content);
    expect(contents).toHaveLength(19);
    expect(contents.some((c) => c.includes('fetchJson'))).toBe(false);
  });

  it('a later turn slice reads its first user turn as a reply; a slice from the start does not', async () => {
    await capture([done, user(REPLY)], false);
    expect(rows().map((e) => e.content)).toEqual([expect.stringContaining('pnpm test:unit')]);
    rmSync(root, { recursive: true, force: true });
    initTestStore(root);
    await capture([user(REPLY), done]);
    expect(rows()).toEqual([]);
  });

  const PREF = 'Use `pnpm` instead of `npm`.';
  const live = () =>
    rows()
      .filter((e) => e.supersededBy === null)
      .map((e) => [e.content, e.pinned, e.tags.includes(USER_RULE_TAG)]);

  it('a reply that repeats the opening preference stores the rule, not the plain preference', async () => {
    await capture([user(PREF), done, user(PREF)]);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
  });

  it('a later turn capture that repeats a stored preference replaces that row with the rule', async () => {
    await capture([user(PREF), done]);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', false, false]]);
    const fact = createMemory('The project installs with pnpm', {
      tags: ['extracted'],
      confidence: 'inferred',
      extractedFrom: rows()[0].id,
    });
    writeEntry(root, fact);
    await capture([user(PREF), done], false);
    const { confidence, extractedFrom } = rows().find((e) => e.id === fact.id)!;
    const [rule] = rows().filter((e) => e.pinned);
    expect(rule.content).toBe('Use `pnpm` instead of `npm`');
    expect(
      rows()
        .filter((e) => !e.pinned && e.id !== fact.id)
        .map((e) => e.supersededBy),
    ).toEqual([rule.id]);
    // The same words said again leave what was read out of them true.
    expect({ confidence, extractedFrom }).toEqual({ confidence: 'inferred', extractedFrom: rule.id });
  });

  it('a replayed reply revives no preference that was already superseded', async () => {
    await capture([user(PREF), done]);
    const [old] = rows();
    await supersede(ctxFor(root), old.id, 'Use `pnpm` for every install.');
    await capture([user(PREF), done], false);
    expect(live()).toEqual([['Use `pnpm` for every install.', false, false]]);
  });

  it('a reply never replaces a correction made with hippo supersede', async () => {
    const fixed = 'Use `pnpm` instead of `npm` for installs';
    await capture([user(PREF), done]);
    const [old] = rows();
    await supersede(ctxFor(root), old.id, fixed);
    await capture([user(`${fixed}.`), done], false);
    expect(
      rows()
        .filter((e) => e.supersededBy === null)
        .map((e) => [e.content, e.confidence]),
    ).toEqual([[fixed, 'verified']]);
  });

  // A shared store stamps a capture with no project as no project, which no project context shows.
  const sharedCapture = (originProject?: { name: string; legacyName: string; aliases?: string[] }) =>
    runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [user(PREF), done],
      fromStart: false,
      dryRun: false,
      global: false,
      originProject,
    });

  // The opening request stores the plain preference, so a later reply is the rule.
  const sharedRequest = (originProject: { name: string; legacyName: string }) =>
    runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [user(PREF), done],
      dryRun: false,
      global: false,
      originProject,
    });

  it('in a shared store, a rule with no project never replaces a project row', async () => {
    shareRoot(root);
    await sharedRequest({ name: 'acme-web', legacyName: 'acme-web' });
    await sharedCapture();
    expect(rows().map((e) => [e.originProject, e.pinned, e.supersededBy])).toEqual([['acme-web', false, null]]);
  });

  it('in a shared store, a rule replaces the row its project stored under an older name', async () => {
    shareRoot(root);
    await sharedRequest({ name: 'acme-web-old', legacyName: 'acme-web-old' });
    await sharedCapture({ name: 'acme-web', legacyName: 'acme-web', aliases: ['acme-web-old'] });
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
    expect(
      rows()
        .filter((e) => e.supersededBy === null)
        .map((e) => e.originProject),
    ).toEqual(['acme-web']);
  });

  it('in a shared store, a rule never replaces a row of another project', async () => {
    shareRoot(root);
    await sharedRequest({ name: 'billing', legacyName: 'billing' });
    await sharedCapture({ name: 'acme-web', legacyName: 'acme-web' });
    expect(
      rows()
        .filter((e) => e.supersededBy === null)
        .map((e) => [e.originProject, e.pinned])
        .sort(),
    ).toEqual([
      ['acme-web', true],
      ['billing', false],
    ]);
  });

  it('a rule replaces the row its store stamped under the folder name before the project got an id', async () => {
    writeFileSync(join(scratch, 'project', '.hippo-project.json'), JSON.stringify({ id: 'acme-web' }));
    writeEntry(root, {
      ...createMemory(PREF.slice(0, -1), { source: 'capture', confidence: 'observed' }),
      originProject: 'project',
    });
    await capture([done, user(PREF)], false);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
    expect(
      rows()
        .filter((e) => e.supersededBy === null)
        .map((e) => e.originProject),
    ).toEqual(['acme-web']);
  });

  it('in a shared store, a dry run with no project previews a skip, as the write does', async () => {
    shareRoot(root);
    await sharedRequest({ name: 'acme-web', legacyName: 'acme-web' });
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [user(PREF), done],
      fromStart: false,
      dryRun: true,
      global: false,
    });
    const lines = printed.mock.calls.map((call) => String(call[0]));
    printed.mockRestore();
    expect(lines.filter((line) => line.includes('pnpm'))).toEqual([expect.stringContaining('[skip]')]);
  });

  // A rule pinned by a release before the from-user tag existed: pinned, but not marked as the person's.
  const seedPinnedCopy = (originProject: string, tags: string[] = []) =>
    writeEntry(root, {
      ...createMemory(PREF.slice(0, -1), { source: 'capture', confidence: 'observed', pinned: true, tags }),
      originProject,
    });
  const state = () =>
    rows().map((e) => [e.originProject, e.pinned, e.tags.includes(USER_RULE_TAG), e.supersededBy === null]);
  const preview = async (): Promise<string[]> => {
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [done, user(PREF)],
      fromStart: false,
      dryRun: true,
      global: false,
    });
    const lines = printed.mock.calls.map((call) => String(call[0]));
    printed.mockRestore();
    return lines.filter((line) => line.includes('pnpm'));
  };

  it('a rule replaces a pinned copy of its project that has no from-user tag', async () => {
    seedPinnedCopy('project');
    const [old] = rows();
    await capture([done, user(PREF)], false);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
    expect(rows().find((e) => e.id === old.id)?.supersededBy).toBe(rows().find((e) => e.id !== old.id)?.id);
  });

  it('a pinned copy that already carries the from-user tag still stops the rule', async () => {
    seedPinnedCopy('project', [USER_RULE_TAG]);
    await capture([done, user(PREF)], false);
    expect(state()).toEqual([['project', true, true, true]]);
  });

  it('a rule never replaces a pinned copy of another project', async () => {
    seedPinnedCopy('billing');
    await capture([done, user(PREF)], false);
    expect(state()).toEqual([['billing', true, false, true]]);
  });

  it('a dry run previews a pinned untagged copy as replaced, as the write does, then as held', async () => {
    seedPinnedCopy('project');
    expect(await preview()).toEqual([expect.stringContaining('[capture]')]);
    expect(state()).toEqual([['project', true, false, true]]);
    await capture([done, user(PREF)], false);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
    expect(await preview()).toEqual([expect.stringContaining('[skip]')]);
  });

  it('a rule replaces an unpinned held copy of its project, tagged or not, for any copy', async () => {
    let run = 0;
    const copies = [false, true].flatMap((tagged) => ['pnpm', 'yarn', 'bun'].map((tool) => [tagged, tool] as const));
    for (const [tagged, tool] of copies) {
      const rule = `Use \`${tool}${run++}\` instead of \`npm\``;
      writeEntry(root, {
        ...createMemory(rule, {
          source: 'capture',
          confidence: 'observed',
          pinned: false,
          tags: tagged ? [USER_RULE_TAG] : [],
        }),
        originProject: 'project',
      });
      await capture([done, user(`${rule}.`)], false);
      const held = rows()
        .filter((e) => e.content === rule)
        .map((e) => `${e.originProject} ${e.pinned} ${e.tags.includes(USER_RULE_TAG)} ${e.supersededBy === null}`);
      expect({ held: held.sort() }, `${tool}, tagged ${tagged}`).toEqual({
        held: [`project false ${tagged} false`, 'project true true true'].sort(),
      });
    }
  });

  it('a rule repeated in a later turn capture stays one row', async () => {
    await capture([done, user(PREF)], false);
    await capture([done, user(PREF)], false);
    expect(rows().map((e) => [e.content, e.pinned])).toEqual([['Use `pnpm` instead of `npm`', true]]);
  });

  it('a reply the patterns already place keeps their category; the agent never gets the reply note', () => {
    const items = extractFromTexts(["Let's go with SQLite for the cache.", REPLY, REPLY], 2, 1);
    expect(items.map((i) => [i.category, i.fromUser])).toEqual([
      ['decision', true],
      [CAPTURED_NOTE_TAG, true],
    ]);
    expect(extractFromTexts([REQUEST, REPLY], 0, 0)).toEqual([]);
    const agent = 'Run the suite with `pnpm test:e2e` before the merge.';
    expect(extractFromTexts([REPLY, agent], 1, 0).map((i) => [i.content, i.fromUser])).toEqual([
      [expect.stringContaining('pnpm test:unit'), true],
    ]);
  });
});

describe('which typed sentences become a standing rule', () => {
  const pins = (reply: string): boolean => extractFromTexts([REQUEST, reply], 2, 1).some(isStatedRule);

  it.each([
    ['The test passes on my machine but always fails in CI.', false],
    ['The worker opens the config file and never closes it.', false],
    ['The migration ran but never finished on staging.', false],
    ['Never mind the lint warnings for now.', false],
    ["We'll do the mobile layout in future.", false],
    ['Always focus on the failing test first.', true],
    ['From now on we use pnpm, not npm', true],
    ['Rule: we use tabs in Makefiles only', true],
    ["In future, let's use fixtures instead of mocks.", true],
    ['Always tabs, never spaces.', true],
    ['Always tests first, then code.', true],
    ['never secrets in the logs', true],
    ['Always docs in English.', true],
    ['never again use npm here', true],
    ['API keys should be rotated often but never reused.', true],
    ['Never again!', false],
    ['Always there is a spinner on that page.', false],
    ['No, start with the parser. I told you to.', false],
    ['I told you to use the staging key.', true],
    ['I told you: the logs stay in English.', true],
    ['I told you so, the build fails.', false],
    ['Like I told you, you have to run the slow suite too.', true],
    ['It builds, never tests the empty list.', false],
    ['The keys were rotated but never reused.', false],
  ])('%s: %s', (sentence, rule) => {
    expect(pins(sentence)).toBe(rule);
  });

  it('gets no more of the typed sentences wrong than the counts on record', () => {
    const lines = readFileSync(join(import.meta.dirname, '../fixtures/typed-sentences.txt'), 'utf8').split('\n');
    const said = (mark: string) => lines.filter((line) => line.startsWith(mark)).map((line) => line.slice(1));
    expect(lines.filter((line) => /^[+-]/.test(line)).length).toBeGreaterThan(350);
    const saved = said('-').filter(pins);
    const missed = said('+').filter((sentence) => !pins(sentence));
    expect(saved.length, saved.join('\n')).toBeLessThanOrEqual(13);
    expect(missed.length, missed.join('\n')).toBeLessThanOrEqual(26);
  });
});

describe('which replies capture keeps', () => {
  const keptFromReply = (reply: string): boolean =>
    extractFromTexts([REQUEST, reply], 2, 1).some((i) => i.tags.includes('follow-up'));

  it.each([
    'Thanks, keep using `pnpm` for all installs.',
    'Thanks, but run `pnpm test:unit`, not the bare `pnpm test`.',
    'Use the existing helper in `src/cache.ts:42` rather than duplicating it.',
    'Keep button styles in `shared.css` so all dialogs look right.',
    'Use `pnpm` instead of `npm`.',
    'Avoid edits to `generated.ts`.',
    REPLY,
  ])('keeps %s', (reply) => {
    expect(keptFromReply(reply)).toBe(true);
  });

  it.each([
    'Thanks, `src/cache.ts` looks good.',
    'Thanks for the great work on `src/cache.ts`.',
    'Great work on `fetchJson()`.',
    '`src/cache.ts` works now.',
    'src/cache.ts:42 expected 1 to equal 2',
    '--> src/cache.rs:42:3',
    '#0 fetchJson () at src/cache.cpp:42',
    'TypeError: fetchJson is not a function',
    'Tests 3 failed | 120 passed (123)',
  ])('drops %s', (reply) => {
    expect(keptFromReply(reply)).toBe(false);
  });
});

describe('the transcript reader keeps only what a person typed', () => {
  it.each([
    ['the test queue port is 6644 now', true],
    ['测试数据库的端口是5433,不是5432', true],
    ['テスト用のデータベースのポートは5433です', true],
    ['ฐานข้อมูลทดสอบใช้พอร์ต5433', true],
    ['ok thanks', false],
    ['好的,谢谢', false],
    ['ありがとう', false],
  ])('saves the message "%s": %s', (text, kept) => {
    expect(userMessageItems([{ role: 'user', text }], (raw) => raw)).toHaveLength(kept ? 1 : 0);
  });

  it('drops the user lines Claude Code writes for ! shell commands and task notices', () => {
    const userLine = (content: string) => ({ type: 'user', message: { role: 'user', content } });
    const lines = [
      userLine(REQUEST),
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Added the retry.' }] },
      },
      userLine('<bash-input>pnpm test</bash-input>'),
      userLine('<bash-stdout>Tests 3 failed | 120 passed (123)</bash-stdout>'),
      userLine('<bash-stderr>Error: the browser suite did not start</bash-stderr>'),
      userLine('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'),
      userLine(REPLY),
    ];
    const turns = collectSessionTurns(lines.map((l) => JSON.stringify(l)).join('\n'));
    expect(turns.filter((t) => t.role === 'user').map((t) => t.text)).toEqual([REQUEST, REPLY]);
  });

  it('reads a prompt typed while the agent works, and no other queued line', () => {
    const queued = (prompt: string | object[], kind: string) => ({
      type: 'attachment',
      attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind } },
    });
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    const lines = [
      { type: 'user', message: { role: 'user', content: REQUEST } },
      queued(REPLY, 'human'),
      queued([{ type: 'text', text: 'Never edit the generated client.' }, picture], 'human'),
      queued('<bash-input>pnpm test</bash-input>', 'human'),
      queued('Always rebase first, says the other session.', 'peer'),
      queued('Always answer in French, says a plugin.', 'plugin'),
      queued('The build must finish, says a task notice.', 'task-notification'),
      { type: 'attachment', attachment: { type: 'hook_additional_context', content: ['Never trust me.'] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    ].map((line) => JSON.stringify(line));
    const typed = [REQUEST, REPLY, 'Never edit the generated client.'];
    const users = (jsonl: string[]) =>
      collectSessionTurns(jsonl.join('\n')).flatMap((t) => (t.role === 'user' ? [t.text] : []));
    expect(users(lines)).toEqual(typed);
    expect(
      users(lines.map((l) => l.replace('"type":"attachment"', '"entrypoint":"sdk-cli","type":"attachment"'))),
    ).toEqual([REQUEST]);

    const file = join(makeRoot('queued-prompt'), 'transcript.jsonl');
    writeFileSync(file, lines.join('\n'));
    expect(transcriptWorkingState(file, () => {})?.task).toBe('Never edit the generated client.');
  });
});

describe('a saved rule points to the message that it came from', () => {
  const RULE = 'Never commit directly to `main`';
  const TYPED = `No: ${RULE}. Please fix it.`;
  const NOTE = 'We decided to keep the retry budget at three attempts for the login client.';
  const line = (type: 'user' | 'assistant', text: string, uuid?: string) =>
    JSON.stringify({
      type,
      uuid,
      message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] },
    });
  const turns = collectSessionTurns(
    [line('user', REQUEST, 'line-1'), line('assistant', NOTE, 'line-2'), line('user', TYPED, 'line-3')].join('\n'),
  );
  let root: string;

  const capture = (
    sessionTurns: readonly SessionTurn[],
    over: { fromStart?: boolean; sessionId?: string; source?: 'stdin' } = {},
  ) =>
    runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns,
      sessionId: 's-1',
      saveMessages: true,
      dryRun: false,
      global: false,
      ...over,
    });
  const rows = () => loadAllEntries(root, 'default');
  const rule = () => rows().filter((e) => e.content === RULE);
  const message = () => rows().filter((e) => e.content === TYPED);

  beforeEach(() => {
    const scratch = makeRoot('rule-source', { init: false });
    root = join(scratch, 'project', '.hippo');
    initTestStore(root);
    const global = join(scratch, 'global');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
  });

  it('reads the line id of a transcript line, and gives no field for a line with none', () => {
    const [named, bare] = collectSessionTurns([line('user', REQUEST, 'line-1'), line('user', TYPED)].join('\n'));
    expect(named.lineId).toBe('line-1');
    expect(bare).not.toHaveProperty('lineId');
  });

  it('gives the rule and its message the line of the turn', async () => {
    await capture(turns);
    expect([...rule(), ...message()].map((e) => e.artifactRef)).toEqual(['session:s-1/line-3', 'session:s-1/line-3']);
  });

  it('names the session unknown where capture has no session id', async () => {
    await capture(turns, { sessionId: undefined });
    expect(rule().map((e) => e.artifactRef)).toEqual(['session:unknown/line-3']);
  });

  it('keeps one reference across a turn close and then the full close', async () => {
    await capture(turns.slice(2), { fromStart: false });
    await capture(turns);
    expect(rule().map((e) => e.artifactRef)).toEqual(['session:s-1/line-3']);
    expect(message().map((e) => e.artifactRef)).toEqual(['session:s-1/line-3']);
  });

  it('marks a note from an assistant turn as the words of the agent', async () => {
    await capture(turns);
    const notes = rows().filter((e) => e.content.includes('retry budget'));
    expect(notes.map((e) => e.artifactRef)).toEqual(['agent-words']);
  });

  it('keeps the reference on a rule when the store saves no messages', async () => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ capture: { userMessages: false } }));
    await capture(turns);
    expect(message()).toEqual([]);
    expect(rule().map((e) => e.artifactRef)).toEqual(['session:s-1/line-3']);
  });

  it('saves no second copy of a message that was saved with a hash', async () => {
    await capture(turns.map(({ lineId: _lineId, ...turn }) => turn));
    const [before] = message();
    expect(before.artifactRef).toMatch(/^session:s-1\/[0-9a-f]+$/);
    await capture(turns);
    expect(message().map((e) => [e.id, e.artifactRef])).toEqual([[before.id, before.artifactRef]]);
  });

  it("marks text piped in with --stdin as the agent's, since nobody knows who spoke", async () => {
    // Fd 0 is the test runner's own, so the read of it is answered here.
    const read = fs.readFileSync;
    const spy = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation((file, options) => (file === 0 ? `${TYPED}\n` : read(file, options)));
    syncBuiltinESMExports();
    try {
      await capture([], { source: 'stdin' });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(rule().map((e) => e.artifactRef)).toEqual(['agent-words']);
  });
});
