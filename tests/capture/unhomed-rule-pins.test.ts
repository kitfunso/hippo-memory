// Older releases pinned a stated rule with no project. Such a rule prints only outside a project, stays stored,
// and `hippo audit repair --pins` takes its pin off.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { memoryPin } from '../../src/api/memories/pin.js';
import { USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const COUNT = 20;
const TAGS = ['rule', 'captured', USER_RULE_TAG];
// The kinds of row on disk: a tagged rule, one pinned before the tag existed, and a copy sleep shared.
const ROW_KINDS = [
  { source: 'capture', tags: TAGS },
  { source: 'capture', tags: ['rule', 'captured'] },
  { source: 'shared:home:2026-01-01T00:00:00.000Z', tags: TAGS },
];
const HAND_PIN = 'Run the quokka check by hand before a release.';
const rule = (i: number): string => `Always run the zorble-${String(i).padStart(2, '0')} check before you ship`;

let store: string;
let home: string;
let project: string;
let loose: string;

beforeEach(() => {
  // A HIPPO_HOME with another name than `.hippo`.
  store = makeRoot('unhomed-pins');
  const base = makeRoot('unhomed-pins-folders', { init: false });
  home = join(base, 'home');
  project = join(base, 'newproj');
  loose = join(base, 'loose');
  for (const dir of [home, join(project, '.git'), loose]) mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= COUNT; i++) {
    const row = createMemory(rule(i), { ...ROW_KINDS[i % ROW_KINDS.length], confidence: 'observed', pinned: true });
    writeEntry(store, { ...row, originProject: '' });
  }
});

const hippo = (cwd: string, ...args: string[]): Promise<string> =>
  runCliOut(args, { cwd, env: { ...process.env, HOME: home, HIPPO_HOME: store } });

const printed = (text: string): number => new Set(text.match(/zorble-\d\d/g)).size;

const hookRead = (cwd: string): Promise<string> =>
  hippo(cwd, 'context', '--pinned-only', '--format', 'additional-context');

const oldRows = () => loadAllEntries(store, 'default').filter((row) => row.content.includes('zorble'));

describe('a rule an old release pinned with no project', () => {
  it('stays out of a new project at the prompt hook', async () => {
    expect(printed(await hookRead(project))).toBe(0);
  });

  it.each([
    ['a loose folder', () => loose],
    ['the home folder', () => home],
  ])('still prints at the prompt hook in %s', async (_where, cwd) => {
    expect(printed(await hookRead(cwd()))).toBe(COUNT);
  });

  it.each([
    ['context --auto', ['context', '--auto']],
    ['a context query', ['context', 'zorble check before you ship']],
  ])('stays out of %s in a project', async (_read, args) => {
    expect(printed(await hippo(project, ...args))).toBe(0);
  });

  it('leaves a hand pin printing in the project', async () => {
    await hippo(project, 'remember', HAND_PIN, '--global', '--pin');

    const text = await hookRead(project);

    expect(text).toContain(HAND_PIN);
    expect(printed(text)).toBe(0);
  });

  it('prints in a project once the person runs hippo promote on it', async () => {
    await hippo(project, 'init', '--no-hooks', '--no-schedule', '--no-learn');
    await hippo(project, 'sync');
    const synced = loadAllEntries(join(project, '.hippo'), 'default');

    // One rule tagged as the person's, and one pinned before that tag existed.
    for (const text of [rule(3), rule(1)]) {
      await hippo(project, 'promote', synced.find((row) => row.content === text)?.id ?? '');
    }

    expect(printed(await hookRead(project))).toBe(2);
  });

  it('is listed by the repair, which takes the pin off only with --apply and keeps every note', async () => {
    await hippo(project, 'remember', HAND_PIN, '--global', '--pin');

    const preview = await hippo(project, 'audit', 'repair', '--global', '--pins');

    expect(printed(preview)).toBe(COUNT);
    expect(preview).not.toContain('quokka');
    expect(preview).toContain('--apply');
    expect(oldRows().filter((row) => row.pinned)).toHaveLength(COUNT);

    const applied = await hippo(project, 'audit', 'repair', '--global', '--pins', '--apply');

    expect(applied).toContain(`Unpinned ${COUNT} `);
    expect(oldRows().filter((row) => row.pinned)).toHaveLength(0);
    expect(oldRows()).toHaveLength(COUNT);
    expect(loadAllEntries(store, 'default').find((row) => row.content === HAND_PIN)?.pinned).toBe(true);
    expect(printed(await hookRead(project))).toBe(0);
    expect(printed(await hippo(project, 'context', '--auto'))).toBe(0);
  });

  it('stays out of a project after the dashboard takes the pin off one from before the tag', async () => {
    const untagged = oldRows().find((row) => row.content === rule(1));

    await memoryPin(apiCtx(store), untagged?.id ?? '', false);

    expect(printed(await hippo(project, 'context', '--auto'))).toBe(0);
  });

  it('is not merged by sleep into a row that prints in a project, once unpinned', async () => {
    await hippo(project, 'audit', 'repair', '--global', '--pins', '--apply');

    await hippo(home, 'sleep', '--global', '--no-learn');

    expect(oldRows()).toHaveLength(COUNT);
    expect(printed(await hippo(project, 'context', '--auto'))).toBe(0);
    expect(printed(await hippo(project, 'context', 'zorble check before you ship'))).toBe(0);
  });

  it('is counted by doctor with the command that lists it, until the repair', async () => {
    const before = await hippo(project, 'doctor');

    expect(before).toContain(`${COUNT} pinned rules`);
    expect(before).toContain('hippo audit repair --global --pins');

    await hippo(project, 'audit', 'repair', '--global', '--pins', '--apply');

    expect(await hippo(project, 'doctor')).not.toContain('--pins');
  });

  it('is saved again for a project that synced the old copy, when the person says it there', async () => {
    await hippo(project, 'init', '--no-hooks', '--no-schedule', '--no-learn');
    await hippo(project, 'sync');
    const transcript = join(loose, 't.jsonl');
    const message = { role: 'user', content: `${rule(1)}.` };
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', sessionId: 's-new', cwd: project, message })}\n`);

    await hippo(project, 'capture', '--transcript', transcript);

    const homed = loadAllEntries(join(project, '.hippo'), 'default').filter((row) => row.originProject !== '');
    expect(homed.map((row) => [row.originProject, row.pinned])).toEqual([[basename(project), true]]);
    expect(printed(await hookRead(project))).toBe(1);
  });
});
