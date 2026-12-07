// A person's reply is their rule only with a rule or preference word; other replies stay unpinned notes.
// Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { runCapture } from '../../src/surface/capture/command.js';
import { extractFromTexts } from '../../src/surface/capture/extract.js';
import { type SessionTurn } from '../../src/surface/capture/transcript.js';
import { CAPTURED_NOTE_TAG, USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { ctxFor, memory } from '../_helpers/query-count-seeds.js';
import { contextGet } from '../../src/api/index.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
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

  const PREF = 'Use `pnpm` instead of `npm`.';
  const live = () =>
    rows()
      .filter((e) => e.supersededBy === null)
      .map((e) => [e.content, e.pinned, e.tags.includes(USER_RULE_TAG)]);

  it('a reply that repeats the opening preference stores the rule, not the plain preference', async () => {
    await capture([user(PREF), done, user(PREF)]);
    expect(live()).toEqual([['Use `pnpm` instead of `npm`', true, true]]);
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
});
