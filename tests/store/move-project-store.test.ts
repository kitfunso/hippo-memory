// docs/moving-a-project.md: a moved `.hippo/` is the same memory under another user, path and folder name.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateMemoryOptions } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { initTestStore } from '../_helpers/store-template.js';

const REMOTE = 'https://github.com/acme/api.git';
const RULE = 'Never deploy on a friday';
const NOTES: (Partial<CreateMemoryOptions> & { text: string; created: string })[] = [
  { text: RULE, pinned: true, tags: ['rule'], source: 'owner', created: '2026-01-05T09:00:00.000Z' },
  { text: 'Deploy runs from the release branch', tags: ['deploy'], source: 'cli', created: '2026-03-01T09:00:00.000Z' },
  { text: 'The staging database resets every night', tags: ['db'], created: '2026-06-01T09:00:00.000Z' },
  // A raw record is in hippo.db only, so a move that rebuilds from the markdown files loses it.
  { text: 'Staging database was down', kind: 'raw', source: 'slack', created: '2026-06-02T09:00:00.000Z' },
];

/** A project folder on a computer of its own: another user home and another global store. */
function computer(label: string, folder: string, remote: string | null): string {
  const home = makeRoot(label, { init: false });
  const project = join(home, 'code', folder);
  mkdirSync(join(project, '.git'), { recursive: true });
  if (remote) writeFileSync(join(project, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`);
  initTestStore(join(home, 'hippo-home'));
  return project;
}

function oldProject(remote: string | null, originProject: string): string {
  const project = computer('old-computer', 'api', remote);
  initTestStore(join(project, '.hippo'));
  for (const { text, created, ...fields } of NOTES) {
    writeEntry(join(project, '.hippo'), { ...createMemory(text, fields), created, originProject });
  }
  return project;
}

/** The old folder is gone afterwards, so a path that the store kept to it would break the checks. */
function move(from: string, to: string): void {
  renameSync(join(from, '.hippo'), join(to, '.hippo'));
}

function hippo(project: string, ...args: string[]): Promise<string> {
  const home = join(project, '..', '..');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HIPPO_HOME', join(home, 'hippo-home'));
  return runCliOut(args, { cwd: project });
}

/** The ids that two searches give, in order; a search with no result fails here. */
async function found(project: string): Promise<string[][]> {
  const ids: string[][] = [];
  for (const query of ['deploy release branch', 'staging database']) {
    // SAFETY: --json prints recall's results; the assertion below fails on any other shape.
    const { results } = JSON.parse(await hippo(project, 'recall', query, '--json')) as { results: { id: string }[] };
    expect(results).not.toHaveLength(0);
    ids.push(results.map((r) => r.id));
  }
  return ids;
}

beforeEach(() => {
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
});

describe('a project whose .hippo folder is moved to a new computer', () => {
  it.each([
    ['the same remote and another folder name', REMOTE, 'github.com/acme/api', 'api-clone'],
    ['no remote and the same folder name', null, 'api', 'api'],
  ])('keeps every note, search and pinned rule with %s', async (_name, remote, name, folder) => {
    const before = oldProject(remote, name);
    const ids = await found(before);
    const notes = loadAllEntries(join(before, '.hippo'), 'default');
    expect(notes).toHaveLength(NOTES.length);

    const after = computer('new-computer', folder, remote);
    move(before, after);
    await hippo(after, 'init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings');

    expect(loadAllEntries(join(after, '.hippo'), 'default')).toEqual(notes);
    expect(await hippo(after, 'context', '--pinned-only')).toContain(RULE);
    expect(await found(after)).toEqual(ids);
  });

  it('shows its pinned rules under a new project name after hippo projects merge', async () => {
    const before = oldProject(REMOTE, 'github.com/acme/api');
    const after = computer('new-computer', 'billing', null);
    move(before, after);

    expect(await hippo(after, 'context', '--pinned-only')).not.toContain(RULE);
    await hippo(after, 'projects', 'merge', 'github.com/acme/api', 'billing', '--apply');
    expect(await hippo(after, 'context', '--pinned-only')).toContain(RULE);
  });
});
